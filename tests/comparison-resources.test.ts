import {appendFile, open, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {assertCopyState, captureCopyState, filesEqual} from '../src/core/filesystem.js';
import {CancelledError} from '../src/core/errors.js';
import {createSandbox, type Sandbox} from './helpers.js';

const measured = vi.hoisted(() => ({
	reads: 0,
	bytes: 0,
	largestRead: 0,
	closes: 0,
	inFlight: 0,
	closedDuringRead: false,
	readLimit: Infinity,
	beforeRead: undefined as (() => Promise<void>) | undefined,
	abortAfterLargeRead: undefined as AbortController | undefined,
	failLargeRead: false,
}));

vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const read = handle.read.bind(handle);
			const close = handle.close.bind(handle);
			handle.read = (async (...args: Parameters<typeof read>) => {
				const [buffer, offset, length, position] = args as unknown as [Buffer, number, number, number | null];
				measured.reads++;
				measured.largestRead = Math.max(measured.largestRead, length);
				measured.inFlight++;
				try {
					await measured.beforeRead?.();
					if (measured.failLargeRead && length > 64 * 1024) throw new Error('synthetic read failure');
					const result = await read(buffer, offset, Math.min(length, measured.readLimit), position);
					measured.bytes += result.bytesRead;
					if (length > 64 * 1024) measured.abortAfterLargeRead?.abort(new CancelledError());
					return result;
				} finally {
					measured.inFlight--;
				}
			}) as typeof handle.read;
			handle.close = async () => {
				if (measured.inFlight !== 0) measured.closedDuringRead = true;
				await close();
				measured.closes++;
			};
			return handle;
		},
	};
});

let sandbox: Sandbox;
let first: string;
let second: string;
beforeEach(async () => {
	sandbox = await createSandbox();
	first = path.join(sandbox.worktree, 'first');
	second = path.join(sandbox.worktree, 'second');
});
afterEach(async () => {
	Object.assign(measured, {
		reads: 0,
		bytes: 0,
		largestRead: 0,
		closes: 0,
		inFlight: 0,
		closedDuringRead: false,
		readLimit: Infinity,
		beforeRead: undefined,
		abortAfterLargeRead: undefined,
		failLargeRead: false,
	});
	await sandbox.cleanup();
});

async function pair(size: number, difference?: number): Promise<void> {
	const payload = Buffer.alloc(size, 42);
	await writeFile(first, payload);
	if (difference !== undefined) payload[difference] = 43;
	await writeFile(second, payload);
}

it('compares large equal payloads with bounded memory and far fewer reads', async () => {
	const size = 16 * 1024 * 1024 + 17;
	await pair(size);
	expect(await filesEqual(first, second)).toBe(true);
	expect(measured.bytes).toBe(2 * size);
	// The previous 64 KiB loop needed over 500 reads for this same payload.
	expect(measured.reads).toBeLessThan(50);
	expect(measured.largestRead).toBeLessThanOrEqual(1024 * 1024);
	expect(measured.closes).toBe(2);
});

it.each([0, 30, 4096, 64 * 1024, 64 * 1024 + 1, 128 * 1024])(
	'sizes the first comparison buffers for %i-byte payloads',
	async size => {
		await pair(size);
		expect(await filesEqual(first, second)).toBe(true);
		expect(measured.bytes).toBe(2 * size);
		expect(measured.largestRead).toBeLessThanOrEqual(Math.min(64 * 1024, size + 1));
	},
);

it.each([false, true])(
	'reads past an initially empty size snapshot in bounded blocks (different: %s)',
	async different => {
		await pair(0);
		// Both file stats have completed before the first read. Grow each file once
		// and ensure both readers see the complete replacement contents.
		let growth: Promise<void> | undefined;
		measured.beforeRead = () => (growth ??= pair(128 * 1024, different ? 100000 : undefined));
		expect(await filesEqual(first, second)).toBe(!different);
		expect(measured.reads).toBeLessThan(12);
		expect(measured.closes).toBe(2);
	},
);

