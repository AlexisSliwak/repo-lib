import {mkdir, readFile, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const failures = vi.hoisted(() => ({reader: ''}));
vi.mock('../src/core/git.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/git.js')>();
	return {
		...actual,
		getGitlinkPaths: async (...args: Parameters<typeof actual.getGitlinkPaths>) => {
			if (failures.reader === 'index') throw new Error('fresh index unavailable');
			return actual.getGitlinkPaths(...args);
		},
	};
});
vi.mock('../src/core/projects.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/projects.js')>();
	return {
		...actual,
		getProjectBoundaries: async (...args: Parameters<typeof actual.getProjectBoundaries>) => {
			if (failures.reader === 'boundaries') throw new Error('fresh boundaries unavailable');
			return actual.getProjectBoundaries(...args);
		},
	};
});
afterEach(() => {
	failures.reader = '';
});

it.each(['cancel', 'index', 'boundaries'])(
	'preserves the sole library copy when fresh pruning preparation fails: %s',
	async failure => {
		const sandbox = await createSandbox();
		try {
			await initRepository(sandbox.worktree);
			await mkdir(sandbox.library);
			await registerProjects(sandbox, ['.']);
			await writeFile(path.join(sandbox.worktree, 'private.env'), 'private original');
			await git(sandbox.worktree, 'add', 'private.env');
			await unlink(path.join(sandbox.worktree, 'private.env'));
			await writeFile(path.join(sandbox.library, 'private.env'), 'only remaining private copy');
			const controller = new AbortController();
			const ui = new FakeUi({signal: controller.signal});
			ui.confirm = async () => {
				await git(sandbox.worktree, 'rm', '--cached', '--', 'private.env');
				if (failure === 'cancel') controller.abort(new Error('cancelled before pruning'));
				else failures.reader = failure;
				return true;
			};
			await expect(pushWorkflow(ui, false, sandbox.options(sandbox.worktree))).rejects.toThrow(
				failure === 'cancel' ? 'cancelled before pruning' : `fresh ${failure} unavailable`,
			);
			expect(await readText(sandbox.library, 'private.env')).toBe('only remaining private copy');
		} finally {
			failures.reader = '';
			await sandbox.cleanup();
		}
	},
);

it.each(
	['local-only approval', 'remote selection'].flatMap(prompt =>
		['removed', 'added', 'gitlink'].map(change => ({prompt, change})),
	),
)('push reads index membership $change during $prompt before pruning', async ({prompt, change}) => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	await mkdir(sandbox.library);
	await registerProjects(sandbox, ['.']);
	const payload = change === 'gitlink' ? 'child/private.env' : 'private.env';
	for (const root of [sandbox.worktree, sandbox.library])
		await mkdir(path.dirname(path.join(root, payload)), {recursive: true});
	await writeFile(path.join(sandbox.worktree, payload), 'private original');
	await writeFile(path.join(sandbox.library, payload), 'only remaining private copy');
	if (change === 'removed') {
		await git(sandbox.worktree, 'add', payload);
		await unlink(path.join(sandbox.worktree, payload));
	}
	if (prompt === 'remote selection') {
		await git(sandbox.worktree, 'remote', 'add', 'first', 'https://example.invalid/first');
		await git(sandbox.worktree, 'remote', 'add', 'second', 'https://example.invalid/second');
	}
	const ui = new FakeUi();
	const mutateIndex = async (): Promise<void> => {
		if (change === 'removed') await git(sandbox.worktree, 'rm', '--cached', '--', payload);
		else if (change === 'added') await git(sandbox.worktree, 'add', payload);
		else
			await git(
				sandbox.worktree,
				'update-index',
				'--add',
				'--cacheinfo',
				'160000',
				await git(sandbox.worktree, 'rev-parse', 'HEAD'),
				'child',
			);
	};
	ui.confirm = async message => {
		if (prompt === 'local-only approval' && message.startsWith('Continue')) await mutateIndex();
		return true;
	};
	ui.select = async () => {
		await mutateIndex();
		return '0';
	};
	const result = await pushWorkflow(ui, false, sandbox.options(sandbox.worktree));
	if (change === 'added')
		await expect(readFile(path.join(sandbox.library, payload))).rejects.toMatchObject({code: 'ENOENT'});
	else expect(await readText(sandbox.library, payload)).toBe('only remaining private copy');
	expect(result.removed).toEqual(change === 'added' ? [payload] : []);
	expect(result.copied).toEqual([]);
	if (change === 'gitlink') expect(result.skipped.some(item => item.includes('nested-project'))).toBe(true);
});
