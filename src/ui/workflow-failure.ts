import {ProfileRecoveryError} from '../core/profile-files.js';
import {AtomicCleanupError} from '../core/atomic-file.js';
import {errorMessage, exitCodeForError, RecoveryRequiredError} from '../core/errors.js';

function hasCleanupFailure(error: unknown): boolean {
	const visited = new Set<Error>();
	while (error instanceof Error && !visited.has(error)) {
		if (
			error instanceof AtomicCleanupError ||
			error instanceof ProfileRecoveryError ||
			error instanceof RecoveryRequiredError
		)
			return true;
		visited.add(error);
		error = error.cause;
	}
	return false;
}

/** Preserve diagnostics for staged private data even when cancellation owns the status. */
export function workflowFailure(error: unknown, signal: AbortSignal) {
	if (!signal.aborted) return {code: exitCodeForError(error), message: errorMessage(error)};
	return {code: 130, message: errorMessage(hasCleanupFailure(error) ? error : signal.reason)};
}
