import {randomUUID} from 'node:crypto';
import {link, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {errorMessage, exitCodeForError, RepoLibError} from './errors.js';

/** Keep the primary failure and status while exposing an incomplete cleanup. */
export class AtomicCleanupError extends RepoLibError {
	constructor(
		readonly temporaryPath: string,
		primaryError: unknown,
		readonly cleanupError: unknown,
	) {
		super(
			`${errorMessage(primaryError)} Temporary file cleanup also failed at "${temporaryPath}": ${errorMessage(cleanupError)}. Staged data may remain there.`,
			exitCodeForError(primaryError),
			{cause: primaryError},
		);
		this.name = 'AtomicCleanupError';
	}
}

/** Stage beside the destination. Failed replacement must never unlink the old file. */
export async function replaceFileAtomic(
	destination: string,
	stage: (temporary: string) => Promise<void>,
	mode: 'replace' | 'create' = 'replace',
): Promise<void> {
	const temporary = path.join(path.dirname(destination), `.repo-lib-${process.pid}-${randomUUID()}.tmp`);
	try {
		await stage(temporary);
		if (mode === 'replace') return await rename(temporary, destination);
		// Publish a complete sibling only if the name is still free. Both names
		// live in this worktree and the temporary name is removed immediately.
		try {
			await link(temporary, destination);
		} catch (error) {
			if (error instanceof Error && 'code' in error) {
				if (error.code === 'EEXIST')
					throw new RepoLibError(`A file appeared at "${destination}". Kept it unchanged. Review the sync again.`);
				if (error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP' || error.code === 'EPERM')
					throw new RepoLibError('Could not create the file safely. Check worktree permissions and hard link support.');
			}
			throw error;
		}
	} catch (error) {
		try {
			await rm(temporary, {force: true});
		} catch (cleanupError) {
			throw new AtomicCleanupError(temporary, error, cleanupError);
		}
		throw error;
	}
	try {
		await rm(temporary, {force: true});
	} catch (cleanupError) {
		throw new AtomicCleanupError(temporary, new RepoLibError(`Already restored "${destination}".`), cleanupError);
	}
}
