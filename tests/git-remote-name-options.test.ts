import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {getRemotes, inspectPullPreflight, pullFastForward} from '../src/core/git.js';
import {publishToBareRemote, createSandbox, git, initRepository} from './helpers.js';

it.each(['-private', '--push', '--all'])('discovers and pulls a remote literally named %s', async name => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const remote = await publishToBareRemote(sandbox, sandbox.worktree);
	const consumer = path.join(sandbox.root, 'consumer');
	await git(sandbox.root, 'clone', '-b', 'main', remote, consumer);
	await git(consumer, 'remote', 'rename', '--', 'origin', name);
	expect(await getRemotes(consumer)).toEqual([{name, url: remote}]);
	expect(await inspectPullPreflight(consumer, remote)).toMatchObject({remoteName: name});
	await writeFile(path.join(sandbox.worktree, 'tracked.txt'), 'incoming tracked source');
	await git(sandbox.worktree, 'commit', '-am', 'incoming');
	await git(sandbox.worktree, 'push');
	await pullFastForward(consumer, remote, async () => {});
	expect(await git(consumer, 'rev-parse', 'HEAD')).toBe(await git(sandbox.worktree, 'rev-parse', 'HEAD'));
});
