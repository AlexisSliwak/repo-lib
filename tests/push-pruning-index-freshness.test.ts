import {mkdir, readFile, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pushWorkflow, type WorkflowUi} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const failures = vi.hoisted(() => ({
	reader: '',
	locked: false,
	indexReads: 0,
	afterBoundaries: undefined as (() => Promise<void>) | undefined,
	afterMatcher: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../src/core/git.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/git.js')>();
	return {
		...actual,
		getTrackedFileSet: async (...args: Parameters<typeof actual.getTrackedFileSet>) => {
			if (failures.locked) failures.indexReads++;
			return actual.getTrackedFileSet(...args);
		},
		checkoutTrackedPathMatcher: async (...args: Parameters<typeof actual.checkoutTrackedPathMatcher>) => {
			const match = await actual.checkoutTrackedPathMatcher(...args);
			if (failures.locked) await failures.afterMatcher?.();
			return match;
		},
		getGitlinkPaths: async (...args: Parameters<typeof actual.getGitlinkPaths>) => {
			if (failures.reader === 'index') throw new Error('fresh index unavailable');
			if (failures.locked) failures.indexReads++;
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
			const paths = await actual.getProjectBoundaries(...args);
			if (failures.locked) await failures.afterBoundaries?.();
			return paths;
		},
	};
});
afterEach(() => {
	failures.reader = '';
	failures.locked = false;
	failures.indexReads = 0;
	failures.afterBoundaries = undefined;
	failures.afterMatcher = undefined;
});

function review() {
	const ui: WorkflowUi = new FakeUi({confirm: [true, true]});
	ui.reviewSync = async () => {
		failures.locked = true;
		return true;
	};
	return ui;
}

it.each(syncCommands)('uses one live Git index after %s approval when ownership remains stable', async command => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	await writeFile(path.join(project, '.env'), 'edited');
	await writeFile(path.join(library, '.env'), 'saved');
	const result = await runSync(command, review(), box.options(project), ['.env']);
	expect(result.copied).toEqual(['.env']);
	expect(await readText(command === 'pull' ? project : library, '.env')).toBe(command === 'pull' ? 'saved' : 'edited');
	expect(failures.locked).toBe(true);
	expect(failures.indexReads).toBe(1);
});

it.each(['ordinary', 'linked'] as const)('detects staging after the locked boundary read (%s checkout)', async kind => {
	await using box = await createSandbox();
	const {project: main} = await createProjectPair(box, 'main');
	const project = path.join(box.worktree, 'project');
	if (kind === 'linked') await git(main, 'worktree', 'add', '-b', 'topic', project);
	else await initRepository(project);
	const library = path.join(box.library, 'project');
	await mkdir(library);
	await registerProjects(box, ['project']);
	await writeFile(path.join(project, '.env'), 'edited');
	await writeFile(path.join(library, '.env'), 'saved');
	failures.afterBoundaries = async () => {
		failures.afterBoundaries = undefined;
		await git(project, 'add', '.env');
	};
	await expect(pushWorkflow(review(), box.options(project))).rejects.toThrow(/became tracked/);
	expect(await readText(library, '.env')).toBe('saved');
	expect(failures.indexReads).toBeGreaterThan(1);
});

it('stops if the registry adds a project below the checkout during the locked index read', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	const config = await registerProjects(box, ['project']);
	for (const root of [project, library]) await mkdir(path.join(root, 'child'));
	await writeFile(path.join(project, 'child/.env'), 'edited');
	await writeFile(path.join(library, 'child/.env'), 'saved');
	failures.afterBoundaries = async () => {
		failures.afterBoundaries = undefined;
		await writeFile(box.configPath, JSON.stringify({...config, projects: ['project', 'project/child']}));
	};
	await expect(pushWorkflow(review(), box.options(project))).rejects.toThrow(/workspace changed|nested project/iu);
	expect(await readText(library, 'child/.env')).toBe('saved');
});

it.each(['unchanged', 'unstaged', 'missing'] as const)(
	'rechecks the index for cleanup and reads again after pruning (%s)',
	async kind => {
		await using box = await createSandbox();
		const {project, library} = await createProjectPair(box);
		await registerProjects(box, ['project']);
		await writeFile(path.join(project, '.env'), 'edited');
		await writeFile(path.join(library, '.env'), 'saved');
		await writeFile(path.join(library, 'tracked.txt'), 'private copy');
		failures.afterMatcher = async () => {
			failures.afterMatcher = undefined;
			if (kind === 'unstaged') await git(project, 'rm', '--cached', 'tracked.txt');
			if (kind === 'missing') await unlink(path.join(project, '.git', 'index'));
		};
		const run = pushWorkflow(review(), box.options(project));
		if (kind === 'unchanged') {
			expect((await run).removed).toEqual(['tracked.txt']);
			await expect(readFile(path.join(library, 'tracked.txt'))).rejects.toMatchObject({code: 'ENOENT'});
			expect(await readText(library, '.env')).toBe('edited');
			expect(failures.indexReads).toBe(2);
		} else {
			await expect(run).rejects.toThrow(/changed|review/iu);
			expect(failures.indexReads).toBeGreaterThan(1);
			expect(await readText(library, 'tracked.txt')).toBe('private copy');
			expect(await readText(library, '.env')).toBe('saved');
		}
	},
);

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
			ui.reviewSync = async plan => {
				expect(plan.removeFromLibrary).toEqual(['private.env']);
				await git(sandbox.worktree, 'rm', '--cached', '--', 'private.env');
				if (failure === 'cancel') controller.abort(new Error('cancelled before pruning'));
				else failures.reader = failure;
				return true;
			};
			await expect(pushWorkflow(ui, sandbox.options(sandbox.worktree))).rejects.toThrow(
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
	['file review', 'remote selection'].flatMap(prompt =>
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
	ui.reviewSync = async plan => {
		if (prompt === 'file review') {
			expect(change === 'removed' ? plan.removeFromLibrary : plan.replace).toEqual([payload]);
			await mutateIndex();
		} else expect(plan.removeFromLibrary).toEqual([payload]);
		return true;
	};
	ui.select = async () => {
		await mutateIndex();
		return '0';
	};
	const operation = pushWorkflow(ui, sandbox.options(sandbox.worktree));
	if (prompt === 'file review') {
		await expect(operation).rejects.toThrow(/changed|became tracked|nested project/iu);
		expect(await readText(sandbox.library, payload)).toBe('only remaining private copy');
		expect(ui.messagesOf('success')).toEqual([]);
		return;
	}
	const result = await operation;
	if (change === 'added')
		await expect(readFile(path.join(sandbox.library, payload))).rejects.toMatchObject({code: 'ENOENT'});
	else expect(await readText(sandbox.library, payload)).toBe('only remaining private copy');
	expect(result.removed).toEqual(change === 'added' ? [payload] : []);
	expect(result.copied).toEqual([]);
	if (change === 'gitlink') expect(result.skipped.some(item => item.includes('nested-project'))).toBe(true);
});
