import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {walkRegularFiles} from '../src/core/filesystem.js';
import {createSandbox} from './helpers.js';

const inspection = vi.hoisted(() => ({target: '', controller: undefined as AbortController | undefined}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			try {
				return await actual.lstat(...args);
			} finally {
				if (String(args[0]) === inspection.target)
					inspection.controller?.abort(new CancelledError('Stopped during root inspection.'));
			}
		},
	};
});
afterEach(() => {
	inspection.target = '';
	inspection.controller = undefined;
});

it('does not report an empty successful walk when a missing-root inspection is cancelled', async () => {
	await using sandbox = await createSandbox();
	inspection.target = path.join(sandbox.worktree, 'missing');
	inspection.controller = new AbortController();
	const operation = walkRegularFiles(inspection.target, {}, inspection.controller.signal);
	await expect(operation).rejects.toBeInstanceOf(CancelledError);
	await expect(operation).rejects.toBe(inspection.controller.signal.reason);
});

it('still returns an empty walk for an absent root without cancellation', async () => {
	const sandbox = await createSandbox();
	try {
		expect(await walkRegularFiles(path.join(sandbox.worktree, 'missing'))).toEqual({files: [], skipped: []});
	} finally {
		await sandbox.cleanup();
	}
});
