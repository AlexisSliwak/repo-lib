import {chmod, copyFile, lstat, open, type FileHandle, readdir} from 'node:fs/promises';
import path from 'node:path';
import {constants, type Dirent} from 'node:fs';
import {setImmediate as yieldToEventLoop} from 'node:timers/promises';
import {replaceFileAtomic} from './atomic-file.js';
import {drainAll, mapConcurrent, sharePending, visitConcurrent} from './concurrency.js';
import {RepoLibError} from './errors.js';
import {activeVault, vaultFiles} from './vault-context.js';
import {
	isVaultRoot,
	libraryEntries,
	libraryMkdir,
	libraryRead,
	libraryRealpath,
	libraryRemove,
	libraryRmdir,
	libraryStat,
	readBlock,
	readFlags,
	sameFileState,
	type FileState,
} from './vault-io.js';
import {
	containsPath,
	createNestedProjectMatcher,
	decodePathBytes,
	fromPortablePath,
	hasWindowsStreamPath,
	isGitMetadataName,
	isPathInside,
	isReservedPayloadPath,
	isReservedSegment,
	isWellFormedUnicode,
	payloadPathIdentity,
	sortPayloadPaths,
	toPortablePath,
} from './path-policy.js';

export interface SkippedPath {
	relativePath: string;
	reason: 'link' | 'special' | 'reserved' | 'nested-project';
}

export interface WalkResult {
	files: string[];
	skipped: SkippedPath[];
}

export interface CleanupResult {
	removed: string[];
	skipped: SkippedPath[];
}

export {sameFileState, type FileState};

export interface CopyFileState {
	readonly source: FileState;
	readonly destination: FileState | null;
}

type Entry = NonNullable<Awaited<ReturnType<typeof libraryStat>>> | 'missing' | 'link' | 'directory' | 'special';

interface EntryRecord {
	readonly entry: Entry;
	readonly directory?: FileState;
}

// A regular file's first inspection is also its comparison snapshot.
async function inspectPayloadRecord(target: string, allowBlocked = false, physical = false): Promise<EntryRecord> {
	try {
		const value = physical ? await lstat(target, {bigint: true}) : await libraryStat(target);
		if (!value) return {entry: 'missing'};
		if (value.isSymbolicLink()) return {entry: 'link'};
		if (value.isFile()) return {entry: value};
		if (value.isDirectory()) return {entry: 'directory', directory: value};
		return {entry: 'special'};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || (allowBlocked && code === 'ENOTDIR')) return {entry: 'missing'};
		throw error;
	}
}

async function payloadEntry(target: string, allowBlocked = false, physical = false) {
	return (await inspectPayloadRecord(target, allowBlocked, physical)).entry;
}

export async function fileState(target: string, role: 'source' | 'destination'): Promise<FileState | null> {
	const entry = await payloadEntry(target);
	if (entry === 'missing') return null;
	if (typeof entry !== 'string') return entry;
	throw new RepoLibError(
		`Cannot copy "${target}" because the ${role} is a ${entry === 'special' ? 'special file' : entry}.`,
	);
}

/** Record both sides before comparison/approval, including an absent destination. */
export async function captureCopyState(source: string, destination: string): Promise<CopyFileState> {
	const [sourceState, destinationState] = await drainAll([
		fileState(source, 'source'),
		fileState(destination, 'destination'),
	]);
	if (sourceState === null) throw new RepoLibError(`Source changed or disappeared: "${source}".`);
	return {source: sourceState, destination: destinationState};
}

export const maxReviewBytes = 256 * 1024;

/** Read only the regular file captured in the plan, even if the path was replaced. */
export async function readCapturedBytes(target: string, expected: FileState, signal?: AbortSignal) {
	signal?.throwIfAborted();
	if (expected.size > BigInt(maxReviewBytes)) throw new RepoLibError('File exceeds the preview limit.');
	if (vaultFiles(target)) {
		const buffer = Buffer.alloc(Number(expected.size));
		let offset = 0;
		for await (const chunk of libraryRead(target, signal, expected)) {
			buffer.set(chunk, offset);
			offset += chunk.length;
		}
		return buffer;
	}
	const handle = await open(target, readFlags);
	try {
		const check = async () => {
			const current = await handle.stat({bigint: true});
			if (!current.isFile() || !sameFileState(expected, current)) throw new RepoLibError('File changed during review.');
		};
		await check();
		const buffer = Buffer.alloc(Number(expected.size) + 1);
		const count = await readBlock(handle, buffer, signal);
		await check();
		if (count !== Number(expected.size)) throw new RepoLibError('File changed during review.');
		return buffer.subarray(0, count);
	} finally {
		await handle.close();
	}
}

export async function readReviewText(target: string, expected: FileState, signal: AbortSignal): Promise<string | null> {
	const bytes = await readCapturedBytes(target, expected, signal);
	try {
		const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
		// A text preview permits tabs and line endings, but no other control characters.
		return /\p{Cc}(?<![\t\r\n])/u.test(text) ? null : text;
	} catch {
		return null;
	}
}

export async function assertCopyState(source: string, destination: string, expected: CopyFileState): Promise<void> {
	const [first, second] = await drainAll([fileState(source, 'source'), fileState(destination, 'destination')]);
	const target = !sameFileState(expected.source, first)
		? source
		: !sameFileState(expected.destination, second)
			? destination
			: null;
	if (target)
		throw new RepoLibError(
			`File changed since the copy was planned: "${target}". No replacement was made for this file; retry after other writers have stopped.`,
		);
}

function entryType(entry: Entry) {
	return typeof entry === 'string' ? entry : ('file' as const);
}

export async function getPathType(target: string) {
	return entryType(await payloadEntry(target, true));
}

// A logical project at "." must never hide Git metadata beside the vault database.
async function gitEntry(directory: string, name: string) {
	return entryType(await payloadEntry(path.join(directory, name), true, isVaultRoot(directory)));
}

/** Bare repositories and separate Git administration directories have no .git entry. */
export async function isGitAdministrativeDirectory(directory: string): Promise<boolean> {
	const head = await gitEntry(directory, 'HEAD');
	if (head !== 'file' && head !== 'link') return false;
	const objects = await gitEntry(directory, 'objects');
	if (objects === 'directory' || objects === 'link') {
		const refs = await gitEntry(directory, 'refs');
		if (refs === 'directory' || refs === 'link') return true;
	}
	// Linked-worktree administration uses the common repository's objects and refs.
	return (await gitEntry(directory, 'commondir')) === 'file' && (await gitEntry(directory, 'gitdir')) === 'file';
}

export async function hasGitProjectBoundary(directory: string): Promise<boolean> {
	return (await gitEntry(directory, '.git')) !== 'missing' || (await isGitAdministrativeDirectory(directory));
}

