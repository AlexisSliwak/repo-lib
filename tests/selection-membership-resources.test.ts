import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {collectSelectedFiles} from '../src/core/filesystem.js';
import {createSandbox} from './helpers.js';

it('does not compare every pair of disjoint selected directories', async () => {
	await using sandbox = await createSandbox();
	const directories = Array.from({length: 120}, (_, index) => path.join(sandbox.worktree, `private-${index}`));
	for (const directory of directories) {
		await mkdir(directory);
		await writeFile(path.join(directory, 'payload'), 'synthetic');
	}
	const identities = new Set(directories.map(directory => directory.toLowerCase()));
	const relative = vi.spyOn(path, 'relative');
	let pairChecks: number;
	let files: string[];
	try {
		({files} = await collectSelectedFiles(sandbox.worktree, directories, []));
		pairChecks = relative.mock.calls.filter(
			([first, second]) =>
				first !== second && identities.has(first.toLowerCase()) && identities.has(second.toLowerCase()),
		).length;
	} finally {
		relative.mockRestore();
	}
	expect(files).toHaveLength(directories.length);
	console.info(JSON.stringify({directories: directories.length, pairChecks}));
	expect(pairChecks).toBeLessThan(directories.length * 2);
});

it('rebuilds completed traversal membership for every selection operation', async () => {
	await using sandbox = await createSandbox();
	const directory = path.join(sandbox.worktree, 'private');
	await mkdir(directory);
	expect((await collectSelectedFiles(sandbox.worktree, [directory], [])).files).toEqual([]);
	await writeFile(path.join(directory, 'new-payload'), 'synthetic');
	expect((await collectSelectedFiles(sandbox.worktree, [directory], [])).files).toEqual(['private/new-payload']);
});

it.runIf(process.platform !== 'win32')('preserves distinct case-sensitive selected directory identities', async () => {
	await using sandbox = await createSandbox();
	const directories = ['Private', 'private'].map(name => path.join(sandbox.worktree, name));
	for (const directory of directories) {
		await mkdir(directory);
		await writeFile(path.join(directory, 'payload'), 'synthetic');
	}
	expect((await collectSelectedFiles(sandbox.worktree, directories, [])).files).toEqual([
		'Private/payload',
		'private/payload',
	]);
});
