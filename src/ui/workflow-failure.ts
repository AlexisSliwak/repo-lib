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

function systemFailure(error: unknown) {
	if (!(error instanceof Error) || !('code' in error)) return;
	if (error.code === 'ENOSPC')
		return {
			reason: 'disk full' as const,
			message: 'Storage is full. Free some space and review any completed changes before retrying.',
		};
	if (error.code === 'EACCES' || error.code === 'EPERM')
		return {
			reason: 'permissions' as const,
			message: 'Access was denied. Check folder permissions and close apps using the files before retrying.',
		};
	if (error.code === 'ENOENT' && error.message.includes('spawn git'))
		return {
			reason: 'missing Git' as const,
			message: 'Git is unavailable. Install Git, make sure it is on PATH and reopen Repo Lib.',
		};
	return undefined;
}

/** Preserve diagnostics for staged private data even when cancellation owns the status. */
export function workflowFailure(error: unknown, signal: AbortSignal) {
	if (hasCleanupFailure(error))
		return {
			code: signal.aborted ? 130 : exitCodeForError(error),
			message: errorMessage(error),
			reason: 'partial output' as const,
		};
	if (signal.aborted) return {code: 130, message: errorMessage(signal.reason)};
	const advice = systemFailure(error);
	return {code: exitCodeForError(error), ...(advice ?? {message: errorMessage(error)})};
}
