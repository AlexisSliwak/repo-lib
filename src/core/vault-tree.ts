import path from 'node:path';
import {projectBoundaries, type RepoLibConfig, type VaultBinding} from './config.js';
import {RepoLibError} from './errors.js';
import {
	containsPath,
	fromPortablePath,
	isWellFormedUnicode,
	payloadPathIdentity,
	resolvedPath,
	rootsOverlap,
	sortPayloadPaths,
	toPortablePath,
	VAULT_DIRECTORY,
	PROFILE_DIRECTORY,
	REMOTE_REPO_FILE,
	isReservedPayloadPath,
} from './path-policy.js';
import {damagedVault, validId, vaultId} from './vault-keyring.js';
import type {VaultFiles} from './vault-io.js';

export interface BlobRef {
	id: string;
	size: number;
	parts: number;
}
interface Entry {
	path: string;
	blob?: BlobRef;
	sharedProject?: string;
	/** Digest of the last confirmed match in this member's checkout only. */
	lastMatch?: string;
}
interface Member {
	id: string;
	worktree: string;
	entries: Map<string, Entry>;
	enrollment?: string;
	provision?: {id: string; before: string};
}
export type BackupRegistry = Pick<RepoLibConfig, 'schemaVersion' | 'projects' | 'profiles'>;
interface Payload {
	readonly root: string;
	requireWriter(): void;
	get(blob: BlobRef): AsyncIterable<Buffer>;
	put(bytes: AsyncIterable<Uint8Array>): Promise<BlobRef>;
	retire(blob: BlobRef): void;
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}
function check(condition: unknown): asserts condition {
	if (!condition) throw damagedVault();
}

function safeRelative(value: unknown): asserts value is string {
	check(
		typeof value === 'string' &&
			!!value &&
			isWellFormedUnicode(value) &&
			!value.includes('\0') &&
			!path.isAbsolute(value),
	);
	for (const component of value.split('/')) {
		check(
			component &&
				component !== '.' &&
				component !== '..' &&
				component.toLowerCase() !== '.git' &&
				component.toLowerCase() !== VAULT_DIRECTORY,
		);
		if (process.platform === 'win32') check(!/[\\:]/u.test(component));
	}
}

function checkWorktree(root: string, worktree: string) {
	if (!worktree) return;
	check(
		isWellFormedUnicode(worktree) &&
			!worktree.includes('\0') &&
			path.isAbsolute(worktree) &&
			path.resolve(worktree) === worktree &&
			!rootsOverlap(root, worktree),
	);
}
function restoreEntry(value: unknown): Entry {
	check(record(value));
	safeRelative(value.path);
	const entry: Entry = {path: value.path};
	const blob = value.blob;
	if (blob !== undefined) {
		check(
			record(blob) &&
				validId(blob.id) &&
				typeof blob.size === 'number' &&
				Number.isSafeInteger(blob.size) &&
				blob.size >= 0 &&
				typeof blob.parts === 'number' &&
				Number.isSafeInteger(blob.parts) &&
				blob.parts >= 1 &&
				blob.parts <= Math.max(1, blob.size),
		);
		entry.blob = {id: blob.id, size: blob.size, parts: blob.parts};
	}
	if (value.sharedProject !== undefined) {
		check(entry.blob && !isReservedPayloadPath(entry.path));
		if (value.sharedProject !== '.') {
			safeRelative(value.sharedProject);
			check(entry.path.startsWith(value.sharedProject + '/'));
		}
		entry.sharedProject = value.sharedProject;
	}
	if (value.lastMatch !== undefined) {
		check(entry.sharedProject && typeof value.lastMatch === 'string' && /^[a-f0-9]{64}$/u.test(value.lastMatch));
		entry.lastMatch = value.lastMatch;
	}
	return entry;
}

function fsError(code: string): never {
	throw Object.assign(new RepoLibError('Cannot access this encrypted path (' + code + ').'), {code});
}

function parentOf(file: string) {
	const slash = file.lastIndexOf('/');
	return slash < 0 ? '' : file.slice(0, slash);
}
const key = payloadPathIdentity;

/** One metadata snapshot per library. The attachment list is the set of members
 * whose entries carry the same project and path. Blob references are immutable;
 * detach and cleanup never write to a peer's private slot. */
