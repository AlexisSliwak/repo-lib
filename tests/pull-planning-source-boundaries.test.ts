import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pullWorkflow} from '../src/core/workflows.js';
import {readText, linkDirectory, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const state = vi.hoisted(() => ({
	afterWalk: undefined as ((root: string) => Promise<void>) | undefined,
	comparisons: [] as string[],
}));
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		walkRegularFiles: async (...args: Parameters<typeof actual.walkRegularFiles>) => {
			const result = await actual.walkRegularFiles(...args);
			await state.afterWalk?.(args[0]);
			return result;
		},
		filesEqual: async (...args: Parameters<typeof actual.filesEqual>) => {
			state.comparisons.push(args[0]);
			return actual.filesEqual(...args);
		},
	};
});
afterEach(() => {
	state.afterWalk = undefined;
	state.comparisons = [];
});

it.each(['junction', 'nested repository'])(
	'pull does not compare a library source that became a %s after scanning',
	async kind => {
		const sandbox = await createSandbox();
		try {
			await initRepository(sandbox.worktree);
			const stored = path.join(sandbox.library, 'private');
			const local = path.join(sandbox.worktree, 'private');
			const external = path.join(sandbox.root, 'external');
			for (const directory of [stored, local, external]) {
				await mkdir(directory, {recursive: true});
				await writeFile(path.join(directory, 'payload'), 'same private bytes');
			}
			await registerProjects(sandbox, ['.']);
			state.afterWalk = async root => {
				if (root !== sandbox.library) return;
				state.afterWalk = undefined;
				if (kind === 'junction') {
					await rename(stored, path.join(sandbox.root, 'original-private'));
					await linkDirectory(external, stored);
				} else {
					await git(stored, 'init', '-b', 'main');
				}
			};
			const ui = new FakeUi();
			const operation = pullWorkflow(ui, sandbox.options(sandbox.worktree));
			if (kind === 'junction') await expect(operation).rejects.toThrow(/link/u);
			else expect(await operation).toMatchObject({copied: [], skipped: ['private/payload (nested-project)']});
			expect(state.comparisons).toEqual([]);
			expect(await readText(local, 'payload')).toBe('same private bytes');
			expect(await readText(external, 'payload')).toBe('same private bytes');
		} finally {
			state.afterWalk = undefined;
			await sandbox.cleanup();
		}
	},
);
