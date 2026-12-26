import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, publishToBareRemote, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, runSync} from './workflow-fixture.js';

const observed = vi.hoisted(() => ({events: [] as string[], fail: false, indexReads: 0}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			if (args[1]?.includes('ls-files') && (args[1].includes('--stage') || args[1].includes('--cached')))
				observed.indexReads++;
			return actual.spawn(...args);
		},
	};
});
vi.mock('../src/core/git.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/git.js')>();
	return {
		...actual,
		getGitlinkPaths: async (...args: Parameters<typeof actual.getGitlinkPaths>) => {
			observed.events.push('boundaries');
			if (observed.fail) throw new Error('boundary read failed');
			return actual.getGitlinkPaths(...args);
		},
	};
});
afterEach(() => {
	observed.events = [];
	observed.fail = false;
	observed.indexReads = 0;
});

it.each(['add', 'push', 'local pull', 'remote pull'] as const)(
	'%s acquires exactly one useful boundary snapshot',
	async command => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		await registerProjects(sandbox, ['.']);
		await writeFile(path.join(sandbox.worktree, 'private.env'), 'private payload');
		await writeFile(path.join(sandbox.library, 'private.env'), 'private payload');
		if (command === 'remote pull') {
			await publishToBareRemote(sandbox, sandbox.worktree);
		}
		const ui = new FakeUi();
		ui.confirm = async () => {
			observed.events.push('approval');
			return true;
		};
		ui.busy = async (_message, operation) => {
			observed.events.push('git start');
			const result = await operation();
			observed.events.push('git finished');
			return result;
		};
		const options = sandbox.options(sandbox.worktree);
		observed.indexReads = 0;
		const result = await runSync(command === 'add' || command === 'push' ? command : 'pull', ui, options, [
			'private.env',
		]);
		expect(result).toEqual({
			copied: [],
			removed: [],
			skipped: command === 'remote pull' ? ['remote-repo.txt (reserved)'] : [],
		});
		expect(observed.events).toEqual(
			command === 'push'
				? ['approval', 'boundaries']
				: command === 'remote pull'
					? ['git start', 'git finished', 'boundaries']
					: ['boundaries'],
		);
		// A Git fast-forward has its own preflight. Local planning needs only
		// one read for both tracked membership and uninitialized submodules.
		if (command !== 'remote pull') expect(observed.indexReads).toBe(1);
	},
);

it.each(['declined', 'boundary failure', 'Git failure'])(
	'preserves payload and avoids discarded scans on %s',
	async failure => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		await registerProjects(sandbox, ['.']);
		await writeFile(path.join(sandbox.library, 'tracked.txt'), 'sole library copy');
		const ui = new FakeUi();
		ui.confirm = async () => {
			observed.events.push('approval');
			observed.fail = failure === 'boundary failure';
			return failure !== 'declined';
		};
		const options = sandbox.options(sandbox.worktree);
		if (failure === 'Git failure') {
			await git(sandbox.worktree, 'remote', 'add', 'origin', path.join(sandbox.root, 'absent.git'));
			await expect(pullWorkflow(ui, options)).rejects.toThrow();
			expect(observed.events).toEqual([]);
		} else {
			await expect(pushWorkflow(ui, false, options)).rejects.toThrow(
				failure === 'boundary failure' ? 'boundary read failed' : 'Cancelled',
			);
			expect(observed.events).toEqual(failure === 'boundary failure' ? ['approval', 'boundaries'] : ['approval']);
		}
		expect(await readText(sandbox.library, 'tracked.txt')).toBe('sole library copy');
	},
);