async function hasGitProjectBoundaryConcurrent(directory: string): Promise<boolean> {
	const [marker, administrative] = await Promise.allSettled([
		gitEntry(directory, '.git'),
		isGitAdministrativeDirectory(directory),
	]);
	if (marker.status === 'rejected') throw marker.reason;
	if (marker.value !== 'missing') return true;
	if (administrative.status === 'rejected') throw administrative.reason;
	return administrative.value;
}

export async function assertOutsideGitAdministration(root: string, library = false): Promise<void> {
	await inspectSafePath(root, root, {allowRoot: true, location: library ? 'outside-checkouts' : 'outside-metadata'});
}

async function checkLocation(root: string, directory: string, policy: NonNullable<SafePathOptions['location']>) {
	// Both names are siblings in a directory already known to be real. An error
	// or marker at .git still takes precedence over the administrative check.
	const [marker, administrative] = await Promise.allSettled([
		policy !== 'outside-metadata' && (directory !== root || policy === 'library')
			? gitEntry(directory, '.git')
			: Promise.resolve('missing' as const),
		isGitAdministrativeDirectory(directory),
	]);
	if (marker.status === 'rejected') throw marker.reason;
	if (marker.value !== 'missing') {
		if (directory === root)
			throw new RepoLibError(
				`The configured library root contains Git metadata: "${root}". Choose a library outside this Git worktree.`,
			);
		throw new RepoLibError(
			'The library is inside a Git checkout. Move it outside every Git checkout before continuing.',
		);
	}
	if (administrative.status === 'rejected') throw administrative.reason;
	if (administrative.value)
		throw new RepoLibError(
			`The directory "${root}" is inside Git administration at "${directory}". Choose another directory.`,
		);
}

export async function crossesNestedGitWorktree(
	projectRoot: string,
	candidate: string,
	removedTrackedSymlinks?: ReadonlySet<string>,
	checks: DirectoryChecks = liveChecks,
): Promise<boolean> {
	const {inspect, boundary} = checks;
	const root = path.resolve(projectRoot);
	const absolute = path.resolve(candidate);
	if (!isPathInside(root, absolute, {allowEqual: false})) {
		return false;
	}
	// A leaf-first lookup could inspect paths inside a child repository or
	// through a junction before discovering the protecting ancestor.
	let cursor = root;
	const components = path.relative(root, absolute).split(path.sep);
	for (const [index, component] of components.entries()) {
		cursor = path.join(cursor, component);
		const type = await inspect(cursor);
		if (type === 'link' && index < components.length - 1) {
			// A Git tree update can remove its own tracked link before creating
			// files at this location. Stop here without inspecting its referent.
			if (removedTrackedSymlinks?.has(cursor)) return false;
			throw new RepoLibError(`Symbolic links and junctions are not followed: "${cursor}".`);
		}
		if (type !== 'directory') return false;
		if (await boundary(cursor)) return true;
	}
	return false;
}

// Windows directory case sensitivity is configurable, even for ASCII names.
// Only drive-letter case is intrinsically equivalent; components need native proof.
function nativePathSpelling(value: string): string {
	return process.platform === 'win32' ? value.replace(/^[A-Z](?=:)/u, character => character.toLowerCase()) : value;
}

function spellingIsInside(root: string, target: string, allowRoot: boolean): boolean {
	return containsPath(nativePathSpelling(root), nativePathSpelling(target), allowRoot);
}

