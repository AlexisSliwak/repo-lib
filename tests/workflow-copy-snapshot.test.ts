import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {readText, linkDirectory, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const observed = vi.hoisted(() => ({
	beforeSnapshot: undefined as (() => Promise<void>) | undefined,
	comparisons: 0,
	stateChecks: 0,
}));
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		captureCopyState: async (...args: Parameters<typeof actual.captureCopyState>) => {
			await observed.beforeSnapshot?.();
			return actual.captureCopyState(...args);
		},
		filesEqual: async (...args: Parameters<typeof actual.filesEqual>) => {
			observed.comparisons++;
			return actual.filesEqual(...args);
		},
		assertCopyState: async (...args: Parameters<typeof actual.assertCopyState>) => {
			observed.stateChecks++;
			return actual.assertCopyState(...args);
		},
	};
});
afterEach(() => {
	observed.beforeSnapshot = undefined;
	observed.comparisons = 0;
	observed.stateChecks = 0;
});

it.each(['add', 'discover', 'pull'] as const)(
	'%s protects a destination created immediately before the copy snapshot',
	async command => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		if (command !== 'pull') await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await registerProjects(sandbox, ['.']);
		const source = path.join(command === 'pull' ? sandbox.library : sandbox.worktree, 'payload');
		const destination = path.join(command === 'pull' ? sandbox.worktree : sandbox.library, 'payload');
		await writeFile(source, 'incoming');
		observed.beforeSnapshot = () => writeFile(destination, 'preserve newer contents', {flag: 'wx'});
		const ui = new FakeUi();
		const options = sandbox.options(sandbox.worktree);
		const operation = runSync(command, ui, options, ['payload']);
		if (command === 'discover') {
			await expect(operation).rejects.toThrow(/already in the library/);
			expect(ui.reviews).toEqual([]);
		} else {
			await expect(operation).rejects.toThrow(/cancelled/i);
			expect(ui.reviews).toMatchObject([{replace: ['payload'], create: []}]);
		}
		expect(await readFile(destination, 'utf8')).toBe('preserve newer contents');
		expect(observed.comparisons).toBe(0); // Different snapshot sizes establish inequality.
	},
);

it.each(syncCommands)('%s rejects a redirected ancestor before rechecking file state after approval', async command => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const original = path.join(sandbox.worktree, 'nested');
	const stored = path.join(sandbox.library, 'nested');
	const external = path.join(sandbox.root, 'external');
	for (const directory of [original, stored, external]) await mkdir(directory, {recursive: true});
	await writeFile(path.join(original, 'payload'), 'worktree');
	await writeFile(path.join(stored, 'payload'), 'library');
	await writeFile(path.join(external, 'payload'), 'external');
	await registerProjects(sandbox, ['.']);
	const ui = new FakeUi();
	ui.reviewSync = async plan => {
		expect(plan.replace).toEqual(['nested/payload']);
		await rename(original, path.join(sandbox.root, 'original'));
		await linkDirectory(external, original);
		return true;
	};
	const options = sandbox.options(sandbox.worktree);
	const operation = runSync(command, ui, options, ['nested/payload']);
	await expect(operation).rejects.toThrow(/links and junctions/u);
	expect(observed.stateChecks).toBe(0);
	expect(await readText(external, 'payload')).toBe('external');
	expect(await readText(stored, 'payload')).toBe('library');
});
