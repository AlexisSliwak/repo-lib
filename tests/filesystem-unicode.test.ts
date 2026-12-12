import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {assertSafePath, copyFileAtomic} from '../src/core/filesystem.js';
import {createSandbox} from './helpers.js';

it.each(['root', 'target'])('rejects an unpaired surrogate in a %s before it aliases a real filename', async side => {
	await using sandbox = await createSandbox();
	const actualRoot = path.join(sandbox.worktree, '\uFFFD');
	await mkdir(actualRoot);
	const actualFile = path.join(actualRoot, 'payload');
	await writeFile(actualFile, 'preserve');
	const malformedRoot = path.join(sandbox.worktree, '\uD800');
	await expect(
		assertSafePath(
			side === 'root' ? malformedRoot : sandbox.worktree,
			side === 'root' ? actualFile : path.join(malformedRoot, 'payload'),
		),
	).rejects.toThrow(/Unicode/u);
	expect(await readFile(actualFile, 'utf8')).toBe('preserve');
});

it('does not publish a malformed missing destination as a replacement-character filename', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	const source = path.join(sandbox.worktree, 'source');
	await writeFile(source, 'synthetic payload');
	await expect(copyFileAtomic(source, path.join(sandbox.library, '\uD800'), sandbox.library)).rejects.toThrow(
		/Unicode/u,
	);
	await expect(readFile(path.join(sandbox.library, '\uFFFD'))).rejects.toMatchObject({code: 'ENOENT'});
});

it('copies well-formed astral and replacement-character filenames without changing their identity', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	for (const name of ['\uFFFD', '🔐']) {
		const source = path.join(sandbox.worktree, name);
		const destination = path.join(sandbox.library, name);
		await writeFile(source, name);
		await copyFileAtomic(source, destination, sandbox.library);
		expect(await readFile(destination, 'utf8')).toBe(name);
	}
});