export async function canonicalMissingPath(target: string): Promise<string> {
	let cursor = target;
	const missing: string[] = [];
	for (;;) {
		try {
			return path.join(await libraryRealpath(cursor), ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			const parent = path.dirname(cursor);
			if (parent === cursor) throw error;
			missing.push(path.basename(cursor));
			cursor = parent;
		}
	}
}

/** Verify colliding keys in one mapped root; missing tails retain their exact spelling. */
export async function assertSameNativePathIdentity(first: string, second: string): Promise<void> {
	if (nativePathSpelling(first) === nativePathSpelling(second)) return;
	const [canonicalFirst, canonicalSecond] = await drainAll([canonicalMissingPath(first), canonicalMissingPath(second)]);
	if (nativePathSpelling(canonicalFirst) !== nativePathSpelling(canonicalSecond)) {
		throw new RepoLibError(
			`Distinct Windows filenames have an ambiguous case identity: "${first}" and "${second}". Rename one before syncing them together.`,
		);
	}
}

interface CopyChecks {
	checks?: DirectoryChecks | undefined;
	libraryRoot?: string;
	signal?: AbortSignal | undefined;
}

interface SafePathOptions extends CopyChecks {
	allowRoot?: boolean;
	allowMissing?: boolean;
	rejectNested?: boolean;
	/** A library mirror also excludes a checkout at the configured root. */
	location?: 'outside-checkouts' | 'outside-metadata' | 'library';
}

export async function assertSafePath(root: string, target: string, options: SafePathOptions = {}): Promise<void> {
	await checkedPath(root, target, options);
}

export async function checkedPath(root: string, target: string, options: SafePathOptions = {}) {
	const result = await inspectSafePath(root, target, options);
	if (result.skipped) throw new RepoLibError(`Path is inside a nested Git project: "${target}".`);
	return result;
}

export async function inspectSafePath(
	root: string,
	target: string,
	options: SafePathOptions & {inspectParent?: boolean},
	crossesExcludedRoot?: (candidate: string) => boolean,
) {
	const {inspect, payloadBoundary, location: checkAncestor, canonical: fullPath} = options.checks ?? liveChecks;
	if (!isWellFormedUnicode(root) || !isWellFormedUnicode(target)) {
		throw new RepoLibError('Paths must contain well-formed Unicode characters.');
	}
	const resolvedRoot = path.resolve(root);
	const resolvedTarget = path.resolve(target);
	if (hasWindowsStreamPath(resolvedTarget)) {
		throw new RepoLibError(`Windows alternate data streams are not supported: "${target}".`);
	}
	if (
		!isPathInside(resolvedRoot, resolvedTarget, {
			allowEqual: options.allowRoot ?? false,
		})
	) {
		throw new RepoLibError(`Path escapes its configured root: "${target}".`);
	}

	// Inspect the root and its ancestors too: a project root may sit below a junction.
	const filesystemRoot = path.parse(resolvedTarget).root;
	const components = path.relative(filesystemRoot, resolvedTarget).split(path.sep).filter(Boolean);
	// When inspecting a selection, recognize boundaries during the same walk
	// that rejects links. Never look up a descendant to decide whether to skip it.
	// Copies remain confined to their project, but every directory below
	// the library root (including the project itself) must stay outside Git.
	// Backup copies can have two independent vaults. Guard the physical
	// directory of each even when the caller supplies only a project root.
	const libraryRoot = vaultFiles(resolvedRoot)?.root ?? options.libraryRoot;
	const library = libraryRoot && isPathInside(libraryRoot, resolvedRoot) ? libraryRoot : undefined;
	const location = library ? 'library' : options.location;
	const base = library ?? resolvedRoot;
	const rootDepth =
		crossesExcludedRoot || options.rejectNested || location
			? path.relative(filesystemRoot, base).split(path.sep).filter(Boolean).length
			: Infinity;
	if (location && components.slice(0, rootDepth).some(isGitMetadataName))
		throw new RepoLibError(`The directory "${root}" is inside Git administration. Choose another directory.`);
	const ok = Symbol();
	const ancestorChecks: Promise<unknown>[] = [];
	const startAncestorCheck = (promise: Promise<void>) => {
		ancestorChecks.push(
			promise.then(
				() => ok,
				error => error,
			),
		);
	};
	const drainAncestors = async () => {
		if (!ancestorChecks.length) return;
		const results = await Promise.all(ancestorChecks.splice(0));
		for (const result of results) {
			if (result !== ok) throw result;
		}
	};
	if (location && !rootDepth) startAncestorCheck(checkAncestor(base, base, location));
	let skipped: 'reserved' | 'nested-project' | undefined;
	let cursor = filesystemRoot;
	let existingPath = filesystemRoot;
	let entry: Entry = 'directory';
	try {
		for (const [index, part] of components.entries()) {
			cursor = path.join(cursor, part);
			const isPayload = index >= rootDepth;
			if (isPayload) await drainAncestors();
			if (isPayload && crossesExcludedRoot) {
				if (isReservedSegment(part)) skipped = 'reserved';
				else if (crossesExcludedRoot(cursor)) skipped = 'nested-project';
				if (skipped) break;
			}
			entry = await inspect(cursor);
			const type = entryType(entry);
			if (type === 'link') {
				await drainAncestors();
				throw new RepoLibError(`Symbolic links and junctions are not followed: "${cursor}".`);
			}
			if (type === 'missing') {
				await drainAncestors();
				if (options.allowMissing ?? true) {
					break;
				}
				throw new RepoLibError(`Path does not exist: "${cursor}".`);
			}
			if (location && !isPayload && type === 'directory') startAncestorCheck(checkAncestor(base, cursor, location));
			const requireDirectory =
				cursor !== resolvedTarget || (cursor === resolvedRoot && (!location || location === 'library'));
			existingPath = cursor;
			if (requireDirectory && type !== 'directory') {
				await drainAncestors();
				if (isPayload && options.inspectParent) break;
				throw new RepoLibError(`A non-directory blocks path "${target}".`);
			}
			if (isPayload && type === 'directory' && (await payloadBoundary(cursor))) {
				skipped = 'nested-project';
				break;
			}
		}
		await drainAncestors();
	} catch (error) {
		await drainAncestors();
		throw error;
	}
	// NTFS short names can alias tracked files, metadata, or nested roots without
	// being links. Check the existing prefix even when the final path is missing.
	if (process.platform === 'win32') {
		const canonical = await fullPath(existingPath);
		if (!spellingIsInside(resolvedRoot, resolvedTarget, options.allowRoot ?? false)) {
			// The ordinary exact-spelling path adds no inspections. For a differing
			// case spelling, validate the declared root independently:
			// the target walk may actually have visited a different sibling tree.
			await assertSafePath(resolvedRoot, resolvedRoot, {allowRoot: true});
			const canonicalRoot = await canonicalMissingPath(resolvedRoot);
			const tail = resolvedTarget.slice(existingPath.length).split(path.sep).filter(Boolean);
			const canonicalTarget = path.join(canonical, ...tail);
			if (!spellingIsInside(canonicalRoot, canonicalTarget, options.allowRoot ?? false)) {
				throw new RepoLibError(`Path escapes its configured root through an ambiguous Windows filename: "${target}".`);
			}
		}
	}
	return {skipped, entry, type: entryType(entry), missingParent: entry === 'missing' && cursor !== resolvedTarget};
}

async function fullName(target: string) {
	const canonical = await libraryRealpath(target);
	if (path.relative(canonical.toLowerCase(), target.toLowerCase()) !== '') {
		throw new RepoLibError(`Path alias changes its filesystem identity: "${target}". Use the full filename instead.`);
	}
	return canonical;
}

// Metadata checks use no payload handles. Share only overlapping requests.
export const METADATA_CONCURRENCY = 48;
export interface DirectoryChecks {
	inspect(target: string): Promise<Entry>;
	directoryIdentity(target: string, label: string): Promise<FileState>;
	boundary(directory: string): Promise<boolean>;
	payloadBoundary(directory: string): Promise<boolean>;
	location(root: string, directory: string, policy: NonNullable<SafePathOptions['location']>): Promise<void>;
	canonical(target: string): Promise<string>;
}
async function directoryFromRecord(
	read: () => Promise<EntryRecord>,
	target: string,
	label: string,
): Promise<FileState> {
	let record: EntryRecord;
	try {
		record = await read();
	} catch (error) {
		throw new RepoLibError(`${label} does not exist: "${target}".`, {cause: error});
	}
	if (record.entry === 'missing') throw new RepoLibError(`${label} does not exist: "${target}".`);
	if (!record.directory) {
		throw new RepoLibError(`${label} must be a real directory, not a link: "${target}".`);
	}
	return record.directory;
}
const recordReaders = new WeakMap<DirectoryChecks, (target: string) => Promise<EntryRecord>>();
const liveChecks: DirectoryChecks = {
	inspect: target => payloadEntry(target, true),
	directoryIdentity: (target, label) => directoryFromRecord(() => inspectPayloadRecord(target, true), target, label),
	boundary: hasGitProjectBoundary,
	payloadBoundary: hasGitProjectBoundaryConcurrent,
	location: checkLocation,
	canonical: fullName,
};
recordReaders.set(liveChecks, target => inspectPayloadRecord(target, true));
function sharedChecks(share: typeof sharePending, checks: DirectoryChecks): DirectoryChecks {
	const records = share<string, EntryRecord>();
	const boundaries = share<string, boolean>();
	const payloadBoundaries = share<string, boolean>();
	const locations = share<string, void>();
	const names = share<string, string>();
	const parentReader = recordReaders.get(checks);
	const readRecord = (target: string) =>
		records(target, () => (parentReader ? parentReader(target) : checks.inspect(target).then(entry => ({entry}))));
	const wrapped: DirectoryChecks = {
		inspect: target => readRecord(target).then(record => record.entry),
		directoryIdentity: (target, label) =>
			parentReader
				? directoryFromRecord(() => readRecord(target), target, label)
				: checks.directoryIdentity(target, label),
		boundary: target => boundaries(target, () => checks.boundary(target)),
		payloadBoundary: target => payloadBoundaries(target, () => checks.payloadBoundary(target)),
		location: (root, directory, policy) =>
			locations([policy, root, directory].join('\0'), () => checks.location(root, directory, policy)),
		canonical: target => names(target, () => checks.canonical(target)),
	};
	if (parentReader) recordReaders.set(wrapped, readRecord);
	return wrapped;
}
export function concurrentChecks() {
	return sharedChecks(sharePending, liveChecks);
}
/** One traversal of several related paths. Every component is inspected live
 * once, in order, before anything below it. Discard this when the traversal
 * finishes. Never keep it across staging, a write, approval or another check. */
export function traversalChecks(checks: DirectoryChecks = liveChecks) {
	return sharedChecks(<K, V>() => {
		const seen = new Map<K, Promise<V>>();
		return (key: K, read: () => Promise<V>) => {
			let result = seen.get(key);
			if (!result) seen.set(key, (result = read()));
			return result;
		};
	}, checks);
}

/** Recheck the parent before touching a child from an earlier directory listing. */
export function scanDirectoryGuard(root: string, kind: 'projects' | 'payload') {
	const pending = sharePending<string, void>();
	const checks = concurrentChecks();
	return (directory: string) =>
		pending(directory, () =>
			assertSafePath(root, directory, {allowRoot: true, allowMissing: false, rejectNested: kind === 'payload', checks}),
		);
}

export function payloadInspector(checks = concurrentChecks()) {
	const parents = sharePending<string, Awaited<ReturnType<typeof inspectSafePath>>>();
	return async (root: string, file: string) => {
		const target = path.join(root, fromPortablePath(file));
		if (hasWindowsStreamPath(target)) throw new RepoLibError('Windows alternate data streams are not supported.');
		if (!file || isReservedPayloadPath(file) || toPortablePath(path.relative(root, target)) !== file)
			throw new RepoLibError('Choose a file from the current project.');
		const parent = path.dirname(target);
		const {skipped, type} = await parents(root + '\0' + parent, () =>
			inspectSafePath(root, parent, {allowRoot: true, checks, rejectNested: true, inspectParent: true}),
		);
		if (skipped) return skipped;
		if (type === 'missing') return type;
		// Refresh can skip an inaccessible source while still pruning unrelated
		// tracked copies. A profile switch must reject the same type conflict.
		if (type !== 'directory') return 'non-directory' as const;
		const entry = await payloadEntry(target, true);
		if (process.platform === 'win32' && entry !== 'missing' && entry !== 'link') await fullName(target);
		return entry === 'directory' && (await hasGitProjectBoundary(target)) ? ('nested-project' as const) : entry;
	};
}

export async function walkRegularFiles(
	root: string,
	options: {excludedRoots?: readonly string[]; mirrorRoot?: string} = {},
	signal?: AbortSignal,
): Promise<WalkResult> {
	signal?.throwIfAborted();
	return walkWithinBoundaries(
		root,
		createNestedProjectMatcher(options.excludedRoots ?? []),
		signal,
		root,
		options.mirrorRoot,
	);
}

async function walkWithinBoundaries(
	root: string,
	crossesExcludedRoot: (candidate: string) => boolean,
	signal?: AbortSignal,
	relativeTo = root,
	mirrorRoot?: string,
): Promise<WalkResult> {
	const resolvedRoot = path.resolve(root);
	const reportRoot = path.resolve(relativeTo);
	// A read-only vault's children exist only in this session's snapshot. Check
	// the physical mount around the walk and the checkout at every descent.
	const session = activeVault();
	const snapshot = session && !session.writing && session.tree === vaultFiles(resolvedRoot) ? session : undefined;
	const guard = snapshot ? undefined : scanDirectoryGuard(reportRoot, 'payload');
	const files: string[] = [];
	const skipped = new Map<string, SkippedPath['reason']>();
	const checks = concurrentChecks();
	const recordLeaf = (entry: Pick<Dirent, 'isSymbolicLink' | 'isFile' | 'isDirectory'>, file: string) => {
		if (entry.isSymbolicLink()) skipped.set(file, 'link');
		else if (entry.isDirectory()) return false;
		else if (entry.isFile()) files.push(file);
		else skipped.set(file, 'special');
		return true;
	};

	interface Folder {
		parent: string;
		absolute: string;
		relativePath: string;
	}
	const list = async (directory: string): Promise<Folder[]> => {
		signal?.throwIfAborted();
		const folders: Folder[] = [];
		let entries;
		try {
			entries = await libraryEntries(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return folders;
			}
			throw error;
		}

		signal?.throwIfAborted();
		for (const [index, entry] of entries.entries()) {
			// A flat directory can contain no further I/O. Give queued cancellation
			// events a turn even while processing a long run of regular files.
			if (signal && index > 0 && index % 256 === 0) await yieldToEventLoop();
			signal?.throwIfAborted();
			const name = decodePathBytes(entry.name);
			const absolute = path.join(directory, name);
			const relativePath = toPortablePath(path.relative(reportRoot, absolute));

			if (isReservedPayloadPath(relativePath)) skipped.set(relativePath, 'reserved');
			else if (crossesExcludedRoot(absolute)) skipped.set(relativePath, 'nested-project');
			else if (!recordLeaf(entry, relativePath)) folders.push({parent: directory, absolute, relativePath});
		}
		return folders;
	};
	// One budget covers the whole walk. Check each directory immediately
	// before descent, including the mirror's live ancestors.
	const visit = async ({parent, absolute, relativePath}: Folder): Promise<Folder[]> => {
		if (guard) await guard(parent);
		const entry = await libraryStat(absolute);
		if (!entry) throw new RepoLibError('Library directory changed during traversal.');
		if (recordLeaf(entry, relativePath)) return [];
		if (
			(await hasGitProjectBoundary(absolute)) ||
			(mirrorRoot &&
				(await crossesNestedGitWorktree(
					mirrorRoot,
					path.join(mirrorRoot, fromPortablePath(relativePath)),
					undefined,
					checks,
				)))
		) {
			skipped.set(relativePath, 'nested-project');
			return [];
		}
		return list(absolute);
	};

	await assertSafePath(resolvedRoot, resolvedRoot, {allowRoot: true});
	const folders = await list(resolvedRoot);
	await visitConcurrent(folders, 12, visit, signal);
	if (snapshot && folders.length) await snapshot.checkPublishedLocation();
	signal?.throwIfAborted();
	return {
		files: sortPayloadPaths(files),
		skipped: sortPayloadPaths([...skipped.keys()]).map(relativePath => ({
			relativePath,
			reason: skipped.get(relativePath)!,
		})),
	};
}

/** Coalesce repeated selections only when both spellings refer to the same file. */
export async function addPayloadPath(files: Map<string, string>, root: string, file: string) {
	const identity = payloadPathIdentity(file);
	const previous = files.get(identity);
	if (previous === undefined) {
		files.set(identity, file);
		return true;
	}
	if (previous !== file)
		await assertSameNativePathIdentity(
			path.join(root, fromPortablePath(previous)),
			path.join(root, fromPortablePath(file)),
		);
	return false;
}

export async function collectSelectedFiles(
	projectRoot: string,
	selectedPaths: readonly string[],
	excludedRoots: readonly string[],
	signal?: AbortSignal,
	mirrorRoot?: string,
): Promise<WalkResult> {
	signal?.throwIfAborted();
	const crossesExcludedRoot = createNestedProjectMatcher(excludedRoots);
	const files = new Map<string, string>();
	const skipped: SkippedPath[] = [];
	const walkedRoots = new Map<string, string>();
	// Membership depends on path depth, not the number of earlier selections.
	const alreadyWalked = async (directory: string): Promise<boolean> => {
		let cursor = directory;
		for (;;) {
			const previous = walkedRoots.get(payloadPathIdentity(cursor));
			if (previous !== undefined) {
				await assertSameNativePathIdentity(previous, cursor);
				return true;
			}
			const parent = path.dirname(cursor);
			if (parent === cursor) return false;
			cursor = parent;
		}
	};
	// Visit ancestors first so overlapping selections share their completed walk.
	// Still validate each explicit path below: a parent walk skipping a link or
	// a missing child must never make that explicit selection silently valid.
	const orderedSelections = selectedPaths
		.map(selected => path.resolve(selected))
		.sort((first, second) => first.length - second.length);

	const checks = concurrentChecks();
	const mirror = payloadInspector();
	const classify = async (absolute: string) => {
		const relativePath = toPortablePath(path.relative(projectRoot, absolute)) || '.';
		const {skipped, type} = await inspectSafePath(
			projectRoot,
			absolute,
			{allowRoot: true, allowMissing: false, checks},
			crossesExcludedRoot,
		);
		if (skipped) return {relativePath, type: skipped};
		if (mirrorRoot && relativePath !== '.' && (await mirror(mirrorRoot, relativePath)) === 'nested-project')
			return {relativePath, type: 'nested-project' as const};
		return {relativePath, type};
	};
	const entries = await mapConcurrent(orderedSelections, METADATA_CONCURRENCY, classify, signal);
	for (const [index, {relativePath, type}] of entries.entries()) {
		signal?.throwIfAborted();
		if (type === 'file') {
			await addPayloadPath(files, projectRoot, relativePath);
		} else if (type === 'directory') {
			const absolute = orderedSelections[index]!;
			if (await alreadyWalked(absolute)) continue;
			// Earlier walks may have taken time. Check both sides again before descent.
			if ((await classify(absolute)).type !== 'directory')
				throw new RepoLibError(`The selected folder changed. Select it again: "${absolute}".`);
			const nested = await walkWithinBoundaries(absolute, crossesExcludedRoot, signal, projectRoot, mirrorRoot);
			walkedRoots.set(payloadPathIdentity(absolute), absolute);
			for (const file of nested.files) await addPayloadPath(files, projectRoot, file);
			for (const item of nested.skipped) skipped.push(item);
		} else {
			skipped.push({relativePath, reason: type === 'missing' ? 'special' : type});
		}
	}

	signal?.throwIfAborted();
	return {files: sortPayloadPaths([...files.values()]), skipped};
}

function assertCheckedCopyState(
	source: string,
	destination: string,
	from: Entry,
	to: Entry,
	expected: CopyFileState,
): void {
	const first = typeof from === 'string' ? null : from;
	const second = typeof to === 'string' ? (to === 'missing' ? null : undefined) : to;
	const target = !sameFileState(expected.source, first)
		? source
		: second === undefined || !sameFileState(expected.destination, second)
			? destination
			: null;
	if (target)
		throw new RepoLibError(
			`File changed since the copy was planned: "${target}". No replacement was made for this file; retry after other writers have stopped.`,
		);
}

export async function copyFileAtomic(
	source: string,
	destination: string,
	destinationRoot: string,
	expectedState?: CopyFileState,
	sourceRoot: string = path.dirname(source),
	options: CopyChecks & {
		/** Ownership checks at the start of the first traversal, before the source is read. */
		beforeCopy?: (checks: DirectoryChecks) => Promise<void>;
		/** Counts bytes staged in a vault transaction, before the file is published. */
		onEncryptedChunk?: (length: number) => void;
		/** Linked copies verify Git ownership and the reviewed bytes at publication. */
		linked?: {
			beforePublish: (checks?: DirectoryChecks) => Promise<void>;
			onChunk: (bytes: Buffer) => void;
		};
	} = {},
): Promise<void> {
	const {signal, libraryRoot} = options;
	signal?.throwIfAborted();
	// Both paths usually have most of their ancestors in common. Each call is
	// a new live traversal, so staging can never outlast an earlier inspection.
	const checkBoundaries = async (before?: typeof options.beforeCopy) => {
		const checks = traversalChecks(options.checks);
		const shared = {rejectNested: true, checks, ...(libraryRoot !== undefined && {libraryRoot})};
		const [, to, from] = await drainAll([
			before ? before(checks) : Promise.resolve(),
			checkedPath(destinationRoot, destination, shared),
			checkedPath(sourceRoot, source, {allowMissing: false, ...shared}),
		]);
		return [to, from] as const;
	};
	const [to, from] = await checkBoundaries(options.beforeCopy);
	signal?.throwIfAborted();
	if (typeof from.entry === 'string') throw new RepoLibError(`Only regular files can be copied: "${source}".`);
	if (typeof to.entry === 'string' && to.entry !== 'missing')
		throw new RepoLibError(`Cannot replace non-file destination "${destination}".`);
	const expected = expectedState ?? {source: from.entry, destination: to.entry === 'missing' ? null : to.entry};
	if (to.missingParent && !expected.destination) {
		const parent = path.dirname(destination);
		await libraryMkdir(parent, {recursive: true, mode: 0o700});
		// Never attach to a concurrent sibling's pre-mkdir 'missing' lookup.
		await assertSafePath(destinationRoot, parent, {
			allowRoot: true,
			allowMissing: false,
			rejectNested: true,
			...(libraryRoot !== undefined && {libraryRoot}),
		});
		// Creating missing directories ran after the initial traversal.
		await assertCopyState(source, destination, expected);
	} else if (expectedState) {
		assertCheckedCopyState(source, destination, from.entry, to.entry, expected);
	}
	signal?.throwIfAborted();
	const recheck = async () => {
		const [recheckedTo, recheckedFrom] = await checkBoundaries(
			options.linked ? checks => options.linked!.beforePublish(checks) : undefined,
		);
		assertCheckedCopyState(source, destination, recheckedFrom.entry, recheckedTo.entry, expected);
		signal?.throwIfAborted();
	};
	async function* chunks() {
		for await (const bytes of libraryRead(source, signal, expected.source)) {
			options.linked?.onChunk(bytes);
			yield bytes;
		}
	}
	const store = vaultFiles(destination);
	if (store) {
		async function* verifiedSource() {
			for await (const bytes of chunks()) {
				yield bytes;
				options.onEncryptedChunk?.(bytes.length);
				signal?.throwIfAborted();
			}
			await recheck();
		}
		await store.write(destination, verifiedSource(), !expected.destination);
		return;
	}
	// Replacement cannot widen the previous file's access.
	const allowed = expected.destination ? Number(expected.destination.mode) & 0o777 : 0o700;
	const mode = Number(expected.source.mode) & allowed;
	await replaceFileAtomic(
		destination,
		async temporary => {
			if (vaultFiles(source)) {
				// Only the intended worktree gets a plaintext sibling. An incomplete
				// read, authentication failure or cancellation must leave the old copy.
				const handle = await open(temporary, 'wx', mode);
				const changed = () => new RepoLibError('The temporary restore file changed. Review the restore again.');
				let staged: FileState;
				try {
					for await (const chunk of chunks()) {
						let offset = 0;
						while (offset < chunk.length) {
							signal?.throwIfAborted();
							const {bytesWritten} = await handle.write(chunk, offset, chunk.length - offset);
							offset += bytesWritten;
						}
					}
					await handle.sync();
					const current = await handle.stat({bigint: true});
					if (!current.isFile() || current.size !== expected.source.size || current.nlink !== 1n) throw changed();
					staged = current;
				} finally {
					await handle.close();
				}
				// Windows can finalize timestamps on close. Bind the closed file
				// to the open handle before checking its complete snapshot again.
				const closed = process.platform === 'win32' ? await fileState(temporary, 'source') : staged;
				if (!closed || closed.dev !== staged.dev || closed.ino !== staged.ino || closed.size !== staged.size)
					throw changed();
				await recheck();
				if (!sameFileState(closed, await fileState(temporary, 'source'))) throw changed();
				signal?.throwIfAborted();
				return;
			}
			await copyFile(source, temporary, constants.COPYFILE_EXCL);
			if (process.platform !== 'win32') await chmod(temporary, mode);
			// Staging can take time. Never publish a copy if either side changed meanwhile.
			await recheck();
		},
		options.linked && !expected.destination ? 'create' : 'replace',
	);
}

/** The vault and native reader can yield differently sized chunks. Drain both
 * through authenticated EOF, including when their first bytes differ. */
async function compareVaultFiles(first: string, second: string, signal?: AbortSignal, expected?: CopyFileState) {
	let source: FileState | null;
	let destination: FileState | null;
	if (expected && expected.destination && expected.source.size === expected.destination.size) {
		source = expected.source;
		destination = expected.destination;
	} else {
		[source, destination] = await drainAll([fileState(first, 'source'), fileState(second, 'destination')]);
		if (expected && (!sameFileState(expected.source, source) || !sameFileState(expected.destination, destination)))
			throw new RepoLibError('File changed while comparing the two copies.');
		if (!source || !destination || source.size !== destination.size) return false;
	}
	const other = libraryRead(second, signal, destination);
	let remaining: Buffer | undefined;
	let equal = true;
	try {
		for await (const chunk of libraryRead(first, signal, source)) {
			let offset = 0;
			while (offset < chunk.length) {
				if (!remaining?.length) {
					const next = await other.next();
					if (next.done) throw new RepoLibError('File changed while comparing the two copies.');
					remaining = next.value;
				}
				const length = Math.min(chunk.length - offset, remaining.length);
				if (!chunk.subarray(offset, offset + length).equals(remaining.subarray(0, length))) equal = false;
				remaining = remaining.subarray(length);
				offset += length;
			}
		}
		if (remaining?.length || !(await other.next()).done)
			throw new RepoLibError('File changed while comparing the two copies.');
		await assertCopyState(first, second, {source, destination});
		signal?.throwIfAborted();
		return equal;
	} catch (error) {
		if (
			expected &&
			error instanceof Error &&
			'code' in error &&
			(error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR')
		)
			throw new RepoLibError('File changed while comparing the two copies.');
		throw error;
	} finally {
		await other.return(undefined);
	}
}

export async function filesEqual(
	first: string,
	second: string,
	signal?: AbortSignal,
	expected?: CopyFileState,
): Promise<boolean> {
	signal?.throwIfAborted();
	if (vaultFiles(first) || vaultFiles(second)) return compareVaultFiles(first, second, signal, expected);
	const handles: FileHandle[] = [];
	const acquire = async (file: string) => {
		const handle = await open(file, expected ? readFlags : 'r');
		handles.push(handle);
		return {handle, stats: await handle.stat({bigint: true})};
	};
	try {
		const [{handle: firstHandle, stats: firstStat}, {handle: secondHandle, stats: secondStat}] = await drainAll([
			acquire(first),
			acquire(second),
		]);
		if (expected && (!sameFileState(expected.source, firstStat) || !sameFileState(expected.destination, secondStat)))
			throw new RepoLibError('File changed while comparing the two copies.');
		signal?.throwIfAborted();
		if (!firstStat.isFile() || !secondStat.isFile() || firstStat.size !== secondStat.size) {
			return false;
		}
		// One byte beyond a small file permits an actual EOF read even if the
		// file changed after stat. A matching full block resumes normal reads.
		const probeLimit = 64 * 1024;
		const size = Number(firstStat.size);
		const firstBlockSize = Math.min(probeLimit, size + 1);
		const nextBlockSize = size > 2 * probeLimit ? Math.min(1024 * 1024, size - firstBlockSize) : probeLimit;
		// An inspection is limited to its captured size, even if a writer keeps
		// appending. The caller checks the paths against the snapshot after reading.
		let remaining = expected ? size : Infinity;
		let firstBuffer = Buffer.allocUnsafe(firstBlockSize);
		let secondBuffer = Buffer.allocUnsafe(firstBlockSize);
		while (remaining > 0) {
			const length = Math.min(firstBuffer.length, remaining);
			// Settle both reads before cleanup closes their handles on cancellation.
			const [firstBytes, secondBytes] = await drainAll([
				readBlock(firstHandle, firstBuffer, signal, length),
				readBlock(secondHandle, secondBuffer, signal, length),
			]);
			if (
				firstBytes !== secondBytes ||
				!firstBuffer.subarray(0, firstBytes).equals(secondBuffer.subarray(0, secondBytes))
			) {
				return false;
			}
			// readBlock returns a partial block only after observing EOF. Both
			// matching partial blocks are complete; another EOF read adds no evidence.
			if (firstBytes < length) return !expected;
			remaining -= firstBytes;
			if (!remaining) break;
			if (firstBuffer.length !== nextBlockSize) {
				firstBuffer = Buffer.allocUnsafe(nextBlockSize);
				secondBuffer = Buffer.allocUnsafe(nextBlockSize);
			}
		}
		return true;
	} catch (error) {
		if (!expected && (error as NodeJS.ErrnoException).code === 'ENOENT') {
			return false;
		}
		throw error;
	} finally {
		await drainAll(handles.map(handle => handle.close()));
	}
}

async function removeEmptyParents(directory: string, stopAt: string): Promise<void> {
	let cursor = path.resolve(directory);
	const stop = path.resolve(stopAt);
	while (cursor !== stop && isPathInside(stop, cursor, {allowEqual: false})) {
		try {
			await libraryRmdir(cursor);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT') {
				return;
			}
			throw error;
		}
		cursor = path.dirname(cursor);
	}
}

// Probe an existing Git marker without writing a test file or trusting core.ignorecase.
// Linked worktrees use a file here, so compare native identities instead of directory types.
export async function caseInsensitiveCheckout(root: string) {
	if (process.platform === 'win32') return true;
	let alternate;
	try {
		alternate = await lstat(path.join(root, '.GIT'), {bigint: true});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
	const marker = await lstat(path.join(root, '.git'), {bigint: true});
	return marker.dev === alternate.dev && marker.ino === alternate.ino;
}

interface DirectorySnapshot {
	names: ReadonlySet<string>;
	/** Lowercase names for plaintext storage. Encrypted storage has no aliases
	 * beyond an exact lookup. Null when a name needs the native volume's rules. */
	folded?: ReadonlySet<string> | null;
}

/** Snapshot names once. A missing directory cannot contain an indexed path. */
async function snapshotDirectory(directory: string): Promise<DirectorySnapshot> {
	try {
		if (vaultFiles(directory)) {
			const entries = await libraryEntries(directory);
			return {names: new Set(entries.map(entry => payloadPathIdentity(decodePathBytes(entry.name))))};
		}
		const entries = (await readdir(directory, {encoding: 'buffer'})).map(decodePathBytes);
		return {
			names: new Set(entries.map(payloadPathIdentity)),
			folded: entries.every(name => /^[\x20-\x7e]*$/u.test(name))
				? new Set(entries.map(name => name.toLowerCase()))
				: null,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return {names: new Set()};
	}
}

function isSimpleAsciiFilename(name: string): boolean {
	const length = name.length;
	if (length === 0) return false;
	for (let i = 0; i < length - 1; i++) {
		const code = name.charCodeAt(i);
		if (code < 0x20 || code > 0x7d) return false;
	}
	const last = name.charCodeAt(length - 1);
	return last >= 0x21 && last <= 0x7d && last !== 0x2e;
}

/** Decide from names alone only if no native spelling rule can match an entry.
 * Generated Windows short names contain a tilde. Windows also drops trailing
 * dots and spaces. Unicode names can fold or normalize differently per volume. */
function cannotAlias(name: string, {names, folded}: DirectorySnapshot) {
	if (folded === undefined || !names.size) return true;
	return folded !== null && isSimpleAsciiFilename(name) && !folded.has(name.toLowerCase());
}

/** True only when relativePath is a normalized, well-formed portable relative
 * path that resolves strictly inside any absolute root with lossless relative mapping. */
function isCleanPortableRelativePath(value: string): boolean {
	const length = value.length;
	if (length === 0) return false;
	const isWin32 = process.platform === 'win32';
	let start = 0;
	for (let i = 0; i <= length; i++) {
		const code = i < length ? value.charCodeAt(i) : 47;
		if (code === 47) {
			const segmentLength = i - start;
			if (segmentLength === 0) return false;
			if (segmentLength === 1 && value.charCodeAt(start) === 46) return false;
			if (segmentLength === 2 && value.charCodeAt(start) === 46 && value.charCodeAt(start + 1) === 46) return false;
			start = i + 1;
		} else if (isWin32 && (code === 92 || code === 58)) {
			return false;
		} else if (code >= 0xd800 && code <= 0xdfff) {
			if (code <= 0xdbff && i + 1 < length) {
				const low = value.charCodeAt(i + 1);
				if (low >= 0xdc00 && low <= 0xdfff) {
					i++;
					continue;
				}
			}
			return false;
		}
	}
	return true;
}

async function visitTrackedLibraryPaths(
	libraryProjectRoot: string,
	trackedPaths: ReadonlySet<string>,
	excludedLibraryRoots: readonly string[],
	worktreeProjectRoot: string | undefined,
	signal: AbortSignal | undefined,
	visit: (relativePath: string, target: string) => Promise<void>,
): Promise<SkippedPath[]> {
	signal?.throwIfAborted();
	const skipped: SkippedPath[] = [];
	if (trackedPaths.size === 0) return skipped;
	const resolvedLibraryRoot = path.resolve(libraryProjectRoot);
	const libraryPrefix = resolvedLibraryRoot.endsWith(path.sep) ? resolvedLibraryRoot : resolvedLibraryRoot + path.sep;
	const hasExcluded = excludedLibraryRoots.length > 0;
	const isWin32 = process.platform === 'win32';
	const crossesExcludedRoot = createNestedProjectMatcher(excludedLibraryRoots);
	// The index commonly contains thousands of source paths while the library
	// contains only a few private files. Snapshot directory membership lazily so
	// an absent subtree is skipped even when its ancestors contain other payload.
	// This snapshot is local to this call; all possible removals retain live checks.
	await assertSafePath(libraryProjectRoot, libraryProjectRoot, {allowRoot: true});
	const topLevel = await snapshotDirectory(libraryProjectRoot);
	signal?.throwIfAborted();
	const snapshots = new Map<string, DirectorySnapshot>();
	const validatedAbsentPaths = new Set<string>();
	const mayContainPayload = async (relativePath: string): Promise<boolean> => {
		const parts = relativePath.split('/');
		let directory = resolvedLibraryRoot;
		let snapshot = topLevel;
		for (let index = 0; index < parts.length; index++) {
			signal?.throwIfAborted();
			const name = parts[index]!;
			const child = path.join(directory, name);
			// These are optimization caches, not case-insensitive membership sets.
			// Distinct native directories can share a JavaScript Unicode lowercase
			// key; reusing their entries could leave indexed payload unpruned.
			const identity = child;
			if (!snapshot.names.has(payloadPathIdentity(name))) {
				if (cannotAlias(name, snapshot)) return false;
				if (!validatedAbsentPaths.has(identity)) {
					// A different spelling can still identify a real file on this volume.
					const {type} = await checkedPath(libraryProjectRoot, child);
					if (type !== 'missing') {
						if (worktreeProjectRoot && !(await caseInsensitiveCheckout(worktreeProjectRoot)))
							throw new RepoLibError(
								'Library and checkout path spellings disagree. Check the saved filename before cleanup.',
							);
						return true;
					}
					validatedAbsentPaths.add(identity);
				}
				return false;
			}
			if (index === parts.length - 1) return true;
			let cached = snapshots.get(identity);
			if (cached === undefined) {
				// A safe snapshot needs several ancestor and boundary inspections.
				// Amortize that setup only for substantial indexed inputs.
				if (trackedPaths.size < 16) return true;
				// Never inspect a linked, special, conflicting or protected subtree.
				// Its exact indexed candidate retains the ordinary checks below.
				if ((await getPathType(child)) !== 'directory') return true;
				if (
					worktreeProjectRoot !== undefined &&
					(await crossesNestedGitWorktree(
						worktreeProjectRoot,
						path.join(worktreeProjectRoot, ...parts.slice(0, index + 1)),
					))
				)
					return true;
				await assertSafePath(libraryProjectRoot, child);
				if (await crossesNestedGitWorktree(libraryProjectRoot, child)) return true;
				signal?.throwIfAborted();
				cached = await snapshotDirectory(child);
				signal?.throwIfAborted();
				snapshots.set(identity, cached);
			}
			directory = child;
			snapshot = cached;
		}
		return true;
	};
	// Most indexed paths have no library copy. Order only the remaining ones.
	const present: string[] = [];
	for (const relativePath of trackedPaths) {
		signal?.throwIfAborted();
		if (isReservedPayloadPath(relativePath)) {
			continue;
		}
		if (isCleanPortableRelativePath(relativePath)) {
			if (hasExcluded && crossesExcludedRoot(libraryPrefix + fromPortablePath(relativePath))) {
				present.push(relativePath);
				continue;
			}
			// Walk already-snapshotted directories synchronously without allocating
			// path arrays or microtasks for absent subtrees.
			let snapshot = topLevel;
			let directory = resolvedLibraryRoot;
			let pos = 0;
			let needAsync = false;
			let maybePresent = false;
			for (;;) {
				const slash = relativePath.indexOf('/', pos);
				const name =
					slash === -1 ? (pos === 0 ? relativePath : relativePath.slice(pos)) : relativePath.slice(pos, slash);
				const nameKey = isWin32 ? name.toLowerCase() : name;
				if (!snapshot.names.has(nameKey)) {
					if (cannotAlias(name, snapshot)) break;
					const child = directory.endsWith(path.sep) ? directory + name : directory + path.sep + name;
					if (validatedAbsentPaths.has(child)) break;
					needAsync = true;
					break;
				}
				if (slash === -1) {
					maybePresent = true;
					break;
				}
				const child = directory.endsWith(path.sep) ? directory + name : directory + path.sep + name;
				const cached = snapshots.get(child);
				if (cached === undefined) {
					needAsync = true;
					break;
				}
				directory = child;
				snapshot = cached;
				pos = slash + 1;
			}
			if (!maybePresent && !needAsync) continue;
			if (needAsync && !(await mayContainPayload(relativePath))) continue;
			present.push(relativePath);
			continue;
		}
		const target = path.resolve(libraryProjectRoot, fromPortablePath(relativePath));
		if (
			!crossesExcludedRoot(target) &&
			isWellFormedUnicode(relativePath) &&
			!hasWindowsStreamPath(target) &&
			isPathInside(libraryProjectRoot, target, {allowEqual: false}) &&
			toPortablePath(path.relative(libraryProjectRoot, target)) === relativePath &&
			!(await mayContainPayload(relativePath))
		) {
			continue;
		}
		present.push(relativePath);
	}
	for (const relativePath of sortPayloadPaths(present)) {
		signal?.throwIfAborted();
		const target = path.resolve(libraryProjectRoot, fromPortablePath(relativePath));
		if (crossesExcludedRoot(target)) {
			skipped.push({relativePath, reason: 'nested-project'});
			continue;
		}
		if (
			worktreeProjectRoot !== undefined &&
			(await crossesNestedGitWorktree(
				worktreeProjectRoot,
				path.join(worktreeProjectRoot, fromPortablePath(relativePath)),
			))
		) {
			skipped.push({relativePath, reason: 'nested-project'});
			continue;
		}
		// Inspect the leaf without following it, after validating its ancestors.
		// Exact links are protected omissions; linked ancestors remain errors.
		await assertSafePath(libraryProjectRoot, path.dirname(target), {allowRoot: true});
		const type = await getPathType(target);
		if (type === 'missing') {
			continue;
		}
		if (type === 'link' || type === 'special') {
			skipped.push({relativePath, reason: type});
			continue;
		}
		await assertSafePath(libraryProjectRoot, target, {allowMissing: true});
		if (await crossesNestedGitWorktree(libraryProjectRoot, target)) {
			skipped.push({relativePath, reason: 'nested-project'});
			continue;
		}
		if (type === 'directory') {
			const mirrorRoot = worktreeProjectRoot && path.join(worktreeProjectRoot, fromPortablePath(relativePath));
			const contents = await walkWithinBoundaries(target, crossesExcludedRoot, signal, target, mirrorRoot);
			if (contents.skipped.length > 0) {
				skipped.push({relativePath, reason: contents.skipped[0]!.reason});
				continue;
			}
			// A tracked file can be replaced locally by a directory containing a
			// child repository. Its library mirror need not contain a .git marker.
			let containsNestedPayload = false;
			if (worktreeProjectRoot !== undefined) {
				for (const file of contents.files) {
					const source = path.join(worktreeProjectRoot, fromPortablePath(relativePath), fromPortablePath(file));
					if (await crossesNestedGitWorktree(worktreeProjectRoot, source)) {
						containsNestedPayload = true;
						break;
					}
				}
			}
			if (containsNestedPayload) {
				skipped.push({relativePath, reason: 'nested-project'});
				continue;
			}
			signal?.throwIfAborted();
			throw new RepoLibError(
				`Library directory "${target}" conflicts with a tracked file. Its contents were preserved. Move the library directory to a safe location before retrying.`,
			);
		}
		// Only remove the exact indexed file, never recursively remove descendants.
		signal?.throwIfAborted();
		await visit(relativePath, target);
	}
	signal?.throwIfAborted();
	return skipped;
}

export async function planTrackedLibraryCleanup(
	libraryRoot: string,
	tracked: ReadonlySet<string>,
	excluded: readonly string[],
	worktree: string,
	signal?: AbortSignal,
) {
	const files = new Map<string, FileState>();
	const skipped = await visitTrackedLibraryPaths(
		libraryRoot,
		tracked,
		excluded,
		worktree,
		signal,
		async (relative, target) => {
			const state = await fileState(target, 'destination');
			if (state) files.set(relative, state);
		},
	);
	return {files, skipped};
}

export function assertSameCleanupPlan(
	approved: ReadonlyMap<string, FileState>,
	current: ReadonlyMap<string, FileState>,
) {
	if (
		approved.size !== current.size ||
		[...current].some(([file, state]) => !sameFileState(approved.get(file) ?? null, state))
	) {
		throw new RepoLibError('Tracked library files changed during review. Review the sync again.');
	}
}

export async function removeTrackedLibraryPaths(
	libraryProjectRoot: string,
	trackedPaths: ReadonlySet<string>,
	excludedLibraryRoots: readonly string[],
	worktreeProjectRoot?: string,
	signal?: AbortSignal,
	approved?: ReadonlyMap<string, FileState>,
): Promise<CleanupResult> {
	const removed: string[] = [];
	const skipped = await visitTrackedLibraryPaths(
		libraryProjectRoot,
		trackedPaths,
		excludedLibraryRoots,
		worktreeProjectRoot,
		signal,
		async (relative, target) => {
			if (approved) {
				const expected = approved.get(relative);
				if (!expected || !sameFileState(expected, await fileState(target, 'destination'))) {
					throw new RepoLibError(`Library file changed during review: "${relative}". Review the sync again.`);
				}
				signal?.throwIfAborted();
			}
			await libraryRemove(target, true);
			removed.push(relative);
			await removeEmptyParents(path.dirname(target), libraryProjectRoot);
		},
	);
	return {removed, skipped};
}
