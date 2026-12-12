import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {filesEqual} from '../src/core/filesystem.js';
import {createSandbox} from './helpers.js';

const measured = vi.hoisted(() => ({reads: 0, readLimit: Infinity}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const read = handle.read.bind(handle);
			handle.read = (async (...args: Parameters<typeof read>) => {
				const [buffer, offset, length, position] = args as unknown as [Buffer, number, number, number | null];
				measured.reads++;
				return read(buffer, offset, Math.min(length, measured.readLimit), position);
			}) as typeof handle.read;
			return handle;
		},
	};
});
afterEach(() => {
	measured.reads = 0;
	measured.readLimit = Infinity;
});

it.each([
	{size: 0, reads: 2},
	{size: 4096, reads: 4},
	{size: 64 * 1024, reads: 4},
	{size: 64 * 1024 + 17, reads: 6},
])('does not read again after both files reached EOF ($size bytes)', async ({size, reads}) => {
	await using sandbox = await createSandbox();
	const first = path.join(sandbox.worktree, 'first');
	const second = path.join(sandbox.worktree, 'second');
	const bytes = Buffer.alloc(size, 42);
	await writeFile(first, bytes);
	await writeFile(second, bytes);
	expect(await filesEqual(first, second)).toBe(true);
	expect(measured.reads).toBe(reads);
});

it.each([false, true])('does not confuse short reads with EOF (different: %s)', async different => {
	await using sandbox = await createSandbox();
	const first = path.join(sandbox.worktree, 'first');
	const second = path.join(sandbox.worktree, 'second');
	const bytes = Buffer.alloc(100, 42);
	await writeFile(first, bytes);
	if (different) bytes[99] = 43;
	await writeFile(second, bytes);
	measured.readLimit = 7;
	expect(await filesEqual(first, second)).toBe(!different);
	expect(measured.reads).toBe(32);
});
