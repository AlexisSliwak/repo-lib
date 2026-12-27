import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {
	activeConfig,
	assertCanonicalConfig,
	assertWorkspaceIsolation,
	getConfigPath,
	loadConfigFile,
	protectedWorkspaceRoots,
	protectedMemberRoots,
	validateConfig,
	type ConfigPathOptions,
	type ConfigFile,
	type RepoLibConfig,
} from './config.js';
import {canFinishWorktreeWrite, assertMounted, inVault, nativeStorage, staleReview} from './vault-context.js';
import {RepoLibError} from './errors.js';
import {rootsOverlap} from './path-policy.js';
import {assertCredentialOutside} from './vault-credential.js';
import {VaultDatabase, maxChunk} from './vault-database.js';
import {damagedVault, seal, unseal, validId, vaultId, vaultKey} from './vault-keyring.js';
import {VaultTree, type BackupRegistry, type BlobRef} from './vault-tree.js';
import type {WorkflowUi} from './workflows.js';

type Access = Pick<WorkflowUi, 'signal' | 'secret' | 'vaultKeys'>;
type Unlock = {kind: 'backup'; worktree: string} | {kind: 'library'; config?: RepoLibConfig};
export function setupFingerprint(options: ConfigPathOptions, fields: readonly unknown[]) {
	return createHash('sha256')
		.update(JSON.stringify([getConfigPath(options), fields]))
		.digest('hex');
}
// A sealed provisional profile is activated by its ID. Changes to display
// names and active/archived flags cannot change which folders are registered.
// Workflows independently recheck the full selection before applying a plan.
export function profileRegistration(options: ConfigPathOptions, config: RepoLibConfig) {
	return setupFingerprint(options, [
		config.libraryRoot,
		config.worktreeRoot,
		config.vault?.id,
		config.vault?.member,
		config.schemaVersion,
		config.profiles?.map(({id, project}) => [id, project] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	]);
}
const header = (id: string) => id + '/manifest';
const chunk = (id: string, blob: string, part: number) => id + '/blob/' + blob + '/' + String(part);
function encode(key: Buffer, id: string, value: unknown) {
	const bytes = Buffer.from(JSON.stringify(value));
	try {
		return seal(key, header(id), bytes);
	} finally {
		bytes.fill(0);
	}
}
function decode(key: Buffer, db: VaultDatabase): unknown {
	const bytes = unseal(key, header(db.id), db.snapshot);
	try {
		return JSON.parse(bytes.toString('utf8'));
	} catch {
		throw damagedVault();
	} finally {
		bytes.fill(0);
	}
}

export async function credentialExclusions(
	file: ConfigFile | null,
	options: ConfigPathOptions,
	extra: readonly string[] = [],
) {
	const config = getConfigPath(options);
	return [config, config + '.sync-lock', ...extra, ...(file ? await protectedWorkspaceRoots(file) : [])];
}

/** Derive outside the writer and configuration locks. An uncommitted initial
 * header is never accepted for linking, including after an interrupted setup. */
export async function prepareVault(ui: Access, roots: readonly string[], options: ConfigPathOptions) {
	const id = vaultId();
	const generation = ui.vaultKeys?.generation;
	const key = await vaultKey(ui, id, roots, options.env, 'create');
	return {
		id,
		key,
		generation,
		[Symbol.dispose]() {
			key.fill(0);
		},
	};
}

/** One operation, one authenticated snapshot, one SQLite connection. The
 * writer is acquired after review. A rejected transaction is never reused. */
export class VaultSession {
	#tree: VaultTree;
	get tree() {
		return this.#tree;
	}
	#closed = false;
	#invalid = false;
	#staged = false;
	#revision = vaultId();
	#backup: BackupRegistry | undefined;
	#options?: ConfigPathOptions;
	#worktree: string | undefined;
	#projection?: {options: ConfigPathOptions; config: RepoLibConfig} | undefined;
	#key: Buffer;
	private constructor(
		private readonly db: VaultDatabase,
		key: Buffer,
		private readonly ui: Access,
		private readonly generation: number | undefined,
	) {
		this.#tree = new VaultTree(this);
		this.#key = key;
	}
	get id() {
		return this.db.id;
	}
	get root() {
		return this.db.root;
	}
	get revision() {
		return this.#revision;
	}
	get backup() {
		return this.#backup;
	}
	get writing() {
		return this.db.writing;
	}
	get closed() {
		return this.#closed;
	}
	get binding() {
		const member = this.tree.memberId;
		if (!member || this.#backup) throw damagedVault();
		return {id: this.id, member};
	}
	matches(config: RepoLibConfig) {
		return (
			!this.#closed &&
			!this.#invalid &&
			!this.#backup &&
			(!this.#projection || isDeepStrictEqual(config, this.#projection.config)) &&
			this.root === config.libraryRoot &&
			this.#worktree === config.worktreeRoot &&
			config.vault?.id === this.id &&
			config.vault.member === this.tree.memberId
		);
	}
	static async create(
		ui: Access,
		root: string,
		credentials: Awaited<ReturnType<typeof prepareVault>>,
		backup?: BackupRegistry,
	) {
		const {id, key, generation} = credentials;
		ui.signal?.throwIfAborted();
		if (ui.vaultKeys?.generation !== generation) throw staleReview();
		const db = await VaultDatabase.open(root, {id, sealed: encode(key, id, {building: true})});
		const session = new VaultSession(db, Buffer.from(key), ui, generation);
		session.#backup = backup;
		return session;
	}
	static async open(ui: Access, root: string, roots: readonly string[], options: ConfigPathOptions, unlock: Unlock) {
		const generation = ui.vaultKeys?.generation;
		const db = await VaultDatabase.open(root);
		let key: Buffer | undefined;
		try {
			if (unlock.kind === 'library' && unlock.config && unlock.config.vault?.id !== db.id) throw damagedVault();
			key = await vaultKey(ui, db.id, roots, options.env, unlock.kind);
			const session = new VaultSession(db, key, ui, generation);
			session.load(decode(key, db), unlock, options);
			if (unlock.kind === 'library') session.#options = options;
			await session.checkFresh();
			if (unlock.kind === 'library' && unlock.config) session.remember();
			return session;
		} catch (error) {
			key?.fill(0);
			db.close();
			throw error;
		}
	}
	private load(value: unknown, unlock: Unlock, options: ConfigPathOptions) {
		if (
			!value ||
			typeof value !== 'object' ||
			!('format' in value) ||
			value.format !== 1 ||
			!('revision' in value) ||
			!validId(value.revision) ||
			!('members' in value) ||
			!('kind' in value) ||
			value.kind !== unlock.kind
		)
			throw damagedVault();
		this.#revision = value.revision;
		this.tree.load(value.members);
		if (unlock.kind === 'backup') {
			if (!('backup' in value) || !value.backup || typeof value.backup !== 'object') throw damagedVault();
			this.tree.bindBackup();
			const config = {...value.backup, worktreeRoot: unlock.worktree, libraryRoot: this.root};
			try {
				validateConfig(config, true);
			} catch {
				throw damagedVault();
			}
			const {schemaVersion, projects, profiles} = config;
			const backup = {schemaVersion, projects, ...(profiles && {profiles})};
			if (!isDeepStrictEqual(value.backup, backup)) throw damagedVault();
			this.#backup = backup;
		} else {
			if ('backup' in value || this.tree.registrations.includes('')) throw damagedVault();
			const {config} = unlock;
			if (config) {
				const {worktreeRoot, vault} = config;
				if (!vault) throw damagedVault();
				this.tree.bind(vault, worktreeRoot);
				this.#projection = this.tree.resolveRegistration(config, () => profileRegistration(options, config))
					? {options, config}
					: undefined;
				this.#worktree = worktreeRoot;
				if (!this.matches(config)) throw damagedVault();
			}
		}
	}
	private check(reading = false) {
		if (!reading) this.ui.signal?.throwIfAborted();
		if (
			this.#invalid ||
			this.#closed ||
			(this.ui.vaultKeys?.generation !== this.generation && !(reading && canFinishWorktreeWrite(this)))
		)
			throw staleReview();
	}
	remember() {
		this.check();
		if (this.generation !== undefined && !this.#backup && this.tree.memberId)
			this.ui.vaultKeys?.remember(this.id, this.#key, this.generation);
	}
	async checkPublishedLocation() {
		await this.db.checkLocation();
	}
	async checkMemberRoots(destination?: string) {
		if (!this.#options) return;
		const registered = this.tree.registrations.filter(root => root !== this.#worktree);
		if (!registered.length) return;
		const peers = await protectedMemberRoots(registered, this.#options);
		assertCredentialOutside(peers, this.#options.env);
		if (
			peers.some(
				root =>
					rootsOverlap(root, this.root) ||
					(this.#worktree && rootsOverlap(root, this.#worktree)) ||
					(destination && rootsOverlap(root, destination)),
			)
		) {
			throw new RepoLibError('Keep the destination outside every other worktree registered in this encrypted library.');
		}
	}
	private async checkProjection() {
		// The config lock fences the short interval between a profile commit and registration.
		const view = this.#projection;
		if (!view) return;
		const current = activeConfig(await loadConfigFile(view.options));
		if (profileRegistration(view.options, current) !== profileRegistration(view.options, view.config))
			throw staleReview();
	}
	async checkFresh() {
		await this.checkProjection();
		await this.checkMemberRoots();
		this.check();
		await this.db.checkLocation();
		this.check();
		this.db.assertCurrent();
	}
	async begin() {
		this.check();
		await this.db.begin(this.ui.signal);
		try {
			await this.checkProjection();
			await this.checkMemberRoots();
			this.#staged = false;
			this.check();
		} catch (error) {
			this.db.rollback();
			throw error;
		}
	}
	resumeEnrollment(worktree: string, member: string) {
		this.requireWriter();
		if (this.tree.memberId || this.#backup) throw damagedVault();
		this.tree.bind({id: this.id, member}, worktree);
		this.#worktree = worktree;
	}
	enroll(worktree: string) {
		this.requireWriter();
		if (this.tree.memberId || !!this.#backup !== (worktree === '')) throw damagedVault();
		this.tree.enroll(worktree);
		this.#worktree = worktree;
	}
	requireWriter() {
		this.check();
		this.db.requireWriter();
		this.#staged = true;
	}
	private readPart(blob: BlobRef, part: number) {
		this.check(true);
		const value = unseal(this.#key, chunk(this.id, blob.id, part), this.db.readChunk(blob.id, part));
		if (value.length > maxChunk || (!value.length && (blob.size !== 0 || blob.parts !== 1))) throw damagedVault();
		return value;
	}
	async *get(blob: BlobRef) {
		let remaining = blob.size;
		for (let part = 0; part < blob.parts; part++) {
			const bytes = this.readPart(blob, part);
			remaining -= bytes.length;
			if (remaining < 0 || (part === blob.parts - 1 && remaining !== 0)) throw damagedVault();
			yield bytes;
		}
	}
	async put(bytes: AsyncIterable<Uint8Array>) {
		this.requireWriter();
		const blob = {id: vaultId(), size: 0, parts: 0};
		const store = (data: Uint8Array) => {
			this.requireWriter();
			const part = blob.parts++;
			blob.size += data.length;
			if (!Number.isSafeInteger(blob.size)) throw damagedVault();
			this.db.insert(blob.id, part, seal(this.#key, chunk(this.id, blob.id, part), data));
		};
		for await (const block of bytes) {
			for (let offset = 0; offset < block.length; offset += maxChunk) store(block.subarray(offset, offset + maxChunk));
		}
		if (!blob.parts) store(Buffer.alloc(0));
		return blob;
	}
	retire(blob: BlobRef) {
		this.requireWriter();
		// Never erase the only evidence of a damaged payload on an overwrite.
		let size = 0;
		for (let part = 0; part < blob.parts; part++) {
			const bytes = this.readPart(blob, part);
			size += bytes.length;
			bytes.fill(0);
		}
		if (size !== blob.size) throw damagedVault();
		this.db.deleteBlob(blob.id);
	}
	async commitReset(config: RepoLibConfig, options: ConfigPathOptions, remove: () => Promise<void>) {
		this.db.savepoint();
		try {
			await remove();
			await this.commit();
		} catch (error) {
			this.db.rewind();
			this.#tree = new VaultTree(this);
			this.load(decode(this.#key, this.db), {kind: 'library', config}, options);
			throw error;
		}
	}
	async commit() {
		this.requireWriter();
		if (!this.tree.memberId) throw damagedVault();
		const revision = vaultId();
		const sealed = encode(this.#key, this.id, {
			format: 1,
			revision,
			kind: this.#backup ? 'backup' : 'library',
			members: this.tree.serialize(),
			backup: this.#backup,
		});
		await this.checkMemberRoots();
		await this.db.publish(sealed, this.ui.signal, () => this.check());
		this.#projection = undefined;
		this.#revision = revision;
	}
	rollback() {
		if (!this.db.writing) return;
		if (this.#staged) this.#invalid = true;
		this.db.rollback();
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.#key.fill(0);
		this.db.close();
	}
	[Symbol.dispose]() {
		this.close();
	}
}

export async function withVault<T>(
	ui: Access,
	options: ConfigPathOptions,
	run: () => Promise<T>,
	expectedRevision?: string,
): Promise<T> {
	ui.signal?.throwIfAborted();
	return nativeStorage(async () => {
		const file = await loadConfigFile(options);
		const config = activeConfig(file);
		if (!config.vault) {
			if (expectedRevision) throw staleReview();
			return run();
		}
		await Promise.all([assertCanonicalConfig(config), assertWorkspaceIsolation(file, options)]);
		using session = await VaultSession.open(
			ui,
			config.libraryRoot,
			await credentialExclusions(file, options),
			options,
			{kind: 'library', config},
		);
		if (expectedRevision && session.revision !== expectedRevision) throw staleReview();
		const start = session.revision;
		return await inVault(session, async () => {
			assertMounted(config);
			const result = await run();
			if (start === session.revision) await session.checkFresh();
			return result;
		});
	});
}
