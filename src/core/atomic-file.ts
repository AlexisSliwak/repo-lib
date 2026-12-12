import {randomUUID} from 'node:crypto';
import {rename, rm} from 'node:fs/promises';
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
): Promise<void> {
	const temporary = path.join(
		path.dirname(destination),
		`.repo-lib-${process.pid}-${randomUUID()}.tmp`,
	);
	try {
		await stage(temporary);
		await rename(temporary, destination);
	} catch (error) {
		try {
			await rm(temporary, {force: true});
		} catch (cleanupError) {
			throw new AtomicCleanupError(temporary, error, cleanupError);
		}
		throw error;
	}
}
