import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {pullFastForward} from '../src/core/git.js';
import {readText, publishToBareRemote, createSandbox, git, initRepository, type Sandbox} from './helpers.js';

const sandboxes: Sandbox[] = [];
afterEach(async () => {
	await Promise.all(sandboxes.splice(0).map(sandbox => sandbox.cleanup()));
});

describe('parent pull submodule boundaries', () => {
	it.each([false, true])(
		'preserves initialized child checkout with submodule.recurse=%s',
		async recurse => {
			const sandbox = await createSandbox();
			sandboxes.push(sandbox);
			const childSource = path.join(sandbox.root, 'child-source');
			await initRepository(childSource);
			const firstChildHead = await git(childSource, 'rev-parse', 'HEAD');
			await initRepository(sandbox.worktree);
			await git(sandbox.worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', childSource, 'child');
			await git(sandbox.worktree, 'commit', '-am', 'register child');
			const remote = await publishToBareRemote(sandbox, sandbox.worktree);
			const consumer = path.join(sandbox.root, 'consumer');
			await git(
				sandbox.root,
				'-c',
				'protocol.file.allow=always',
				'clone',
				'--recurse-submodules',
				'-b',
				'main',
				remote,
				consumer,
			);
			const child = path.join(consumer, 'child');
			await writeFile(path.join(child, '.env'), 'private child payload');
			await git(consumer, 'config', 'submodule.recurse', String(recurse));
			await writeFile(path.join(childSource, 'tracked.txt'), 'updated child source\n');
			await git(childSource, 'commit', '-am', 'update child');
			const nextChildHead = await git(childSource, 'rev-parse', 'HEAD');
			await git(path.join(sandbox.worktree, 'child'), 'fetch');
			await git(path.join(sandbox.worktree, 'child'), 'checkout', nextChildHead);
			await git(sandbox.worktree, 'commit', '-am', 'advance child');
			await git(sandbox.worktree, 'push');
			// Both commits are available locally, so recursive checkout can occur without
			// the separately disabled recursive fetch masking the boundary violation.
			await git(child, 'fetch');
			await pullFastForward(consumer, remote);
			expect(await git(consumer, 'rev-parse', 'HEAD')).toBe(await git(sandbox.worktree, 'rev-parse', 'HEAD'));
			expect(await git(consumer, 'rev-parse', 'HEAD:child')).toBe(nextChildHead);
			expect(await git(child, 'rev-parse', 'HEAD')).toBe(firstChildHead);
			expect(await readText(child, 'tracked.txt')).toBe('tracked\n');
			expect(await readText(child, '.env')).toBe('private child payload');
		},
		30_000,
	);
});
