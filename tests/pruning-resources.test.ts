import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {CancelledError} from '../src/core/errors.js';
import {readText, linkDirectory, createSandbox, shortFilename} from './helpers.js';

const reads = vi.hoisted(() => ({
	enabled: false,
	stats: 0,
	directories: 0,
	cancel: undefined as AbortController | undefined,
	denied: false,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			if (reads.enabled) reads.stats++;
			return actual.lstat(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			reads.directories++;
			if (reads.denied) throw Object.assign(new Error('fixture denied'), {code: 'EACCES'});
			const result = await actual.readdir(...args);
			reads.cancel?.abort(new CancelledError());
			return result;
		},
	};
});
afterEach(() => {
	reads.enabled = false;
	reads.stats = 0;
	reads.directories = 0;
	reads.cancel = undefined;
	reads.denied = false;
});

it.each([false, true])('does not inspect absent indexed source trees (present tracked payload: %s)', async present => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	await writeFile(path.join(sandbox.library, '.env'), 'keep');
	const tracked = new Set(Array.from({length: 300}, (_, index) => `src/package-${index}/tracked.ts`));
	if (present) {
		await writeFile(path.join(sandbox.library, 'tracked.txt'), 'remove');
		tracked.add('tracked.txt');
	}
	reads.enabled = true;
	const started = performance.now();
	expect(await removeTrackedLibraryPaths(sandbox.library, tracked, [], sandbox.worktree)).toEqual({
		removed: present ? ['tracked.txt'] : [],
		skipped: [],
	});
	const elapsed = performance.now() - started;
	console.info(JSON.stringify({tracked: tracked.size, stats: reads.stats, elapsedMs: elapsed}));
	expect(reads.stats).toBeLessThan(50);
	expect(await readText(sandbox.library, '.env')).toBe('keep');
});

it.runIf(process.platform === 'win32')(
	'matches the top-level directory snapshot without case sensitivity',
	async () => {
		await using sandbox = await createSandbox();
		await mkdir(path.join(sandbox.library, 'SOURCE'), {recursive: true});
		await writeFile(path.join(sandbox.library, 'SOURCE', 'tracked'), 'remove');
		expect((await removeTrackedLibraryPaths(sandbox.library, new Set(['source/tracked']), [])).removed).toEqual([
			'source/tracked',
		]);
	},
);

it.each(['missing', 'empty'])('handles a %s library without examining indexed source trees', async kind => {
	await using sandbox = await createSandbox();
	if (kind === 'empty') await mkdir(sandbox.library);
	reads.enabled = true;
	expect(await removeTrackedLibraryPaths(sandbox.library, new Set(['src/file']), [], sandbox.worktree)).toEqual({
		removed: [],
		skipped: [],
	});
	expect(reads.stats).toBeLessThan(20);
});

it.runIf(process.platform === 'win32')(
	'does not hide a short-name alias behind the absent-name optimization',
	async context => {
		await using sandbox = await createSandbox();
		const name = 'long-library-directory';
		await mkdir(path.join(sandbox.library, name), {recursive: true});
		await writeFile(path.join(sandbox.library, name, 'tracked'), 'preserve');
		const alias = await shortFilename(sandbox.library, name);
		if (alias.toLowerCase() === name) context.skip();
		await expect(removeTrackedLibraryPaths(sandbox.library, new Set([`${alias}/tracked`]), [])).rejects.toThrow(
			/alias/iu,
		);
		expect(await readText(sandbox.library, name, 'tracked')).toBe('preserve');
	},
);

it('reports configured boundaries but does not report nonexistent payload under worktree-only boundaries', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	await mkdir(path.join(sandbox.worktree, 'child', '.git'), {recursive: true});
	const result = await removeTrackedLibraryPaths(
		sandbox.library,
		new Set(['registered/file', 'child/file']),
		[path.join(sandbox.library, 'registered')],
		sandbox.worktree,
	);
	expect(result).toEqual({removed: [], skipped: [{relativePath: 'registered/file', reason: 'nested-project'}]});
});

it.each(['cancelled', 'denied'])('preserves indexed payload when the snapshot is %s', async kind => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	await writeFile(path.join(sandbox.library, 'tracked'), 'keep');
	if (kind === 'cancelled') reads.cancel = new AbortController();
	else reads.denied = true;
	await expect(
		removeTrackedLibraryPaths(sandbox.library, new Set(['tracked']), [], undefined, reads.cancel?.signal),
	).rejects.toThrow(kind === 'cancelled' ? /Cancelled/u : /denied/u);
	expect(await readText(sandbox.library, 'tracked')).toBe('keep');
});

it('rejects redirected library roots before reading their directory entries', async () => {
	await using sandbox = await createSandbox();
	await writeFile(path.join(sandbox.worktree, 'tracked'), 'outside');
	await linkDirectory(sandbox.worktree, sandbox.library);
	await expect(removeTrackedLibraryPaths(sandbox.library, new Set(['tracked']), [])).rejects.toThrow(/link|junction/u);
	expect(reads.directories).toBe(0);
	expect(await readText(sandbox.worktree, 'tracked')).toBe('outside');
});

it('retains containment validation for noncanonical indexed input', async () => {
	await using sandbox = await createSandbox();
	await mkdir(sandbox.library);
	await expect(removeTrackedLibraryPaths(sandbox.library, new Set(['../outside/file']), [])).rejects.toThrow(
		/escapes/u,
	);
});

it('still prunes present indexed payload and preserves unrelated names with a shared prefix', async () => {
	await using sandbox = await createSandbox();
	await mkdir(path.join(sandbox.library, 'src-other'), {recursive: true});
	await mkdir(path.join(sandbox.library, 'present'));
	await writeFile(path.join(sandbox.library, 'present', 'tracked'), 'remove');
	await writeFile(path.join(sandbox.library, 'src-other', 'keep'), 'keep');
	const result = await removeTrackedLibraryPaths(
		sandbox.library,
		new Set(['src/missing', 'present/tracked']),
		[],
		sandbox.worktree,
	);
	expect(result).toEqual({removed: ['present/tracked'], skipped: []});
	expect(await readText(sandbox.library, 'src-other', 'keep')).toBe('keep');
});
