import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const state = vi.hoisted(() => ({
	afterSelection: undefined as (() => Promise<void>) | undefined,
	afterWalk: undefined as (() => Promise<void>) | undefined,
	comparisons: 0,
}));
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		collectSelectedFiles: async (...args: Parameters<typeof actual.collectSelectedFiles>) => {
			const result = await actual.collectSelectedFiles(...args);
			await state.afterSelection?.();
			return result;
		},
		walkRegularFiles: async (...args: Parameters<typeof actual.walkRegularFiles>) => {
			const result = await actual.walkRegularFiles(...args);
			await state.afterWalk?.();
			return result;
		},
		filesEqual: async (...args: Parameters<typeof actual.filesEqual>) => {
			state.comparisons++;
			return actual.filesEqual(...args);
		},
	};
});
afterEach(() => {
	state.afterSelection = undefined;
	state.afterWalk = undefined;
	state.comparisons = 0;
});

it.each(
	syncCommands.flatMap(command =>
		['worktree', 'library'].flatMap(side => ['directory', 'file'].map(marker => ({command, side, marker}))),
	),
)(
	'$command does not compare identical payload when a $side Git $marker appears after discovery',
	async ({command, side, marker}) => {
		const sandbox = await createSandbox();
		try {
			await initRepository(sandbox.worktree);
			if (command !== 'pull') await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/repo');
			for (const root of [sandbox.library, sandbox.worktree]) {
				await mkdir(path.join(root, 'nested'), {recursive: true});
				await writeFile(path.join(root, 'nested', 'payload'), 'unchanged payload');
			}
			await registerProjects(sandbox, ['.']);
			const mutate = async (): Promise<void> => {
				state.afterSelection = undefined;
				state.afterWalk = undefined;
				const nested = path.join(side === 'worktree' ? sandbox.worktree : sandbox.library, 'nested');
				await git(
					nested,
					'init',
					'-b',
					'main',
					...(marker === 'file' ? ['--separate-git-dir', path.join(sandbox.root, 'nested-git')] : []),
				);
			};
			if (command === 'add') state.afterSelection = mutate;
			else state.afterWalk = mutate;
			const ui = new FakeUi();
			const options = sandbox.options(sandbox.worktree);
			const operation = runSync(command, ui, options, ['nested/payload']);
			if ((command === 'add' && side === 'worktree') || (command === 'push' && side === 'library')) {
				await expect(operation).rejects.toThrow(/nested Git/u);
			} else {
				expect(await operation).toMatchObject({
					copied: [],
					skipped: expect.arrayContaining(['nested/payload (nested-project)']),
				});
			}
			expect(state.comparisons).toBe(0);
			for (const root of [sandbox.library, sandbox.worktree])
				expect(await readText(root, 'nested', 'payload')).toBe('unchanged payload');
		} finally {
			state.afterSelection = undefined;
			state.afterWalk = undefined;
			await sandbox.cleanup();
		}
	},
);
