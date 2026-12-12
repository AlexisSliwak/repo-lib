import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {crossesNestedGitWorktree, removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {linkDirectory, createSandbox, type Sandbox} from './helpers.js';

const inspections = vi.hoisted(() => ({paths: [] as string[]}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			inspections.paths.push(String(args[0]));
			return actual.lstat(...args);
		},
	};
});

let sandbox: Sandbox;
beforeEach(async () => {
	sandbox = await createSandbox();
	inspections.paths = [];
});
afterEach(async () => {
	await sandbox.cleanup();
});

it.each(['git-file', 'git-directory', 'absent', 'regular'])(
	'stops inspecting descendants at the first %s component',
	async kind => {
		const child = path.join(sandbox.worktree, 'child');
		if (kind.startsWith('git-')) {
			await mkdir(child);
			if (kind === 'git-file') await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
			else await mkdir(path.join(child, '.git'));
		} else if (kind === 'regular') {
			await writeFile(child, 'file');
		}
		const result = await crossesNestedGitWorktree(sandbox.worktree, path.join(child, 'private', 'payload'));
		expect(result).toBe(kind.startsWith('git-'));
		expect(inspections.paths.filter(target => target.startsWith(child + path.sep))).toEqual(
			kind.startsWith('git-') ? [path.join(child, '.git')] : [],
		);
	},
);

it('preserves indexed library payload and stops at a linked worktree ancestor without probing its target', async () => {
	const outside = path.join(sandbox.root, 'outside');
	const link = path.join(sandbox.worktree, 'linked');
	const payload = path.join(sandbox.library, 'linked', 'payload');
	await mkdir(outside);
	await writeFile(path.join(outside, 'payload'), 'synthetic external file');
	await linkDirectory(outside, link);
	await mkdir(path.dirname(payload), {recursive: true});
	await writeFile(payload, 'stored');
	expect(await crossesNestedGitWorktree(sandbox.worktree, link)).toBe(false);
	await expect(
		removeTrackedLibraryPaths(sandbox.library, new Set(['linked/payload']), [], sandbox.worktree),
	).rejects.toThrow(/links and junctions are not followed/u);
	expect(inspections.paths.filter(target => target.startsWith(link + path.sep))).toEqual([]);
	expect(await readFile(payload, 'utf8')).toBe('stored');
});
