import {ProfileRecoveryError} from '../src/core/profile-files.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {CancelledError, errorMessage, RecoveryRequiredError, RepoLibError} from '../src/core/errors.js';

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
	// Only translate a direct system error. Wrappers may contain specific recovery instructions.
	if (!(error instanceof Error) || error instanceof RepoLibError || !('code' in error)) return;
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
	if (error.code === 'EDQUOT')
		return {message: 'Your storage quota is full. Free space within that quota or request more before retrying.'};
	if (error.code === 'EROFS')
		return {
			message: 'The file system is read-only. Check that the drive or network folder is writable before retrying.',
		};
	if (error.code === 'EBUSY' || error.code === 'ETXTBSY')
		return {
			message: 'A file, folder or drive is in use. Wait for other operations to finish or close the app using it.',
		};
	if (error.code === 'EMFILE' || error.code === 'ENFILE')
		return {
			message:
				'Too many files are open. Let other file operations finish. If this continues, check the open-file limit.',
		};
	if (error.code === 'ENODEV' || error.code === 'ENXIO' || error.code === 'ESTALE')
		return {
			message:
				'Check that the drive or network folder is connected, then review any completed changes before retrying.',
		};
	if (
		error.code === 'ENOENT' &&
		('syscall' in error ? error.syscall === 'spawn git' : /^spawn git(?:\s|$)/u.test(error.message))
	)
		return {
			reason: 'missing Git' as const,
			message:
				'Git could not start. Check the working folder. Install Git if needed, make sure it is on PATH and reopen Repo Lib.',
		};
	return undefined;
}

/** Preserve diagnostics for staged private data even when cancellation owns the status. */
export function workflowFailure(error: unknown, signal: AbortSignal) {
	const cancelled =
		signal.aborted ||
		error instanceof CancelledError ||
		(error instanceof AtomicCleanupError && error.cause instanceof CancelledError);
	const status = cancelled ? ('cancelled' as const) : ('failed' as const);
	if (hasCleanupFailure(error)) return {status, message: errorMessage(error), reason: 'partial output' as const};
	if (signal.aborted) return {status, message: errorMessage(signal.reason)};
	return {status, ...(systemFailure(error) ?? {message: errorMessage(error)})};
}
