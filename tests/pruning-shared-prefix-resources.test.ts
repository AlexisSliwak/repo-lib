import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {CancelledError} from '../src/core/errors.js';
import {readText, linkDirectory, createSandbox, shortFilename} from './helpers.js';

const measured = vi.hoisted(() => ({
	enabled: false,
	stats: 0,
	directories: 0,
	paths: [] as string[],
	afterRead: undefined as ((directory: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			if (measured.enabled) measured.stats++;
			return actual.lstat(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			if (measured.enabled) {
				measured.directories++;
				measured.paths.push(String(args[0]));
			}
			const result = await actual.readdir(...args);
			await measured.afterRead?.(String(args[0]));
			return result;
		},
	};
});
afterEach(() => {
	measured.enabled = false;
	measured.stats = 0;
	measured.directories = 0;
	measured.paths = [];
	measured.afterRead = undefined;
});

it('skips absent indexed subtrees below a top-level directory containing unrelated payload', async () => {
	const sandbox = await createSandbox();
	try {
		await mkdir(path.join(sandbox.library, 'src'), {recursive: true});
		await writeFile(path.join(sandbox.library, 'src', '.env'), 'preserve');
		const tracked = new Set(
			Array.from({length: 600}, (_, index) => `src/package-${Math.floor(index / 30)}/file-${index}.ts`),
		);
		measured.enabled = true;
		const started = performance.now();
		expect(await removeTrackedLibraryPaths(sandbox.library, tracked, [], sandbox.worktree)).toEqual({
			removed: [],
			skipped: [],
		});
		console.info(
			JSON.stringify({
				tracked: tracked.size,
				stats: measured.stats,
				directories: measured.directories,
				elapsedMs: performance.now() - started,
			}),
		);
		expect(measured.stats).toBeLessThan(400);
		expect(measured.directories).toBeLessThanOrEqual(2);
		expect(await readText(sandbox.library, 'src', '.env')).toBe('preserve');
	} finally {
		measured.enabled = false;
		await sandbox.cleanup();
	}
});

it('prunes present indexed siblings, preserves private files, and refreshes snapshots between calls', async () => {
	await using sandbox = await createSandbox();
	await mkdir(path.join(sandbox.library, 'src'), {recursive: true});
	await writeFile(path.join(sandbox.library, 'src', '.env'), 'preserve');
	const tracked = new Set([
		'src/absent/file',
		'src/existing',
		...Array.from({length: 16}, (_, index) => `src/missing/file-${index}`),
	]);
	await writeFile(path.join(sandbox.library, 'src', 'existing'), 'remove');
	expect((await removeTrackedLibraryPaths(sandbox.library, tracked, [])).removed).toEqual(['src/existing']);
	await mkdir(path.join(sandbox.library, 'src', 'absent'));
	await writeFile(path.join(sandbox.library, 'src', 'absent', 'file'), 'remove later');
	expect((await removeTrackedLibraryPaths(sandbox.library, tracked, [])).removed).toEqual(['src/absent/file']);
	expect(await readText(sandbox.library, 'src', '.env')).toBe('preserve');
});

it.each(['registered', 'library-git', 'worktree-git', 'link'])(
	'does not snapshot a %s boundary below a shared prefix',
	async kind => {
		await using sandbox = await createSandbox();
		const child = path.join(sandbox.library, 'src', 'child');
		const sourceChild = path.join(sandbox.worktree, 'src', 'child');
		await mkdir(child, {recursive: true});
		await mkdir(sourceChild, {recursive: true});
		await writeFile(path.join(child, 'payload'), 'preserve');
		if (kind === 'library-git') await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
		if (kind === 'worktree-git') await mkdir(path.join(sourceChild, '.git'));
		const selected = kind === 'link' ? 'src/alias/payload' : 'src/child/payload';
		if (kind === 'link') await linkDirectory(child, path.join(sandbox.library, 'src', 'alias'));
		measured.enabled = true;
		const tracked = new Set([selected, ...Array.from({length: 16}, (_, index) => `absent/file-${index}`)]);
		const cleanup = removeTrackedLibraryPaths(
			sandbox.library,
			tracked,
			kind === 'registered' ? [child] : [],
			sandbox.worktree,
		);
		if (kind === 'link') await expect(cleanup).rejects.toThrow(/links|junctions/u);
		else expect(await cleanup).toEqual({removed: [], skipped: [{relativePath: selected, reason: 'nested-project'}]});
		expect(measured.paths).not.toContain(child);
		expect(measured.paths).not.toContain(path.join(sandbox.library, 'src', 'alias'));
		expect(await readText(child, 'payload')).toBe('preserve');
	},
);

it.each(['cancelled', 'failed', 'new-boundary'])(
	'preserves candidates when a nested directory snapshot is %s',
	async kind => {
		const sandbox = await createSandbox();
		try {
			const directory = path.join(sandbox.library, 'src');
			await mkdir(directory, {recursive: true});
			await writeFile(path.join(directory, 'payload'), 'preserve');
			const controller = new AbortController();
			measured.afterRead = async current => {
				if (current !== directory) return;
				if (kind === 'cancelled') controller.abort(new CancelledError());
				else if (kind === 'failed') throw Object.assign(new Error('snapshot denied'), {code: 'EACCES'});
				else await writeFile(path.join(directory, '.git'), 'gitdir: elsewhere');
			};
			const tracked = new Set([
				'src/payload',
				...Array.from({length: 16}, (_, index) => `src/z-missing/file-${index}`),
			]);
			const cleanup = removeTrackedLibraryPaths(sandbox.library, tracked, [], undefined, controller.signal);
			if (kind === 'new-boundary') {
				const result = await cleanup;
				expect(result.removed).toEqual([]);
				expect(result.skipped).toContainEqual({relativePath: 'src/payload', reason: 'nested-project'});
			} else await expect(cleanup).rejects.toThrow(kind === 'cancelled' ? /Cancelled/u : /snapshot denied/u);
			expect(await readText(directory, 'payload')).toBe('preserve');
		} finally {
			measured.afterRead = undefined;
			await sandbox.cleanup();
		}
	},
);

it.runIf(process.platform === 'win32')(
	'rejects absent short-name spellings inside a cached directory',
	async context => {
		await using sandbox = await createSandbox();
		const parent = path.join(sandbox.library, 'src');
		const name = 'long-private-subdirectory';
		await mkdir(path.join(parent, name), {recursive: true});
		await writeFile(path.join(parent, name, 'payload'), 'preserve');
		const alias = await shortFilename(parent, name);
		if (alias.toLowerCase() === name) context.skip();
		const tracked = new Set([
			`src/${alias}/payload`,
			...Array.from({length: 16}, (_, index) => `src/z-missing/file-${index}`),
		]);
		await expect(removeTrackedLibraryPaths(sandbox.library, tracked, [])).rejects.toThrow(/alias/iu);
		expect(await readText(parent, name, 'payload')).toBe('preserve');
	},
);

it('does not take extra directory snapshots for a small index', async () => {
	await using sandbox = await createSandbox();
	const directory = path.join(sandbox.library, 'src', 'package');
	await mkdir(directory, {recursive: true});
	await writeFile(path.join(directory, 'payload'), 'remove');
	measured.enabled = true;
	expect((await removeTrackedLibraryPaths(sandbox.library, new Set(['src/package/payload']), [])).removed).toEqual([
		'src/package/payload',
	]);
	expect(measured.paths).toEqual([sandbox.library]);
});
