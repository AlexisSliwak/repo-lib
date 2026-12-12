import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {collectSelectedFiles} from '../src/core/filesystem.js';
import {linkDirectory, createSandbox, type Sandbox} from './helpers.js';

const measured = vi.hoisted(() => ({reads: [] as string[]}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			measured.reads.push(String(args[0]));
			return actual.readdir(...args);
		},
	};
});

let sandbox: Sandbox;
beforeEach(async () => {
	sandbox = await createSandbox();
	measured.reads = [];
});
afterEach(async () => {
	await sandbox.cleanup();
});

it.each(['parent-first', 'child-first'])('walks overlapping selections once (%s)', async order => {
	const parent = path.join(sandbox.worktree, 'private');
	const child = path.join(parent, 'certificates');
	await mkdir(child, {recursive: true});
	await writeFile(path.join(child, 'key'), 'synthetic');
	await writeFile(path.join(parent, 'settings'), 'synthetic');
	const selections = order === 'parent-first' ? [parent, child, parent] : [child, parent, child];
	const result = await collectSelectedFiles(sandbox.worktree, selections, []);
	expect(result.files).toEqual(['private/certificates/key', 'private/settings']);
	expect(measured.reads).toHaveLength(2);
	expect(new Set(measured.reads).size).toBe(2);
});

it('still rejects an explicitly selected link already omitted by its parent walk', async () => {
	const outside = path.join(sandbox.root, 'outside');
	await mkdir(outside);
	await writeFile(path.join(outside, 'sentinel'), 'preserve');
	const link = path.join(sandbox.worktree, 'linked');
	await linkDirectory(outside, link);
	await expect(collectSelectedFiles(sandbox.worktree, [sandbox.worktree, link], [])).rejects.toThrow(
		/links|junctions/u,
	);
});

it('still rejects a missing explicit path beneath another selected directory', async () => {
	await expect(
		collectSelectedFiles(sandbox.worktree, [sandbox.worktree, path.join(sandbox.worktree, 'missing')], []),
	).rejects.toThrow(/does not exist/u);
});

it('bounds repeated selection reads to the number of directories', async () => {
	for (let index = 0; index < 40; index++) {
		const directory = path.join(sandbox.worktree, `directory-${index}`);
		await mkdir(directory);
		await writeFile(path.join(directory, 'payload'), 'synthetic');
	}
	const result = await collectSelectedFiles(sandbox.worktree, Array<string>(10).fill(sandbox.worktree), []);
	expect(result.files).toHaveLength(40);
	expect(measured.reads).toHaveLength(41);
});

it('retains disjoint directories with a shared textual prefix', async () => {
	for (const name of ['private', 'private-other']) {
		await mkdir(path.join(sandbox.worktree, name));
		await writeFile(path.join(sandbox.worktree, name, 'payload'), name);
	}
	const result = await collectSelectedFiles(
		sandbox.worktree,
		['private', 'private-other'].map(name => path.join(sandbox.worktree, name)),
		[],
	);
	expect(result.files).toEqual(['private-other/payload', 'private/payload']);
	expect(measured.reads).toHaveLength(2);
});

it.each(['registered', 'git', 'metadata'])('preserves %s exclusions when selections overlap', async kind => {
	const child = path.join(sandbox.worktree, kind === 'metadata' ? 'remote-repo.txt' : 'child');
	await mkdir(child);
	await writeFile(path.join(child, 'payload'), 'synthetic');
	if (kind === 'git') await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
	const result = await collectSelectedFiles(
		sandbox.worktree,
		[child, sandbox.worktree],
		kind === 'registered' ? [child] : [],
	);
	expect(result.files).toEqual([]);
	expect(result.skipped).toContainEqual({
		relativePath: path.basename(child),
		reason: kind === 'metadata' ? 'reserved' : 'nested-project',
	});
	expect(measured.reads).toEqual([sandbox.worktree]);
});

it.runIf(process.platform === 'win32')('recognizes casing aliases without repeated directory walks', async () => {
	const directory = path.join(sandbox.worktree, 'Private');
	await mkdir(directory);
	await writeFile(path.join(directory, 'payload'), 'synthetic');
	const result = await collectSelectedFiles(sandbox.worktree, [directory, directory.toUpperCase()], []);
	expect(result.files).toEqual(['Private/payload']);
	expect(measured.reads).toHaveLength(1);
});