export class VaultTree implements VaultFiles {
	readonly root: string;
	readonly rootIdentity: string;
	private readonly members: Member[] = [];
	private member: Member | undefined;
	private directories = new Map<string, Map<string, Entry>>();
	private references = new Map<string, number>();
	private dirty = false;
	private membershipRevision = 0;
	constructor(private readonly storage: Payload) {
		this.root = storage.root;
		this.rootIdentity = key(resolvedPath(this.root));
	}
	get changed() {
		return this.dirty;
	}
	get memberId() {
		return this.member?.id;
	}
	get size() {
		return this.files.size;
	}
	get linkedCount() {
		let n = 0;
		for (const file of this.files.values()) if (file.sharedProject !== undefined) n++;
		return n;
	}
	/** Verify this member's saved data, including inactive profiles. No checkout or peer traversal. */
	async verify(signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
		const checked = new Set<string>();
		let files = 0,
			addresses = 0,
			total = 0;
		let bytes = 0n;
		for (const entry of this.files.values()) if (entry.blob) total++;
		progress?.(0, total);
		let nextYield = performance.now() + 20;
		let nextReport = performance.now() + 250;
		for (const entry of this.files.values()) {
			const {blob} = entry;
			if (!blob) continue;
			signal?.throwIfAborted();
			// Profile duplication may reference the same immutable blob more than once.
			if (!checked.has(blob.id)) {
				for await (const chunk of this.storage.get(blob)) {
					chunk.fill(0);
					if (performance.now() >= nextYield) {
						// SQLite reads are synchronous. Give cancellation and lock events a turn.
						await new Promise<void>(resolve => setImmediate(resolve));
						signal?.throwIfAborted();
						nextYield = performance.now() + 20;
					}
					if (performance.now() >= nextReport) {
						progress?.(files + addresses, total);
						nextReport = performance.now() + 250;
					}
				}
				checked.add(blob.id);
			}
			if (path.posix.basename(entry.path) === REMOTE_REPO_FILE) addresses++;
			else {
				files++;
				bytes += BigInt(blob.size);
			}
		}
		signal?.throwIfAborted();
		return {files, addresses, bytes};
	}
	get registrations() {
		return this.members.map(({worktree}) => worktree);
	}
	private get files() {
		if (!this.member) throw damagedVault();
		return this.member.entries;
	}
	private select(member: Member) {
		this.membershipRevision++;
		this.member = member;
		this.directories = new Map();
		for (const file of member.entries.values()) this.index(file);
	}
	private index(file: Entry) {
		const parent = key(parentOf(file.path));
		let directory = this.directories.get(parent);
		if (!directory) this.directories.set(parent, (directory = new Map()));
		directory.set(key(file.path), file);
	}
	private reference(blob: BlobRef) {
		this.references.set(blob.id, (this.references.get(blob.id) ?? 0) + 1);
	}
	private drop(blob: BlobRef) {
		const count = this.references.get(blob.id);
		check(count);
		if (count === 1) {
			this.references.delete(blob.id);
			this.storage.retire(blob);
		} else this.references.set(blob.id, count - 1);
	}
	/** Parse only authenticated bytes. Force each parent and group invariant
	 * before exposing even a filename from a damaged manifest. */
	load(raw: unknown) {
		check(Array.isArray(raw) && raw.length > 0);
		const shared = new Map<string, Entry>();
		const blobs = new Map<string, BlobRef>();
		const ids = new Set<string>();
		for (const m of raw) {
			check(record(m) && validId(m.id) && !ids.has(m.id) && typeof m.worktree === 'string' && Array.isArray(m.entries));
			const {worktree} = m;
			checkWorktree(this.root, worktree);
			if (!m.worktree) check(raw.length === 1);
			else check(!this.members.some(existing => rootsOverlap(existing.worktree, worktree)));
			ids.add(m.id);
			const member: Member = {id: m.id, worktree: m.worktree, entries: new Map()};
			if (m.enrollment !== undefined) {
				check(worktree && typeof m.enrollment === 'string' && /^[0-9a-f]{64}$/u.test(m.enrollment));
				member.enrollment = m.enrollment;
			}
			if (m.provision !== undefined) {
				check(
					worktree &&
						!member.enrollment &&
						record(m.provision) &&
						typeof m.provision.id === 'string' &&
						/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(m.provision.id) &&
						typeof m.provision.before === 'string' &&
						/^[0-9a-f]{64}$/u.test(m.provision.before),
				);
				member.provision = {id: m.provision.id, before: m.provision.before};
			}
			this.members.push(member);
			for (const item of m.entries) {
				const entry = restoreEntry(item);
				const address = key(entry.path);
				check(!member.entries.has(address));
				member.entries.set(address, entry);
				if (entry.blob) {
					const known = blobs.get(entry.blob.id);
					check(!known || (known.size === entry.blob.size && known.parts === entry.blob.parts));
					blobs.set(entry.blob.id, entry.blob);
					this.reference(entry.blob);
				}
				if (entry.sharedProject !== undefined) {
					const previous = shared.get(address);
					check(
						entry.blob &&
							(!previous ||
								(previous.path === entry.path &&
									previous.sharedProject === entry.sharedProject &&
									previous.blob?.id === entry.blob.id)),
					);
					shared.set(address, entry);
				}
			}
			for (const entry of member.entries.values()) {
				const name = parentOf(entry.path);
				if (name) {
					const parent = member.entries.get(key(name));
					check(parent && !parent.blob && parent.path === name);
				}
			}
		}
	}
	serialize() {
		return this.members.map(({entries, ...member}) => ({...member, entries: [...entries.values()]}));
	}
	bind(binding: VaultBinding, worktree: string) {
		const member = this.members.find(m => m.id === binding.member && m.worktree === worktree);
		if (!member)
			throw new RepoLibError('This worktree is not linked to this encrypted library. Check your workspace selection.');
		this.select(member);
	}
	bindBackup() {
		const m = this.members[0];
		check(
			m &&
				this.members.length === 1 &&
				m.worktree === '' &&
				![...m.entries.values()].some(f => f.sharedProject !== undefined),
		);
		this.select(m);
	}
	enroll(worktree: string) {
		this.storage.requireWriter();
		checkWorktree(this.root, worktree);
		if (this.members.some(m => !worktree || !m.worktree || rootsOverlap(m.worktree, worktree)))
			throw new RepoLibError('This work folder overlaps a worktree already linked to the library.');
		const member: Member = {id: vaultId(), worktree, entries: new Map()};
		this.members.push(member);
		this.select(member);
		this.dirty = true;
		return member.id;
	}
	private relative(target: string) {
		const resolved = resolvedPath(target);
		if (!containsPath(this.rootIdentity, key(resolved))) throw damagedVault();
		// A root spelled the same way needs no component comparison.
		return toPortablePath(
			resolved.startsWith(this.root + path.sep)
				? resolved.slice(this.root.length + 1)
				: path.relative(this.root, resolved),
		);
	}
	private requireDirectory(file: string) {
		if (!file) return '';
		const found = this.files.get(key(file));
		if (!found) fsError('ENOENT');
		if (found.blob) fsError('ENOTDIR');
		return found.path;
	}
	private add(file: string, blob?: BlobRef) {
		safeRelative(file);
		const parent = this.requireDirectory(parentOf(file));
		const canonical = (parent ? parent + '/' : '') + file.slice(file.lastIndexOf('/') + 1);
		const entry: Entry = {path: canonical, ...(blob && {blob})};
		this.files.set(key(file), entry);
		this.index(entry);
		if (blob) this.reference(blob);
		this.dirty = true;
		return entry;
	}
	stat(target: string) {
		const name = this.relative(target);
		const entry = this.files.get(key(name));
		if (name && !entry) return;
		const blob = entry?.blob;
		const inode = blob ? BigInt('0x' + blob.id) : 0n;
		return {directory: !blob, size: BigInt(blob?.size ?? 0), ino: inode, revision: inode};
	}
	canonical(target: string) {
		const file = this.relative(target);
		if (!file) return this.root;
		const entry = this.files.get(key(file));
		if (!entry) fsError('ENOENT');
		return path.join(this.root, fromPortablePath(entry.path));
	}
	children(target: string) {
		const directory = this.requireDirectory(this.relative(target));
		return [...(this.directories.get(key(directory))?.values() ?? [])].map(entry => ({
			name: entry.path.slice(directory ? directory.length + 1 : 0),
			directory: !entry.blob,
		}));
	}
	mkdir(target: string, recursive: boolean) {
		const file = this.relative(target);
		const old = this.files.get(key(file));
		if (!file || old) {
			if (!recursive || old?.blob) fsError('EEXIST');
			return;
		}
		this.storage.requireWriter();
		if (recursive) {
			let current = '';
			for (const part of file.split('/')) {
				current = current ? current + '/' + part : part;
				const item = this.files.get(key(current));
				if (!item) this.add(current);
				else if (item.blob) fsError('ENOTDIR');
			}
		} else this.add(file);
	}
	read(target: string) {
		const entry = this.files.get(key(this.relative(target)));
		if (!entry) fsError('ENOENT');
		if (!entry.blob) fsError('EISDIR');
		return this.storage.get(entry.blob);
	}
	async write(target: string, bytes: AsyncIterable<Uint8Array>, exclusive: boolean) {
		this.storage.requireWriter();
		const file = this.relative(target);
		safeRelative(file);
		this.requireDirectory(parentOf(file));
		const address = key(file);
		const entry = this.files.get(address);
		if (entry && exclusive) fsError('EEXIST');
		if (entry && !entry.blob) fsError('EISDIR');
		const membership = this.membershipRevision;
		const previous = entry?.blob;
		const blob = await this.storage.put(bytes);
		this.storage.requireWriter();
		if (this.membershipRevision !== membership || this.files.get(address) !== entry || entry?.blob !== previous)
			throw new RepoLibError('An encrypted path changed while copying.');
		if (!entry) {
			this.add(file, blob);
			return;
		}
		for (const owner of this.members) {
			const saved = owner.entries.get(address);
			if (
				!saved ||
				(saved !== entry && (entry.sharedProject === undefined || saved.sharedProject !== entry.sharedProject))
			)
				continue;
			check(saved.blob);
			this.drop(saved.blob);
			this.reference(blob);
			saved.blob = blob;
		}
		this.dirty = true;
	}
	remove(target: string, directory: boolean) {
		this.storage.requireWriter();
		const address = key(this.relative(target));
		const entry = this.files.get(address);
		if (!entry) fsError('ENOENT');
		if (directory && entry.blob) fsError('ENOTDIR');
		if (!directory && !entry.blob) fsError('EISDIR');
		if (this.directories.get(address)?.size) fsError('ENOTEMPTY');
		if (entry.sharedProject !== undefined) this.membershipRevision++;
		this.files.delete(address);
		this.directories.get(key(parentOf(entry.path)))?.delete(address);
		if (entry.blob) this.drop(entry.blob);
		this.dirty = true;
	}
	// Registration becomes usable when the configuration names this member.
	// Keep the review receipt across unrelated members’ commits until first use.
	recordEnrollment(receipt: string) {
		this.storage.requireWriter();
		check(this.member?.worktree);
		this.member.enrollment = receipt;
	}
	pendingEnrollment(worktree: string, receipt: string) {
		return this.members.find(m => m.worktree === worktree && m.enrollment === receipt)?.id;
	}
	stageProfile(id: string, before: string) {
		this.storage.requireWriter();
		check(this.member?.worktree && !this.member.provision);
		this.member.provision = {id, before};
	}
	// A duplicated profile starts with immutable references, never a second
	// physical copy. The original remains independently readable and writable.
	duplicateOverride(source: string, destination: string) {
		this.storage.requireWriter();
		const from = this.relative(source),
			to = this.relative(destination);
		const src = this.files.get(key(from));
		const [directory, owner, ...tail] = from.split('/');
		const [targetDirectory, targetOwner, ...targetTail] = to.split('/');
		check(
			src?.blob &&
				src.path === from &&
				directory === PROFILE_DIRECTORY &&
				targetDirectory === directory &&
				owner &&
				targetOwner &&
				owner !== targetOwner &&
				tail.length &&
				tail.join('/') === targetTail.join('/') &&
				!this.files.has(key(to)),
		);
		this.mkdir(path.dirname(destination), true);
		this.add(to, src.blob);
	}
	// A new profile is a conditional part of the sealed manifest. If saving
	// its config pointer failed, project out *only* unactivated references.
	// The next writer publishes that view under the same CAS as any other edit.
	resolveRegistration(config: RepoLibConfig, before: () => string) {
		this.checkProjectOwnership(projectBoundaries(config));
		const member = this.member;
		check(member && member.id === config.vault?.member);
		delete member.enrollment;
		const pending = member.provision;
		if (!pending) return false;
		delete member.provision;
		if (config.profiles?.some(profile => profile.id === pending.id)) return false;
		if (pending.before !== before())
			throw new RepoLibError(
				'A profile registration was interrupted. Reopen the original configuration before continuing.',
			);
		const directory = PROFILE_DIRECTORY + '/' + pending.id;
		const preserved = new Set<string>();
		const staged: string[] = [];
		for (const [name, entry] of member.entries) {
			if (name === directory || name.startsWith(directory + '/')) staged.push(name);
			else if (entry.blob) preserved.add(entry.blob.id);
		}
		for (const name of staged) {
			const entry = member.entries.get(name)!;
			if (entry.blob) {
				check(preserved.has(entry.blob.id) && (this.references.get(entry.blob.id) ?? 0) > 1);
				this.drop(entry.blob);
			}
			member.entries.delete(name);
		}
		if (!config.profiles) {
			check(![...member.entries.keys()].some(name => name.startsWith(PROFILE_DIRECTORY + '/')));
			member.entries.delete(PROFILE_DIRECTORY);
		}
		this.select(member);
		return true;
	}
	// A new child checkout must never inherit a parent's linked slot.
	checkProjectOwnership(projects: readonly string[]) {
		const owners = new Map(projects.map(project => [key(project), project]));
		for (const {path, sharedProject} of this.files.values()) {
			if (sharedProject === undefined) continue;
			let folder = parentOf(path);
			while (folder && !owners.has(key(folder))) folder = parentOf(folder);
			if (owners.get(key(folder || '.')) !== sharedProject)
				throw new RepoLibError(
					'A linked file belongs to a different project. Restore the original project boundary and detach the file before changing that boundary.',
				);
		}
	}
	linked(target: string) {
		return this.files.get(key(this.relative(target)))?.sharedProject !== undefined;
	}
	lastMatch(target: string) {
		return this.files.get(key(this.relative(target)))?.lastMatch;
	}
	rememberMatch(target: string, digest: string | undefined) {
		this.storage.requireWriter();
		const entry = this.files.get(key(this.relative(target)));
		check(entry?.sharedProject && entry.blob);
		if (digest === undefined) delete entry.lastMatch;
		else {
			check(/^[a-f0-9]{64}$/u.test(digest));
			entry.lastMatch = digest;
		}
		this.dirty = true;
	}
	offers(project: string) {
		return this.offersForProjects([project]).get(project) ?? [];
	}
	offersForProjects(projects: readonly string[]) {
		const selected = new Set(projects);
		const offered = new Map<string, Set<string>>();
		for (const member of this.members)
			for (const file of member.entries.values()) {
				const project = file.sharedProject;
				if (project === undefined || !selected.has(project) || this.files.has(key(file.path))) continue;
				let paths = offered.get(project);
				if (!paths) offered.set(project, (paths = new Set()));
				paths.add(project === '.' ? file.path : file.path.slice(project.length + 1));
			}
		const result = new Map<string, string[]>();
		for (const [project, paths] of offered) result.set(project, sortPayloadPaths([...paths]));
		return result;
	}
	share(action: 'share' | 'join' | 'detach', project: string, target: string) {
		this.storage.requireWriter();
		const file = this.relative(target);
		safeRelative(file);
		if (isReservedPayloadPath(file) || (project !== '.' && !file.startsWith(project + '/')))
			throw new RepoLibError('Choose a saved base file inside this project.');
		const address = key(file);
		const local = this.files.get(address);
		const peer = this.members.map(m => m.entries.get(address)).find(e => e?.sharedProject !== undefined);
		if (action === 'join') {
			if (local) throw new RepoLibError('A saved private path already exists. Joining cannot replace it.');
			if (!peer?.blob || peer.path !== file || peer.sharedProject !== project)
				throw new RepoLibError('No matching shared file is available in this project.');
			this.mkdir(path.dirname(target), true);
			this.add(file, peer.blob).sharedProject = project;
		} else {
			if (!local?.blob || local.path !== file)
				throw new RepoLibError('Choose an existing base file, not a profile override.');
			if (action === 'share') {
				if (peer) throw new RepoLibError('A shared version already exists for this path.');
				local.sharedProject = project;
			} else {
				if (local.sharedProject !== project) throw new RepoLibError('This file is already private to this worktree.');
				delete local.sharedProject;
				delete local.lastMatch;
			}
		}
		this.membershipRevision++;
		this.dirty = true;
	}
}
