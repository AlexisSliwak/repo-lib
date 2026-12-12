import path from 'node:path';
import {rm} from 'node:fs/promises';
import {RepoLibError, errorMessage} from './errors.js';
import {
	assertSafePath,
	copyFileAtomic,
	crossesNestedGitWorktree,
	fileState,
	filesEqual,
	sameFileState,
	type FileState,
} from './filesystem.js';
import {fromPortablePath, isReservedPayloadPath, toPortablePath} from './path-policy.js';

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

export async function inspectProfileFile(root: string, file: string): Promise<ProfileFile> {
	const target = path.join(root, fromPortablePath(file));
	if (!file || isReservedPayloadPath(file) || toPortablePath(path.relative(root, target)) !== file)
		throw new RepoLibError('Choose a file from the current project.');
	await assertSafePath(root, target);
	if (await crossesNestedGitWorktree(root, target)) throw new RepoLibError(`“${file}” belongs to a nested project.`);
	return {root, file, path: target, state: await fileState(target, 'destination')};
}

export async function verifyProfileFile(snapshot: ProfileFile) {
	const current = await inspectProfileFile(snapshot.root, snapshot.file);
	if (!sameFileState(snapshot.state, current.state))
		throw new RepoLibError(`“${snapshot.file}” changed during review. Review the profile again.`);
}

export async function matches(first: ProfileFile, second: ProfileFile, signal?: AbortSignal) {
	return Boolean(
		first.state &&
		second.state &&
		first.state.size === second.state.size &&
		(await filesEqual(first.path, second.path, signal)),
	);
}

export async function writeProfileFile(before: ProfileFile, after?: ProfileFile) {
	if (after) {
		if (!after.state) throw new RepoLibError(`The saved version of “${after.file}” is missing.`);
		await copyFileAtomic(
			after.path,
			before.path,
			before.root,
			{source: after.state, destination: before.state},
			after.root,
		);
	} else {
		await verifyProfileFile(before);
		if (before.state) await rm(before.path);
	}
}

/** No worktree edit is allowed unless its old bytes are independently recoverable.
 * Undo only our own writes, never a file edited by another process during recovery. */
export async function applyProfileSwitch(
	changes: readonly ProfileWrite[],
	check: (file: string, recovering: boolean) => Promise<void>,
	commit: () => Promise<void>,
	signal?: AbortSignal,
) {
	const published: {snapshot: ProfileFile; original: ProfileFile | undefined}[] = [];
	let publishing: string | undefined;
	try {
		for (const {before, after, previous} of changes) {
			signal?.throwIfAborted();
			await check(before.file, false);
			if (before.state && !previous?.state) throw new RepoLibError(`No recoverable copy for “${before.file}”.`);
			if (previous) await verifyProfileFile(previous);
			signal?.throwIfAborted();
			await writeProfileFile(before, after);
			publishing = before.file;
			const snapshot = await inspectProfileFile(before.root, before.file);
			if (after ? !(await matches(snapshot, after)) : snapshot.state)
				throw new RepoLibError(`“${before.file}” changed during the switch.`);
			published.push({snapshot, original: before.state ? previous : undefined});
			publishing = undefined;
		}
		for (const {snapshot} of published) await verifyProfileFile(snapshot);
		signal?.throwIfAborted();
		await commit();
	} catch (error) {
		const inspect: string[] = publishing ? [publishing] : [];
		for (const {snapshot, original} of published.reverse()) {
			try {
				await check(snapshot.file, true);
				await writeProfileFile(snapshot, original);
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
