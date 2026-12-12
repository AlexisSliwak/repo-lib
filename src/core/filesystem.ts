import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	open,
	type FileHandle,
	readdir,
	realpath,
	rmdir,
	rm,
	stat,
} from 'node:fs/promises';
import path from 'node:path';
import {constants, type BigIntStats} from 'node:fs';
import {setImmediate as yieldToEventLoop} from 'node:timers/promises';
import {replaceFileAtomic} from './atomic-file.js';
import {drainAll} from './concurrency.js';
import {RepoLibError} from './errors.js';
import {
	createNestedProjectMatcher,
	decodePathBytes,
	fromPortablePath,
	hasWindowsStreamPath,
	isGitMetadataName,
	isPathInside,
	isReservedPayloadPath,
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

export type FileState = Pick<BigIntStats, 'dev' | 'ino' | 'mode' | 'size' | 'mtimeNs' | 'ctimeNs'>;

export interface CopyFileState {
	readonly source: FileState;
	readonly destination: FileState | null;
}

export async function fileState(target: string, role: 'source' | 'destination'): Promise<FileState | null> {
	try {
		const value = await lstat(target, {bigint: true});
		if (!value.isFile()) {
			const type = value.isDirectory() ? 'directory' : value.isSymbolicLink() ? 'link' : 'special file';
			throw new RepoLibError(`Cannot copy "${target}" because the ${role} is a ${type}.`);
		}
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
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

export function sameFileState(previous: FileState | null, current: FileState | null): boolean {
	return previous === null || current === null
		? previous === current
		: (['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const).every(key => previous[key] === current[key]);
}

export const maxReviewBytes = 256 * 1024;

const readFlags =
	process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Read only the regular file captured in the plan, even if the path was replaced. */
export async function readReviewText(target: string, expected: FileState, signal: AbortSignal): Promise<string | null> {
	signal.throwIfAborted();
	if (expected.size > BigInt(maxReviewBytes)) throw new RepoLibError('File exceeds the preview limit.');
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
		try {
			const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(buffer.subarray(0, count));
			// A text preview permits tabs and line endings, but no other control characters.
			return /\p{Cc}(?<![\t\r\n])/u.test(text) ? null : text;
		} catch {
			return null;
		}
	} finally {
		await handle.close();
	}
}

export async function assertCopyState(source: string, destination: string, expected: CopyFileState): Promise<void> {
	for (const [target, role] of [
		[source, 'source'],
		[destination, 'destination'],
	] as const) {
		const previous = expected[role];
		const current = await fileState(target, role);
		if (!sameFileState(previous, current)) {
			throw new RepoLibError(
				`File changed since the copy was planned: "${target}". No replacement was made for this file; retry after other writers have stopped.`,
			);
		}
	}
}

export async function getPathType(target: string): Promise<'missing' | 'file' | 'directory' | 'link' | 'special'> {
	try {
		const value = await lstat(target);
		if (value.isSymbolicLink()) {
			return 'link';
		}
		if (value.isFile()) {
			return 'file';
		}
		if (value.isDirectory()) {
			return 'directory';
		}
		return 'special';
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return 'missing';
		}
		throw error;
	}
}

/** Bare repositories and separate Git administration directories have no .git entry. */
export async function isGitAdministrativeDirectory(directory: string): Promise<boolean> {
	const head = await getPathType(path.join(directory, 'HEAD'));
	if (head !== 'file' && head !== 'link') return false;
	const objects = await getPathType(path.join(directory, 'objects'));
	if (objects === 'directory' || objects === 'link') {
		const refs = await getPathType(path.join(directory, 'refs'));
		if (refs === 'directory' || refs === 'link') return true;
	}
	// Linked-worktree administration uses the common repository's objects and refs.
	return (
		(await getPathType(path.join(directory, 'commondir'))) === 'file' &&
		(await getPathType(path.join(directory, 'gitdir'))) === 'file'
	);
}

export async function hasGitProjectBoundary(directory: string): Promise<boolean> {
	return (
		(await getPathType(path.join(directory, '.git'))) !== 'missing' || (await isGitAdministrativeDirectory(directory))
	);
}

export async function assertOutsideGitAdministration(root: string, library = false): Promise<void> {
	let cursor = path.parse(root).root;
	for (const component of path.relative(cursor, root).split(path.sep).filter(Boolean)) {
		cursor = path.join(cursor, component);
		const type = await getPathType(cursor);
		if (type === 'link') throw new RepoLibError(`Symbolic links and junctions are not followed: "${cursor}".`);
		if (
			library &&
			cursor !== root &&
			type === 'directory' &&
			(await getPathType(path.join(cursor, '.git'))) !== 'missing'
		) {
			if (isGitMetadataName(path.relative(cursor, root).split(path.sep)[0]!))
				throw new RepoLibError('The library is inside Git administration. Choose another directory.');
			throw new RepoLibError(
				'The library is inside a Git checkout. Move it outside every Git checkout before continuing.',
			);
		}
		if (isGitMetadataName(component) || (type === 'directory' && (await isGitAdministrativeDirectory(cursor)))) {
			throw new RepoLibError(
				`The directory "${root}" is inside Git administration at "${cursor}". Choose another directory.`,
			);
		}
	}
}

export async function crossesNestedGitWorktree(
	projectRoot: string,
	candidate: string,
	removedTrackedSymlinks?: ReadonlySet<string>,
): Promise<boolean> {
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
		const type = await getPathType(cursor);
		if (type === 'link' && index < components.length - 1) {
			// A Git tree update can remove its own tracked link before creating
			// files at this location. Stop here without inspecting its referent.
			if (removedTrackedSymlinks?.has(cursor)) return false;
			throw new RepoLibError(`Symbolic links and junctions are not followed: "${cursor}".`);
		}
		if (type !== 'directory') return false;
		if (await hasGitProjectBoundary(cursor)) {
			return true;
		}
	}
	return false;
}

// Windows directory case sensitivity is configurable, even for ASCII names.
// Only drive-letter case is intrinsically equivalent; components need native proof.
function nativePathSpelling(value: string): string {
	return process.platform === 'win32' ? value.replace(/^[A-Z](?=:)/u, character => character.toLowerCase()) : value;
}

function spellingIsInside(root: string, target: string, allowRoot: boolean): boolean {
	const parent = nativePathSpelling(root);
	const candidate = nativePathSpelling(target);
	return parent === candidate
		? allowRoot
		: candidate.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

async function canonicalMissingPath(target: string): Promise<string> {
	let cursor = target;
	const missing: string[] = [];
	for (;;) {
		try {
			return path.join(await realpath(cursor), ...missing.reverse());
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

interface SafePathOptions {
	allowRoot?: boolean;
	allowMissing?: boolean;
}

export async function assertSafePath(root: string, target: string, options: SafePathOptions = {}): Promise<void> {
	await inspectSafePath(root, target, options);
}

async function inspectSafePath(
	root: string,
	target: string,
	options: SafePathOptions,
	crossesExcludedRoot?: (candidate: string) => boolean,
): Promise<'reserved' | 'nested-project' | undefined> {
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
	const rootDepth = crossesExcludedRoot
		? path.relative(filesystemRoot, resolvedRoot).split(path.sep).filter(Boolean).length
		: Infinity;
	let skipped: 'reserved' | 'nested-project' | undefined;
	let cursor = filesystemRoot;
	let existingPath = filesystemRoot;
	for (const [index, part] of components.entries()) {
		cursor = path.join(cursor, part);
		const isPayload = index >= rootDepth;
		if (isPayload) {
			if (isReservedPayloadPath(part)) skipped = 'reserved';
			else if (crossesExcludedRoot?.(cursor)) skipped = 'nested-project';
			if (skipped) break;
		}
		const type = await getPathType(cursor);
		if (type === 'link') {
			throw new RepoLibError(`Symbolic links and junctions are not followed: "${cursor}".`);
		}
		if (type === 'missing') {
			if (options.allowMissing ?? true) {
				break;
			}
			throw new RepoLibError(`Path does not exist: "${cursor}".`);
		}
		if ((cursor !== resolvedTarget || cursor === resolvedRoot) && type !== 'directory') {
			throw new RepoLibError(`A non-directory blocks path "${target}".`);
		}
		existingPath = cursor;
		if (isPayload && type === 'directory' && (await hasGitProjectBoundary(cursor))) {
			skipped = 'nested-project';
			break;
		}
	}
	// NTFS short names can alias tracked files, metadata, or nested roots without
	// being links. Check the existing prefix even when the final path is missing.
	if (process.platform === 'win32') {
		const canonical = await realpath(existingPath);
		if (path.relative(canonical.toLowerCase(), existingPath.toLowerCase()) !== '') {
			throw new RepoLibError(`Path alias changes its filesystem identity: "${target}". Use the full filename instead.`);
		}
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
	return skipped;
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
	const files: string[] = [];
	const skipped: SkippedPath[] = [];

	const visit = async (directory: string): Promise<void> => {
		signal?.throwIfAborted();
		let entries;
		try {
			entries = await readdir(directory, {withFileTypes: true, encoding: 'buffer'});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return;
			}
			throw error;
		}

		signal?.throwIfAborted();
		entries.sort((a, b) => a.name.compare(b.name));
		for (const [index, entry] of entries.entries()) {
			// A flat directory can contain no further I/O. Give queued Ctrl-C
			// events a turn even while processing a long run of regular files.
			if (signal && index > 0 && index % 256 === 0) await yieldToEventLoop();
			signal?.throwIfAborted();
			const name = decodePathBytes(entry.name);
			const absolute = path.join(directory, name);
			const relativePath = toPortablePath(path.relative(reportRoot, absolute));

			if (isReservedPayloadPath(relativePath)) {
				skipped.push({relativePath, reason: 'reserved'});
				continue;
			}
			if (crossesExcludedRoot(absolute)) {
				skipped.push({relativePath, reason: 'nested-project'});
				continue;
			}

			// Directory entries already classify leaves. Recheck a directory before
			// probing its Git marker or descending, since enumeration can be stale.
			const value = entry.isDirectory() ? await lstat(absolute) : entry;
			if (value.isSymbolicLink()) {
				skipped.push({relativePath, reason: 'link'});
			} else if (value.isDirectory()) {
				if (
					(await hasGitProjectBoundary(absolute)) ||
					(mirrorRoot &&
						(await crossesNestedGitWorktree(mirrorRoot, path.join(mirrorRoot, fromPortablePath(relativePath)))))
				) {
					skipped.push({relativePath, reason: 'nested-project'});
				} else {
					await visit(absolute);
				}
			} else if (value.isFile()) {
				files.push(relativePath);
			} else {
				skipped.push({relativePath, reason: 'special'});
			}
		}
	};

	await assertSafePath(resolvedRoot, resolvedRoot, {allowRoot: true});
	await visit(resolvedRoot);
	signal?.throwIfAborted();
	return {files: sortPayloadPaths(files), skipped};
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
	const addFile = async (file: string): Promise<void> => {
		const identity = payloadPathIdentity(file);
		const previous = files.get(identity);
		if (previous === undefined) files.set(identity, file);
		else
			await assertSameNativePathIdentity(
				path.join(projectRoot, fromPortablePath(previous)),
				path.join(projectRoot, fromPortablePath(file)),
			);
	};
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

	for (const absolute of orderedSelections) {
		signal?.throwIfAborted();
		const relativePath = toPortablePath(path.relative(projectRoot, absolute)) || '.';
		const reason = await inspectSafePath(
			projectRoot,
			absolute,
			{allowRoot: true, allowMissing: false},
			crossesExcludedRoot,
		);
		if (reason) {
			skipped.push({relativePath, reason});
			continue;
		}

		const type = await getPathType(absolute);
		if (
			mirrorRoot &&
			(await crossesNestedGitWorktree(mirrorRoot, path.join(mirrorRoot, fromPortablePath(relativePath))))
		) {
			skipped.push({relativePath, reason: 'nested-project'});
			continue;
		}
		if (type === 'link') {
			skipped.push({relativePath, reason: 'link'});
		} else if (type === 'file') {
			await addFile(relativePath);
		} else if (type === 'directory') {
			if (await alreadyWalked(absolute)) continue;
			const nested = await walkWithinBoundaries(absolute, crossesExcludedRoot, signal, projectRoot, mirrorRoot);
			walkedRoots.set(payloadPathIdentity(absolute), absolute);
			for (const file of nested.files) await addFile(file);
			for (const item of nested.skipped) skipped.push(item);
		} else {
			skipped.push({relativePath, reason: 'special'});
		}
	}

	signal?.throwIfAborted();
	return {files: sortPayloadPaths([...files.values()]), skipped};
}

export async function copyFileAtomic(
	source: string,
	destination: string,
	destinationRoot: string,
	expectedState?: CopyFileState,
	sourceRoot: string = path.dirname(source),
): Promise<void> {
	const checkBoundaries = async (): Promise<void> => {
		await assertSafePath(destinationRoot, destination);
		if (await crossesNestedGitWorktree(destinationRoot, destination)) {
			throw new RepoLibError(`Cannot copy into a nested Git project: "${destination}".`);
		}
		await assertSafePath(sourceRoot, source, {allowMissing: false});
		if (await crossesNestedGitWorktree(sourceRoot, source)) {
			throw new RepoLibError(`Cannot copy from a nested Git project: "${source}".`);
		}
	};
	await checkBoundaries();
	const sourceValue = await lstat(source);
	if (!sourceValue.isFile() || sourceValue.isSymbolicLink()) {
		throw new RepoLibError(`Only regular files can be copied: "${source}".`);
	}
	const destinationType = await getPathType(destination);
	if (destinationType === 'directory' || destinationType === 'link' || destinationType === 'special') {
		throw new RepoLibError(`Cannot replace non-file destination "${destination}".`);
	}
	const expected = expectedState ?? (await captureCopyState(source, destination));
	await assertCopyState(source, destination, expected);

	await mkdir(path.dirname(destination), {recursive: true, mode: 0o700});
	await assertSafePath(destinationRoot, path.dirname(destination), {
		allowRoot: true,
		allowMissing: false,
	});
	await replaceFileAtomic(destination, async temporary => {
		await copyFile(source, temporary, constants.COPYFILE_EXCL);
		if (process.platform !== 'win32') {
			// New private copies are owner-only. Replacement cannot widen the previous file's access.
			const allowed = expected.destination ? Number(expected.destination.mode) & 0o777 : 0o700;
			await chmod(temporary, Number(expected.source.mode) & allowed);
		}
		// Staging can take time. Never publish a copy if either side changed meanwhile.
		await checkBoundaries();
		await assertCopyState(source, destination, expected);
	});
}

export async function filesEqual(
	first: string,
	second: string,
	signal?: AbortSignal,
	expected?: CopyFileState,
): Promise<boolean> {
	signal?.throwIfAborted();
	let firstHandle: FileHandle | undefined;
	let secondHandle: FileHandle | undefined;
	try {
		firstHandle = await open(first, expected ? readFlags : 'r');
		signal?.throwIfAborted();
		secondHandle = await open(second, expected ? readFlags : 'r');
		const [firstStat, secondStat] = await drainAll([
			firstHandle.stat({bigint: true}),
			secondHandle.stat({bigint: true}),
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
		await drainAll([firstHandle?.close() ?? Promise.resolve(), secondHandle?.close() ?? Promise.resolve()]);
	}
}

async function readBlock(
	handle: FileHandle,
	buffer: Buffer,
	signal?: AbortSignal,
	length = buffer.length,
): Promise<number> {
	let offset = 0;
	while (offset < length) {
		signal?.throwIfAborted();
		const {bytesRead} = await handle.read(buffer, offset, length - offset, null);
		signal?.throwIfAborted();
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	return offset;
}

export async function fileSize(target: string): Promise<number> {
	return (await stat(target)).size;
}

async function removeEmptyParents(directory: string, stopAt: string): Promise<void> {
	let cursor = path.resolve(directory);
	const stop = path.resolve(stopAt);
	while (cursor !== stop && isPathInside(stop, cursor, {allowEqual: false})) {
		try {
			await rmdir(cursor);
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
	const crossesExcludedRoot = createNestedProjectMatcher(excludedLibraryRoots);
	// The index commonly contains thousands of source paths while the library
	// contains only a few private files. Snapshot directory membership lazily so
	// an absent subtree is skipped even when its ancestors contain other payload.
	// This snapshot is local to this call; all possible removals retain live checks.
	await assertSafePath(libraryProjectRoot, libraryProjectRoot, {allowRoot: true});
	let topLevelEntries: Set<string>;
	try {
		topLevelEntries = new Set(
			(await readdir(libraryProjectRoot, {encoding: 'buffer'})).map(entry =>
				payloadPathIdentity(decodePathBytes(entry)),
			),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		topLevelEntries = new Set();
	}
	signal?.throwIfAborted();
	const directoryEntries = new Map<string, Set<string>>();
	const validatedAbsentPaths = new Set<string>();
	const mayContainPayload = async (relativePath: string): Promise<boolean> => {
		const parts = relativePath.split('/');
		let directory = path.resolve(libraryProjectRoot);
		let entries = topLevelEntries;
		for (let index = 0; index < parts.length; index++) {
			signal?.throwIfAborted();
			const name = parts[index]!;
			const child = path.join(directory, name);
			// These are optimization caches, not case-insensitive membership sets.
			// Distinct native directories can share a JavaScript Unicode lowercase
			// key; reusing their entries could leave indexed payload unpruned.
			const identity = child;
			if (!entries.has(payloadPathIdentity(name))) {
				if (!validatedAbsentPaths.has(identity)) {
					// An absent spelling may still alias an existing Windows filename.
					await assertSafePath(libraryProjectRoot, child);
					validatedAbsentPaths.add(identity);
				}
				return false;
			}
			if (index === parts.length - 1) return true;
			let cached = directoryEntries.get(identity);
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
				try {
					cached = new Set(
						(await readdir(child, {encoding: 'buffer'})).map(entry => payloadPathIdentity(decodePathBytes(entry))),
					);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
					cached = new Set();
				}
				signal?.throwIfAborted();
				directoryEntries.set(identity, cached);
			}
			directory = child;
			entries = cached;
		}
		return true;
	};
	for (const relativePath of sortPayloadPaths([...trackedPaths])) {
		signal?.throwIfAborted();
		if (isReservedPayloadPath(relativePath)) {
			continue;
		}
		const target = path.resolve(libraryProjectRoot, fromPortablePath(relativePath));
		if (crossesExcludedRoot(target)) {
			skipped.push({relativePath, reason: 'nested-project'});
			continue;
		}
		if (
			isWellFormedUnicode(relativePath) &&
			!hasWindowsStreamPath(target) &&
			isPathInside(libraryProjectRoot, target, {allowEqual: false}) &&
			toPortablePath(path.relative(libraryProjectRoot, target)) === relativePath &&
			!(await mayContainPayload(relativePath))
		) {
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
			await rm(target, {force: true});
			removed.push(relative);
			await removeEmptyParents(path.dirname(target), libraryProjectRoot);
		},
	);
	return {removed, skipped};
}
