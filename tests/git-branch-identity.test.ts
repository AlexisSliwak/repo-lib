import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {getCurrentBranch, getRemotes, inspectPullPreflight, pullFastForward} from '../src/core/git.js';
import {publishToBareRemote, createBareRemote, createSandbox, git, initRepository} from './helpers.js';

it.each(['main', 'topic/feature', 'heads/main', '(null)'])(
	'uses the actual branch configuration when a tag shares %s',
	async branch => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		if (branch !== 'main') await git(sandbox.worktree, 'branch', '-m', branch);
		const remote = await publishToBareRemote(sandbox, sandbox.worktree, branch);
		const consumer = path.join(sandbox.root, 'consumer');
		await git(sandbox.root, 'clone', '-b', branch, remote, consumer);
		await git(consumer, 'tag', branch);
		expect(await getCurrentBranch(consumer)).toBe(branch);
		expect(await inspectPullPreflight(consumer, remote)).toMatchObject({branch, remoteName: 'origin'});
		await writeFile(path.join(sandbox.worktree, 'tracked.txt'), 'updated source');
		await git(sandbox.worktree, 'commit', '-am', 'advance main');
		await git(sandbox.worktree, 'push');
		await pullFastForward(consumer, remote, async () => {});
		expect(await git(consumer, 'rev-parse', 'HEAD')).toBe(await git(sandbox.worktree, 'rev-parse', 'HEAD'));
	},
);

it('does not treat a HEAD pointing outside the branch namespace as an attached branch', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	await git(sandbox.worktree, 'tag', 'release');
	await git(sandbox.worktree, 'symbolic-ref', 'HEAD', 'refs/tags/release');
	expect(await getCurrentBranch(sandbox.worktree)).toBeUndefined();
	await expect(inspectPullPreflight(sandbox.worktree, 'unused')).rejects.toMatchObject({reason: 'detached-head'});
});

it('preserves Unicode whitespace in remote names, branch names and merge refs', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const remote = await createBareRemote(sandbox.root);
	const name = '\u00A0origin\u00A0';
	const branch = 'main\u00A0';
	await git(sandbox.worktree, 'branch', '-m', branch);
	await git(sandbox.worktree, 'remote', 'add', name, remote);
	await git(sandbox.worktree, 'push', '-u', name, branch);
	expect(await getRemotes(sandbox.worktree)).toEqual([{name, url: remote}]);
	expect(await getCurrentBranch(sandbox.worktree)).toBe(branch);
	expect(await inspectPullPreflight(sandbox.worktree, remote)).toMatchObject({
		branch,
		remoteName: name,
		upstream: `${name}/${branch}`,
		mergeRef: `refs/heads/${branch}`,
	});
	await expect(pullFastForward(sandbox.worktree, remote, async () => {})).resolves.toMatchObject({branch});
});
