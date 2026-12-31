export class RepoLibError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'RepoLibError';
	}
}

/** A cancelled operation may leave a partial output the user must know about. */
export class RecoveryRequiredError extends RepoLibError {}

export class CancelledError extends RepoLibError {
	constructor(message = 'Cancelled.') {
		super(message);
		this.name = 'CancelledError';
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
