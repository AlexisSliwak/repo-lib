import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const measured = vi.hoisted(() => ({
	active: 0,
	maximum: 0,
	comparisons: 0,
	beforeCompare: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		filesEqual: async (...args: Parameters<typeof actual.filesEqual>) => {
			measured.active++;
			measured.maximum = Math.max(measured.maximum, measured.active);
			measured.comparisons++;
			try {
				await measured.beforeCompare?.();
				return await actual.filesEqual(...args);
			} finally {
				measured.active--;
			}
		},
	};
});

afterEach(() => {
	expect(measured.active).toBe(0);
	measured.beforeCompare = undefined;
});

it.each(syncCommands)('%s bounds comparison work while preserving identical payload', async command => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	await mkdir(sandbox.library);
	// Association without contacting the synthetic remote for add/push.
	if (command !== 'pull') await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/repo');
	await registerProjects(sandbox, ['.']);
	const payload = Buffer.alloc(256 * 1024, 42);
	const count = 12;
	for (const root of [sandbox.library, sandbox.worktree]) {
		await mkdir(path.join(root, 'payload', 'nested'), {recursive: true});
		for (let index = 0; index < count; index++)
			await writeFile(path.join(root, 'payload', 'nested', String(index).padStart(3, '0')), payload);
	}
	Object.assign(measured, {active: 0, maximum: 0, comparisons: 0});
	const ui = new FakeUi({confirm: [true]});
	const options = sandbox.options(sandbox.worktree);
	const result = await runSync(command, ui, options, ['payload']);
	expect(result.copied).toEqual([]);
	expect(measured.active).toBe(0);
	expect(measured.comparisons).toBe(count);
	expect(measured.maximum).toBeLessThanOrEqual(4);
});

it.each(syncCommands.flatMap(command => ['failure', 'cancellation'].map(reason => ({command, reason}))))(
	'$command drains started comparisons and stops scheduling after $reason',
	async ({command, reason}) => {
		const sandbox = await createSandbox();
		let release = (): void => {};
		let outcome: Promise<Error | undefined> | undefined;
		try {
			await initRepository(sandbox.worktree);
			await mkdir(sandbox.library);
			if (command !== 'pull') await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/repo');
			await registerProjects(sandbox, ['.']);
			for (const root of [sandbox.library, sandbox.worktree]) {
				await mkdir(path.join(root, 'payload'));
				for (let index = 0; index < 12; index++)
					await writeFile(path.join(root, 'payload', String(index).padStart(3, '0')), 'identical');
			}
			Object.assign(measured, {active: 0, maximum: 0, comparisons: 0});
			const controller = new AbortController();
			const ui = new FakeUi({confirm: [true], signal: controller.signal});
			const gate = new Promise<void>(resolve => {
				release = resolve;
			});
			measured.beforeCompare = async () => {
				if (measured.comparisons === 4) {
					if (reason === 'cancellation') {
						controller.abort(new Error('cancelled during comparison'));
						controller.signal.throwIfAborted();
					}
					throw new Error('comparison failed');
				}
				await gate;
			};
			const options = sandbox.options(sandbox.worktree);
			const operation = runSync(command, ui, options, ['payload']);
			let completed = false;
			outcome = operation.then(
				() => {
					completed = true;
					return undefined;
				},
				error => {
					completed = true;
					return error as Error;
				},
			);
			await expect.poll(() => measured.comparisons, {timeout: 5000}).toBe(4);
			await new Promise(resolve => setImmediate(resolve));
			expect(measured.maximum).toBe(4);
			expect(completed).toBe(false);
			expect(measured.active).toBe(3);
			release();
			expect((await outcome)?.message).toMatch(/comparison failed|cancelled during comparison/u);
			expect(measured.comparisons).toBe(4);
			expect(measured.active).toBe(0);
			expect(ui.messages.some(item => item.kind === 'success' || item.message.includes('Overwrite these'))).toBe(false);
		} finally {
			release();
			await outcome;
			measured.beforeCompare = undefined;
			await sandbox.cleanup();
		}
	},
);
