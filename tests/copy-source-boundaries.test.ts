import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {copyFileAtomic} from '../src/core/filesystem.js';
import {createSandbox, git} from './helpers.js';

const staging = vi.hoisted(() => ({afterCopy: undefined as (() => Promise<void>) | undefined}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
			await actual.copyFile(...args);
			await staging.afterCopy?.();
		},
	};
});
afterEach(() => {
	staging.afterCopy = undefined;
});

it.each(
	['before', 'during'].flatMap(timing =>
		['directory', 'file'].flatMap(marker => [false, true].map(existing => ({timing, marker, existing}))),
	),
)(
	'rejects a source Git $marker boundary created $timing staging (destination exists: $existing)',
	async ({timing, marker, existing}) => {
		await using sandbox = await createSandbox();
		const nested = path.join(sandbox.worktree, 'nested');
		const source = path.join(nested, 'deeper', 'payload');
		const destination = path.join(sandbox.library, 'payload');
		await mkdir(path.dirname(source), {recursive: true});
		await mkdir(sandbox.library);
		await writeFile(source, 'incoming');
		if (existing) await writeFile(destination, 'preserve');
		const createBoundary = async (): Promise<void> => {
			await git(
				nested,
				'init',
				'-b',
				'main',
				...(marker === 'file' ? ['--separate-git-dir', path.join(sandbox.root, 'nested-git')] : []),
			);
		};
		if (timing === 'before') await createBoundary();
		else staging.afterCopy = createBoundary;
		await expect(copyFileAtomic(source, destination, sandbox.library, undefined, sandbox.worktree)).rejects.toThrow(
			/nested Git/u,
		);
		if (existing) expect(await readFile(destination, 'utf8')).toBe('preserve');
		else await expect(readFile(destination)).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readFile(source, 'utf8')).toBe('incoming');
		expect(await readdir(sandbox.library)).toEqual(existing ? ['payload'] : []);
	},
);

it('allows a source project Git marker and unrelated child repositories', async () => {
	await using sandbox = await createSandbox();
	await git(sandbox.worktree, 'init', '-b', 'main');
	const unrelated = path.join(sandbox.worktree, 'unrelated');
	await mkdir(unrelated);
	await git(unrelated, 'init', '-b', 'main');
	const source = path.join(sandbox.worktree, 'payload');
	const destination = path.join(sandbox.library, 'payload');
	await writeFile(source, 'incoming');
	await copyFileAtomic(source, destination, sandbox.library, undefined, sandbox.worktree);
	expect(await readFile(destination, 'utf8')).toBe('incoming');
});

it('rejects a source outside its supplied project root before creating the destination', async () => {
	await using sandbox = await createSandbox();
	const source = path.join(sandbox.root, 'outside');
	const destination = path.join(sandbox.library, 'payload');
	await writeFile(source, 'preserve');
	await expect(copyFileAtomic(source, destination, sandbox.library, undefined, sandbox.worktree)).rejects.toThrow(
		/escapes/u,
	);
	expect(await readFile(source, 'utf8')).toBe('preserve');
	await expect(readdir(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
});
