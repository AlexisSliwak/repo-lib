import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {listWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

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
					inspection.controller?.abort(new CancelledError('Stopped during final listing check.'));
			}
		},
	};
});
afterEach(() => {
	inspection.target = '';
	inspection.controller = undefined;
});

it.each([false, true])('checks cancellation before publishing the final listing (cancel=%s)', async cancel => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	await mkdir(sandbox.library);
	await writeFile(path.join(sandbox.library, 'payload'), 'synthetic');
	await registerProjects(sandbox, ['.']);
	const controller = new AbortController();
	const ui = new FakeUi({signal: controller.signal});
	inspection.target = path.join(sandbox.worktree, 'payload');
	if (cancel) inspection.controller = controller;
	const operation = listWorkflow(ui, sandbox.options(sandbox.worktree));
	if (cancel) {
		await expect(operation).rejects.toBeInstanceOf(CancelledError);
		await expect(operation).rejects.toBe(controller.signal.reason);
		expect(ui.messages).toEqual([]);
	} else {
		expect(await operation).toEqual(['payload']);
		expect(ui.messages).toEqual([{kind: 'info', message: 'payload'}]);
	}
});