it.each([128 * 1024 + 1, 512 * 1024])('caps enlarged reads to the remaining %i-byte payload', async size => {
	await pair(size);
	expect(await filesEqual(first, second)).toBe(true);
	expect(measured.bytes).toBe(2 * size);
	expect(measured.largestRead).toBeLessThanOrEqual(size - 64 * 1024);
});

it.each([0, 64 * 1024 - 1])('stops on an early difference at byte %i without expanding reads', async difference => {
	await pair(4 * 1024 * 1024, difference);
	expect(await filesEqual(first, second)).toBe(false);
	expect(measured.bytes).toBe(2 * 64 * 1024);
	expect(measured.largestRead).toBe(64 * 1024);
});

it.each([64 * 1024, 64 * 1024 + 1024 * 1024 - 1, 64 * 1024 + 1024 * 1024, 3 * 1024 * 1024 + 16])(
	'detects differences across adaptive block boundaries at byte %i',
	async difference => {
		await pair(3 * 1024 * 1024 + 17, difference);
		expect(await filesEqual(first, second)).toBe(false);
		expect(measured.largestRead).toBeLessThanOrEqual(1024 * 1024);
	},
);

it.each([false, true])('handles short reads across enlarged blocks (different: %s)', async different => {
	await pair(2 * 1024 * 1024 + 19, different ? 1024 * 1024 + 7 : undefined);
	measured.readLimit = 8191;
	expect(await filesEqual(first, second)).toBe(!different);
	expect(measured.closes).toBe(2);
});

it('drains enlarged reads before closing on cancellation', async () => {
	await pair(8 * 1024 * 1024);
	measured.abortAfterLargeRead = new AbortController();
	await expect(filesEqual(first, second, measured.abortAfterLargeRead.signal)).rejects.toBeInstanceOf(CancelledError);
	expect(measured.bytes).toBeLessThanOrEqual(2 * (64 * 1024 + 1024 * 1024));
	expect(measured.closedDuringRead).toBe(false);
	expect(measured.closes).toBe(2);
});

it('closes both files after an enlarged read fails', async () => {
	await pair(2 * 1024 * 1024);
	measured.failLargeRead = true;
	await expect(filesEqual(first, second)).rejects.toThrow('synthetic read failure');
	expect(measured.closedDuringRead).toBe(false);
	expect(measured.closes).toBe(2);
});

it('detects a size mismatch before reading or allocating large read buffers', async () => {
	await pair(2 * 1024 * 1024);
	const handle = await open(second, 'r+');
	await handle.truncate(1024 * 1024);
	await handle.close();
	expect(await filesEqual(first, second)).toBe(false);
	expect(measured.reads).toBe(0);
});

it('limits an inspection to the captured bytes while both files grow and refuses the stale snapshot', async () => {
	await pair(513);
	const state = await captureCopyState(first, second);
	const grow = async () => {
		const extra = Buffer.alloc(2 * 1024 * 1024, 42);
		await Promise.all([appendFile(first, extra), appendFile(second, extra)]);
	};
	let growing: Promise<void> | undefined;
	measured.beforeRead = () => (growing ??= grow());
	await filesEqual(first, second, undefined, state);
	expect(measured.bytes).toBeLessThanOrEqual(513 * 2);
	expect(measured.closes).toBe(2);
	await expect(assertCopyState(first, second, state)).rejects.toThrow(/changed/u);
});

it('refuses to read a replaced file whose length happens to match the captured length', async () => {
	await pair(4096);
	const state = await captureCopyState(first, second);
	await rename(second, second + '.old');
	await writeFile(second, Buffer.alloc(4096, 13));
	await expect(filesEqual(first, second, undefined, state)).rejects.toThrow(/changed/u);
	expect(measured.bytes).toBe(0);
	expect(measured.closes).toBe(2);
});
