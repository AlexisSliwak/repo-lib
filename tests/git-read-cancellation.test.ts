import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {
	getCurrentBranch,
	getGitlinkPaths,
	getTrackedFileSet,
	getTrackedFiles,
	getUntrackedNonIgnoredFiles,
	getUpstream,
	hasCleanTrackedWorktree,
	inspectPullPreflight,
	isGitWorkTree,
	pullFastForward,
} from '../src/core/git.js';
import {addWorkflow, discoverWorkflow, pullWorkflow} from '../src/core/workflows.js';
import {readText, publishToBareRemote, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, savedFiles} from './workflow-fixture.js';

const observed = vi.hoisted(() => ({
	controller: undefined as AbortController | undefined,
	stopCommand: '',
	active: 0,
	total: 0,
	afterCancellation: [] as string[],
}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			if (observed.controller?.signal.aborted) observed.afterCancellation.push(String(args[1]?.[0]));
			const child = actual.spawn(...args);
			observed.total++;
			observed.active++;
			child.once('close', () => {
				observed.active--;
				if (args[1]?.[0] === observed.stopCommand) observed.controller?.abort(new CancelledError());
			});
			return child;
		},
	};
});
afterEach(() => {
	observed.controller = undefined;
	observed.stopCommand = '';
	observed.afterCancellation = [];
});

it.each([
	['worktree', isGitWorkTree],
	['tracked files', getTrackedFiles],
	['tracked set', getTrackedFileSet],
	['untracked files', getUntrackedNonIgnoredFiles],
	['cleanliness', hasCleanTrackedWorktree],
	['branch', getCurrentBranch],
	['upstream', getUpstream],
	['gitlinks', getGitlinkPaths],
] as const)('%s reads do not start Git after cancellation', async (_name, read) => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const controller = new AbortController();
	controller.abort(new CancelledError());
	const before = observed.total;
	await expect(read(sandbox.worktree, controller.signal)).rejects.toBeInstanceOf(CancelledError);
	expect(observed.total).toBe(before);
});

it.each(['already cancelled', 'status', 'config', 'remote', 'ls-remote'])(
	'pull preflight drains children and stops scheduling when %s',
	async phase => {
		const sandbox = await createSandbox();
		try {
			await initRepository(sandbox.worktree);
			const remote = await publishToBareRemote(sandbox, sandbox.worktree);
			if (phase === 'remote') {
				// Trigger git remote URL expansion so cancellation in that fallback path stays covered.
				await git(
					sandbox.worktree,
					'config',
					'url.https://example.invalid/unused.insteadOf',
					'https://example.invalid/other',
				);
			}
			const head = await git(sandbox.worktree, 'rev-parse', 'HEAD');
			observed.controller = new AbortController();
			observed.stopCommand = phase;
			if (phase === 'already cancelled') observed.controller.abort(new CancelledError());
			await expect(
				pullFastForward(sandbox.worktree, remote, async () => {}, observed.controller.signal),
			).rejects.toThrow();
			expect(observed.active).toBe(0);
			expect(observed.afterCancellation).toEqual([]);
			expect(await git(sandbox.worktree, 'rev-parse', 'HEAD')).toBe(head);
			await expect(readFile(path.join(sandbox.worktree, '.git', 'FETCH_HEAD'))).rejects.toMatchObject({code: 'ENOENT'});
		} finally {
			observed.controller = undefined;
			await sandbox.cleanup();
		}
	},
);

it('direct preflight also rejects cancellation before starting any subprocess', async () => {
	const controller = new AbortController();
	controller.abort(new CancelledError());
	const before = observed.total;
	await expect(inspectPullPreflight('unused', 'unused', controller.signal)).rejects.toBeInstanceOf(CancelledError);
	expect(observed.total).toBe(before);
});

it.each(['add', 'push', 'pull', 'list'])('%s propagates cancellation through project Git reads', async command => {
	const sandbox = await createSandbox();
	try {
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		await writeFile(path.join(sandbox.worktree, 'payload'), 'worktree');
		await writeFile(path.join(sandbox.library, 'payload'), 'library');
		await registerProjects(sandbox, ['.']);
		observed.controller = new AbortController();
		observed.stopCommand = command === 'list' ? 'ls-files' : 'remote';
		const ui = new FakeUi({confirm: [true, true], signal: observed.controller.signal});
		const options = sandbox.options(sandbox.worktree);
		await expect(
			command === 'add'
				? addWorkflow(ui, ['payload'], options)
				: command === 'push'
					? discoverWorkflow(ui, options)
					: command === 'pull'
						? pullWorkflow(ui, options)
						: savedFiles(ui, options),
		).rejects.toThrow();
		expect(observed.active).toBe(0);
		expect(observed.afterCancellation).toEqual([]);
		expect(await readText(sandbox.worktree, 'payload')).toBe('worktree');
		expect(await readText(sandbox.library, 'payload')).toBe('library');
		expect(ui.messagesOf('success')).toEqual([]);
	} finally {
		observed.controller = undefined;
		await sandbox.cleanup();
	}
});
