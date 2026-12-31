import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {pullFastForward} from '../src/core/git.js';
import {readText, publishToBareRemote, createSandbox, git, initRepository} from './helpers.js';

const interruption = vi.hoisted(() => ({controller: undefined as AbortController | undefined}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			const child = actual.spawn(...args);
			if (args[0] === 'git' && args[1]?.[0] === 'fetch') {
				child.once('close', () => interruption.controller?.abort(new CancelledError()));
			}
			return child;
		},
	};
});

afterEach(() => {
	interruption.controller = undefined;
});

it('stops between a completed fetch and the fast-forward when cancelled', async () => {
	await using sandbox = await createSandbox();
	const primary = path.join(sandbox.root, 'primary');
	await initRepository(primary);
	const remote = await publishToBareRemote(sandbox, primary);
	const secondary = path.join(sandbox.worktree, 'secondary');
	await mkdir(secondary);
	await git(secondary, 'clone', '--branch', 'main', remote, '.');
	const head = await git(secondary, 'rev-parse', 'HEAD');
	await writeFile(path.join(primary, 'tracked.txt'), 'remote update');
	await git(primary, 'commit', '-am', 'remote update');
	await git(primary, 'push');
	const incoming = await git(primary, 'rev-parse', 'HEAD');
	interruption.controller = new AbortController();
	await expect(
		pullFastForward(secondary, remote, async () => {}, interruption.controller.signal),
	).rejects.toBeInstanceOf(CancelledError);
	expect(await git(secondary, 'rev-parse', 'FETCH_HEAD')).toBe(incoming);
	expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(head);
	expect(await readText(secondary, 'tracked.txt')).toBe('tracked\n');
});
