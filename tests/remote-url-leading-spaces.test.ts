import {mkdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {getRemotes, pullFastForward} from '../src/core/git.js';
import {readRemoteMarker, writeRemoteMarker} from '../src/core/markers.js';
import {validateRemoteUrl} from '../src/core/remote-url.js';
import {createSandbox, git, initRepository} from './helpers.js';

it.each([' -remote.git', '  -remote.git', '\t-remote.git', '\u00a0-remote.git', ' -remote.git '])(
	'preserves significant leading whitespace before a dash in %j',
	async url => {
		await using sandbox = await createSandbox();
		expect(validateRemoteUrl(url)).toBe(url);
		await writeRemoteMarker(sandbox.library, url);
		expect(await readRemoteMarker(sandbox.library)).toBe(url);
	},
);

it.each(['', ' \t ', '-remote.git', '--upload-pack=unsafe', ' remote\n', ' remote\0'])(
	'still rejects empty, option-like and multiline/NUL remote %j',
	url => {
		expect(() => validateRemoteUrl(url)).toThrow();
	},
);

it('discovers and fetches a real relative local remote whose filename starts with space then dash', async () => {
	await using sandbox = await createSandbox();
	const project = path.join(sandbox.worktree, 'project');
	const url = ' -remote.git';
	const remote = path.join(project, url);
	await initRepository(project);
	await mkdir(remote);
	await git(remote, 'init', '--bare');
	await git(project, 'remote', 'add', 'origin', url);
	// Git itself accepts the original argument and stores the branch there.
	await git(project, 'push', '-u', 'origin', 'main');
	const original = await git(project, 'rev-parse', 'HEAD');
	expect(await git(remote, 'rev-parse', 'refs/heads/main')).toBe(original);
	expect(await getRemotes(project)).toEqual([{name: 'origin', url}]);
	await writeRemoteMarker(sandbox.library, url);
	const source = (await readRemoteMarker(sandbox.library))!;
	const review = vi.fn(async () => {});
	expect((await pullFastForward(project, source, review)).status).toBe('current');
	expect(review).not.toHaveBeenCalled();
	await expect(stat(path.join(project, '.git', 'FETCH_HEAD'))).rejects.toMatchObject({code: 'ENOENT'});

	const peer = path.join(sandbox.root, 'peer');
	await git(sandbox.root, 'clone', '--branch', 'main', remote, peer);
	await writeFile(path.join(peer, 'tracked.txt'), 'new contents');
	await git(peer, 'commit', '-am', 'update');
	await git(peer, 'push');
	const incoming = await git(peer, 'rev-parse', 'HEAD');
	expect((await pullFastForward(project, source, review)).status).toBe('updated');
	expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({head: original, incoming, remoteUrl: url}));
	expect(await git(project, 'rev-parse', 'FETCH_HEAD')).toBe(incoming);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(incoming);
});
