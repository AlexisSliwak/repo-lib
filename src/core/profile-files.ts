import path from 'node:path';
import {finishWorktreeWrite} from './vault-context.js';
import {libraryRemove} from './vault-io.js';
import {RepoLibError, errorMessage} from './errors.js';
import {drainAll, mapConcurrent} from './concurrency.js';
import {
	copyFileAtomic,
	filesEqual,
	METADATA_CONCURRENCY,
	payloadInspector,
	sameFileState,
	traversalChecks,
	type DirectoryChecks,
	type FileState,
} from './filesystem.js';
import {fromPortablePath} from './path-policy.js';

export class ProfileRecoveryError extends RepoLibError {}

export interface ProfileFile {
	root: string;
	file: string;
	path: string;
	state: FileState | null;
}

export interface ProfileWrite {
	before: ProfileFile;
	after?: ProfileFile;
	/** The saved version matching the old worktree file, used only to undo an interrupted switch. */
	previous?: ProfileFile;
}

export async function inspectProfileFile(
	root: string,
	file: string,
	inspect = payloadInspector(),
): Promise<ProfileFile> {
	const entry = await inspect(root, file);
	if (entry === 'nested-project') throw new RepoLibError(`“${file}” belongs to a nested project.`);
	if (typeof entry === 'string' && entry !== 'missing')
		throw new RepoLibError(`Cannot use “${file}” (${entry}). Choose a regular file.`);
	return {root, file, path: path.join(root, fromPortablePath(file)), state: entry === 'missing' ? null : entry};
}

export async function verifyProfileFile(snapshot: ProfileFile, inspect = payloadInspector()) {
	const current = await inspectProfileFile(snapshot.root, snapshot.file, inspect);
	if (!sameFileState(snapshot.state, current.state))
		throw new RepoLibError(`“${snapshot.file}” changed during review. Review the profile again.`);
}

export async function verifyProfileFiles(files: readonly ProfileFile[], signal?: AbortSignal) {
	const inspect = payloadInspector();
	await mapConcurrent(files, METADATA_CONCURRENCY, file => verifyProfileFile(file, inspect), signal);
}

export async function matches(first: ProfileFile, second: ProfileFile, signal?: AbortSignal) {
	return Boolean(
		first.state &&
		second.state &&
		first.state.size === second.state.size &&
		(await filesEqual(first.path, second.path, signal, {source: first.state, destination: second.state})),
	);
}

export async function writeProfileFile(
	libraryRoot: string,
	before: ProfileFile,
	after?: ProfileFile,
	signal?: AbortSignal,
	beforeCopy?: (checks: DirectoryChecks) => Promise<void>,
) {
	signal?.throwIfAborted();
	if (after) {
		if (!after.state) {
			if (beforeCopy) await beforeCopy(traversalChecks());
			throw new RepoLibError(`The saved version of “${after.file}” is missing.`);
		}
		await copyFileAtomic(
			after.path,
			before.path,
			before.root,
			{source: after.state, destination: before.state},
			after.root,
			{libraryRoot, signal, ...(beforeCopy && {beforeCopy})},
		);
	} else {
		const checks = beforeCopy ? traversalChecks() : undefined;
		if (beforeCopy) {
			await drainAll([beforeCopy(checks!), verifyProfileFile(before, payloadInspector(checks!))]);
		} else {
			await verifyProfileFile(before);
		}
		signal?.throwIfAborted();
		if (before.state) await libraryRemove(before.path);
	}
}

/** No worktree edit is allowed unless its old bytes are independently recoverable.
 * Undo only our own writes, never a file edited by another process during recovery. */
export async function applyProfileSwitch(
	libraryRoot: string,
	changes: readonly ProfileWrite[],
	check: (file: string, recovering: boolean, checks?: DirectoryChecks) => Promise<unknown>,
	commit: () => Promise<void>,
	signal?: AbortSignal,
) {
	const published: {snapshot: ProfileFile; original: ProfileFile | undefined}[] = [];
	let publishing: string | undefined;
	try {
		for (const {before, after, previous} of changes) {
			signal?.throwIfAborted();
			await writeProfileFile(libraryRoot, before, after, signal, async checks => {
				if (before.state && !previous?.state) {
					await check(before.file, false, checks);
					throw new RepoLibError(`No recoverable copy for “${before.file}”.`);
				}
				await drainAll([
					check(before.file, false, checks),
					...(previous ? [verifyProfileFile(previous, payloadInspector(checks))] : []),
				]);
				signal?.throwIfAborted();
			});
			publishing = before.file;
			const snapshot = await inspectProfileFile(before.root, before.file);
			if (after ? !(await finishWorktreeWrite(() => matches(snapshot, after))) : snapshot.state)
				throw new RepoLibError(`“${before.file}” changed during the switch.`);
			published.push({snapshot, original: before.state ? previous : undefined});
			publishing = undefined;
		}
		await verifyProfileFiles(
			published.map(item => item.snapshot),
			signal,
		);
		signal?.throwIfAborted();
		await commit();
	} catch (error) {
		const inspect: string[] = publishing ? [publishing] : [];
		for (const {snapshot, original} of published.reverse()) {
			try {
				await check(snapshot.file, true);
				await finishWorktreeWrite(() => writeProfileFile(libraryRoot, snapshot, original));
			} catch {
				inspect.push(snapshot.file);
			}
		}
		if (inspect.length)
			throw new ProfileRecoveryError(
				`${errorMessage(error)} The profile switch could not be fully undone. Check these worktree files before syncing:\n${inspect.join('\n')}`,
				1,
				{cause: error},
			);
		throw error;
	}
}
