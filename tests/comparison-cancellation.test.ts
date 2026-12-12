import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {filesEqual} from '../src/core/filesystem.js';
import {createSandbox, FakeUi} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const measured = vi.hoisted(() => ({
	controller: undefined as AbortController | undefined,
	bytes: 0,
	opens: 0,
	closes: 0,
	inFlight: 0,
	closedDuringRead: false,
	readLimit: 64 * 1024,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			if (measured.controller !== undefined) measured.opens++;
			const handle = await actual.open(...args);
			if (measured.controller === undefined) return handle;
			const read = handle.read.bind(handle);
			const close = handle.close.bind(handle);
			handle.read = (async (...readArgs: Parameters<typeof read>) => {
				const [buffer, offset, length, position] = readArgs as unknown as [Buffer, number, number, number | null];
				measured.inFlight++;
				try {
					const result = await read(buffer, offset, Math.min(length, measured.readLimit), position);
					measured.bytes += result.bytesRead;
					measured.controller?.abort(new CancelledError());
					return result;
				} finally {
					measured.inFlight--;
				}
			}) as typeof handle.read;
			handle.close = async () => {
				if (measured.inFlight > 0) measured.closedDuringRead = true;
				await close();
				measured.closes++;
			};
			return handle;
		},
	};
});

afterEach(() => {
	measured.controller = undefined;
	measured.bytes = 0;
	measured.opens = 0;
	measured.closes = 0;
	measured.inFlight = 0;
	measured.closedDuringRead = false;
	measured.readLimit = 64 * 1024;
});

it('does not open files for an already cancelled comparison', async () => {
	measured.controller = new AbortController();
	measured.controller.abort(new CancelledError());
	await expect(filesEqual('missing-first', 'missing-second', measured.controller.signal)).rejects.toBeInstanceOf(
		CancelledError,
	);
	expect(measured.opens).toBe(0);
});

it.each([1024, 64 * 1024])('stops comparison after in-flight reads complete (read size: %i)', async readLimit => {
	const sandbox = await createSandbox();
	try {
		const first = path.join(sandbox.worktree, 'first');
		const second = path.join(sandbox.worktree, 'second');
		const payload = Buffer.alloc(1024 * 1024, 42);
		await writeFile(first, payload);
		await writeFile(second, payload);
		measured.controller = new AbortController();
		measured.readLimit = readLimit;
		await expect(filesEqual(first, second, measured.controller.signal)).rejects.toBeInstanceOf(CancelledError);
		expect(measured.bytes).toBeGreaterThan(0);
		expect(measured.bytes).toBeLessThanOrEqual(2 * readLimit);
		expect(measured.opens).toBe(2);
		expect(measured.closes).toBe(2);
		expect(measured.closedDuringRead).toBe(false);
	} finally {
		measured.controller = undefined;
		await sandbox.cleanup();
	}
});

it.each(syncCommands)('%s stops comparing a large payload promptly after cancellation', async command => {
	const sandbox = await createSandbox();
	try {
		const {project, library: stored} = await createProjectPair(sandbox, 'project', {commit: false});
		await registerProjects(sandbox, ['project']);
		const payload = Buffer.alloc(1024 * 1024, 42);
		const source = path.join(project, 'payload');
		const destination = path.join(stored, 'payload');
		await writeFile(source, payload);
		await writeFile(destination, payload);
		measured.controller = new AbortController();
		const ui = new FakeUi({confirm: [true], signal: measured.controller.signal});
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['payload']);
		await expect(operation).rejects.toBeInstanceOf(CancelledError);
		expect(measured.bytes).toBeGreaterThan(0);
		expect(measured.bytes).toBeLessThanOrEqual(2 * 64 * 1024);
		expect(measured.opens).toBe(2);
		expect(measured.closes).toBe(2);
		expect(measured.closedDuringRead).toBe(false);
		expect(ui.messagesOf('success')).toEqual([]);
		// Compare every byte natively; generic object equality enumerates a million
		// buffer entries and can dominate the cancellation test's deadline.
		expect((await readFile(source)).equals(payload)).toBe(true);
		expect((await readFile(destination)).equals(payload)).toBe(true);
	} finally {
		measured.controller = undefined;
		await sandbox.cleanup();
	}
});
