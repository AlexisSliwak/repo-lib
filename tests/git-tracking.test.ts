import {appendFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	hasCleanTrackedWorktree,
	hasLocalCommit,
	inspectPullPreflight,
	localBranchDistance,
	readBranchTracking,
} from '../src/core/git.js';
import {createSandbox, git, initRepository, publishToBareRemote} from './helpers.js';

describe('local repository settings', () => {
	it('keeps exact branch keys, duplicates and empty upstream values in configuration order', async () => {
		await using sandbox = await createSandbox();
		const gitRoot = sandbox.worktree;
		await initRepository(gitRoot);
		const branch = 'Team/Topic+v1.(x)';
		await git(gitRoot, 'branch', '-m', branch);
		await appendFile(
			path.join(gitRoot, '.git', 'config'),
			[
				'[branch "Team/Topic+v1.(x)"]',
				'remote = first',
				'merge = refs/heads/primary',
				'[branch "Team/Topic+v1X(x)"]',
				'remote = other',
				'[branch "team/Topic+v1.(x)"]',
				'merge = refs/heads/wrong-case',
				'[branch "Team/Topic+v1.(x)"]',
				'Merge = refs/heads/secondary',
				'remote',
				'REMOTE = last',
				'',
			].join('\n'),
		);
		expect(await readBranchTracking({gitRoot})).toMatchObject({
			branch,
			remoteConfig: ['first', '', 'last'],
			mergeConfig: ['refs/heads/primary', 'refs/heads/secondary'],
		});
	});

	it('compares both sides of the last fetched upstream without updating refs', async () => {
		await using sandbox = await createSandbox();
		const source = sandbox.worktree;
		await initRepository(source);
		const remote = await publishToBareRemote(sandbox, source);
		const gitRoot = path.join(sandbox.root, 'other');
		await git(sandbox.root, 'clone', '--branch', 'main', remote, gitRoot);
		const original = await git(gitRoot, 'show-ref', '--head');

		await git(source, 'commit', '--allow-empty', '-m', 'first');
		await git(source, 'commit', '--allow-empty', '-m', 'second');
		expect(await localBranchDistance({gitRoot: source}, undefined, false)).toEqual({ahead: 2, behind: 0});
		await git(source, 'push', 'origin', 'main');
		expect(await localBranchDistance({gitRoot})).toEqual({ahead: 0, behind: 0});
		expect(await git(gitRoot, 'show-ref', '--head')).toBe(original);

		await git(gitRoot, 'fetch', 'origin');
		expect(await localBranchDistance({gitRoot})).toEqual({ahead: 0, behind: 2});
		await git(gitRoot, 'commit', '--allow-empty', '-m', 'local');
		expect(await localBranchDistance({gitRoot})).toEqual({ahead: 1, behind: 2});
	});

	it('omits counts for unborn or detached branches and absent or deleted upstreams', async () => {
		await using sandbox = await createSandbox();
		const gitRoot = sandbox.worktree;
		await initRepository(gitRoot, {commit: false});
		expect(await hasLocalCommit({gitRoot})).toBe(false);
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
		await git(gitRoot, 'commit', '-m', 'initial');
		expect(await hasLocalCommit({gitRoot})).toBe(true);
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
		await publishToBareRemote(sandbox, gitRoot);
		await git(gitRoot, 'checkout', '--detach');
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
		await git(gitRoot, 'checkout', 'main');
		await git(gitRoot, 'update-ref', '-d', 'refs/remotes/origin/main');
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
	});

	it('does not report false divergence when shallow history hides the common ancestor', async () => {
		await using sandbox = await createSandbox();
		const source = sandbox.worktree;
		await initRepository(source);
		const remote = await publishToBareRemote(sandbox, source);
		const gitRoot = path.join(sandbox.root, 'shallow');
		await git(sandbox.root, 'clone', '--no-local', '--depth=1', '--branch', 'main', remote, gitRoot);
		await git(source, 'commit', '--allow-empty', '-m', 'incoming');
		await git(source, 'push', 'origin', 'main');
		await git(gitRoot, 'fetch', '--depth=1', 'origin');
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
		expect(await localBranchDistance({gitRoot}, undefined, true)).toBeUndefined();
	});

	it('leaves a promised commit missing during local checks even when the branch ref exists', async () => {
		await using sandbox = await createSandbox();
		const gitRoot = sandbox.worktree;
		await initRepository(gitRoot);
		const remote = await publishToBareRemote(sandbox, gitRoot);
		await git(gitRoot, 'config', 'remote.origin.promisor', 'true');
		const commit = await git(gitRoot, 'rev-parse', 'HEAD');
		await rename(
			path.join(gitRoot, '.git', 'objects', commit.slice(0, 2), commit.slice(2)),
			path.join(sandbox.root, 'missing'),
		);
		const objects = await git(gitRoot, 'count-objects', '-v');
		expect(await readBranchTracking({gitRoot})).toMatchObject({branch: 'main', upstream: 'origin/main'});
		expect(await hasLocalCommit({gitRoot})).toBe(false);
		await expect(hasCleanTrackedWorktree({gitRoot})).rejects.toMatchObject({
			name: 'PullPreflightError',
			reason: 'unavailable-worktree',
		});
		expect(await localBranchDistance({gitRoot})).toBeUndefined();
		expect(await git(gitRoot, 'count-objects', '-v')).toBe(objects);
		await expect(inspectPullPreflight(gitRoot, remote)).rejects.toMatchObject({reason: 'unavailable-worktree'});
		expect(await git(gitRoot, 'count-objects', '-v')).toBe(objects);
	});

	it('checks local tracked edits without including untracked files', async () => {
		await using sandbox = await createSandbox();
		const gitRoot = sandbox.worktree;
		await initRepository(gitRoot);
		await writeFile(path.join(gitRoot, 'untracked'), 'local');
		expect(await hasCleanTrackedWorktree({gitRoot})).toBe(true);
		await writeFile(path.join(gitRoot, 'tracked.txt'), 'changed');
		expect(await hasCleanTrackedWorktree({gitRoot})).toBe(false);
	});

	it('propagates cancellation before and during local checks', async () => {
		await using sandbox = await createSandbox();
		const root = {gitRoot: sandbox.worktree};
		await initRepository(root.gitRoot);
		const controller = new AbortController();
		const pending = localBranchDistance(root, controller.signal);
		controller.abort(new Error('cancelled'));
		await expect(pending).rejects.toBe(controller.signal.reason);
		await expect(hasLocalCommit(root, controller.signal)).rejects.toBe(controller.signal.reason);
		await expect(localBranchDistance(root, controller.signal)).rejects.toBe(controller.signal.reason);
		await expect(localBranchDistance(root, controller.signal, true)).rejects.toBe(controller.signal.reason);
		await expect(hasCleanTrackedWorktree(root, controller.signal)).rejects.toBe(controller.signal.reason);
	});
});
