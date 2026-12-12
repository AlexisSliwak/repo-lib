import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {collectSelectedFiles, walkRegularFiles} from '../src/core/filesystem.js';
import {createSandbox, linkDirectory} from './helpers.js';

const inspection = vi.hoisted(() => ({
	stats: [] as string[],
	afterRead: undefined as ((directory: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			inspection.stats.push(String(args[0]));
			return actual.lstat(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			const result = await actual.readdir(...args);
			await inspection.afterRead?.(String(args[0]));
			return result;
		},
	};
});
afterEach(() => {
	inspection.stats = [];
	inspection.afterRead = undefined;
});

it('lists ordinary files from their directory entries without a metadata request per file', async () => {
	await using sandbox = await createSandbox();
	const names = Array.from({length: 250}, (_, index) => `payload-${index}`);
	await Promise.all(names.map(name => writeFile(path.join(sandbox.worktree, name), 'synthetic')));
	const leaves = new Set(names.map(name => path.join(sandbox.worktree, name)));
	expect((await walkRegularFiles(sandbox.worktree)).files).toEqual(names.sort());
	expect(inspection.stats.filter(target => leaves.has(target))).toHaveLength(0);
});

it('delivers cancellation while classifying a wide directory of ordinary files', async () => {
	await using sandbox = await createSandbox();
	const controller = new AbortController();
	const reason = new Error('Stopped during a flat directory scan');
	await Promise.all(
		Array.from({length: 300}, (_, index) => writeFile(path.join(sandbox.worktree, `payload-${index}`), '')),
	);
	inspection.afterRead = async () => {
		setImmediate(() => controller.abort(reason));
	};
	await expect(walkRegularFiles(sandbox.worktree, {}, controller.signal)).rejects.toBe(reason);
});

it('rechecks a directory that changed since enumeration before descending', async () => {
	await using sandbox = await createSandbox();
	const directory = path.join(sandbox.worktree, 'child');
	await mkdir(directory);
	await mkdir(sandbox.library);
	await writeFile(path.join(sandbox.library, 'private'), 'synthetic');
	inspection.afterRead = async parent => {
		if (parent !== sandbox.worktree) return;
		await rename(directory, path.join(sandbox.root, 'original'));
		await linkDirectory(sandbox.library, directory);
	};
	expect(await walkRegularFiles(sandbox.worktree)).toEqual({
		files: [],
		skipped: [{relativePath: 'child', reason: 'link'}],
	});
});

it('validates the ancestors of a missing walk root before inspecting the root', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	const linked = path.join(sandbox.worktree, 'linked');
	await linkDirectory(sandbox.library, linked);
	const target = path.join(linked, 'missing');
	await expect(walkRegularFiles(target)).rejects.toThrow(/links|junctions/u);
	expect(inspection.stats).not.toContain(target);
});

it.each(['registered', 'git', 'reserved'])(
	'stops an explicit selection at a %s boundary before inspecting children',
	async kind => {
		await using sandbox = await createSandbox();
		const child = path.join(sandbox.worktree, kind === 'reserved' ? '.git' : 'child');
		await mkdir(child);
		if (kind === 'git') await mkdir(path.join(child, '.git'));
		const target = path.join(child, 'absent', 'payload');
		const result = await collectSelectedFiles(sandbox.worktree, [target], kind === 'registered' ? [child] : []);
		expect(result).toEqual({
			files: [],
			skipped: [
				{
					relativePath: path.relative(sandbox.worktree, target).split(path.sep).join('/'),
					reason: kind === 'reserved' ? 'reserved' : 'nested-project',
				},
			],
		});
		expect(inspection.stats).not.toContain(path.dirname(target));
	},
);
