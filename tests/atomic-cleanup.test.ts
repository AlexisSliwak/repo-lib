import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {replaceFileAtomic} from '../src/core/atomic-file.js';
import {workflowFailure} from '../desktop/workflow-failure.js';
import {CancelledError} from '../src/core/errors.js';
import {createSandbox, type Sandbox} from './helpers.js';

const failure = vi.hoisted(() => ({cleanup: false, rename: false, cleanupCalls: 0}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		rm: async (...args: Parameters<typeof actual.rm>) => {
			if (path.basename(String(args[0])).startsWith('.repo-lib-')) {
				failure.cleanupCalls++;
				if (failure.cleanup) throw Object.assign(new Error('cleanup denied'), {code: 'EPERM'});
			}
			return actual.rm(...args);
		},
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (failure.rename) throw new Error('replacement denied');
			return actual.rename(...args);
		},
	};
});

describe('atomic staging cleanup diagnostics', () => {
	let sandbox: Sandbox;
	beforeEach(async () => {
		sandbox = await createSandbox();
		await mkdir(sandbox.library);
		failure.cleanupCalls = 0;
	});
	afterEach(async () => {
		failure.cleanup = false;
		failure.rename = false;
		await sandbox.cleanup();
	});

	it('reports a completed creation and a surviving temporary name if unlink fails', async () => {
		const destination = path.join(sandbox.library, 'new-file');
		failure.cleanup = true;
		await expect(
			replaceFileAtomic(destination, file => writeFile(file, 'private staging bytes'), 'create'),
		).rejects.toThrow(/Already restored.*Temporary file cleanup.*cleanup denied/);
		expect(await readFile(destination, 'utf8')).toBe('private staging bytes');
		expect(failure.cleanupCalls).toBe(1);
	});

	it.each(['stage', 'rename', 'cancel'])(
		'reports surviving staging after %s and cleanup fail, preserving the primary status',
		async phase => {
			const destination = path.join(sandbox.library, 'payload');
			await writeFile(destination, 'original');
			failure.cleanup = true;
			failure.rename = phase === 'rename';
			const primary = phase === 'cancel' ? new CancelledError('operation cancelled') : new Error('staging failed');
			let temporary = '';
			const error: unknown = await replaceFileAtomic(destination, async target => {
				temporary = target;
				await writeFile(target, 'private staging bytes');
				if (phase !== 'rename') throw primary;
			}).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(temporary);
			expect((error as Error).message).toContain('cleanup denied');
			expect((error as Error).message).toContain(phase === 'rename' ? 'replacement denied' : primary.message);
			expect((error as Error).message).not.toContain('private staging bytes');
			if (phase !== 'rename') expect((error as Error).cause).toBe(primary);
			expect(workflowFailure(error, new AbortController().signal)).toMatchObject({
				status: phase === 'cancel' ? 'cancelled' : 'failed',
				reason: 'partial output',
			});
			expect(await readFile(destination, 'utf8')).toBe('original');
			expect(await readFile(temporary, 'utf8')).toBe('private staging bytes');
		},
	);

	it('preserves the original error object when cleanup succeeds', async () => {
		const primary = new CancelledError();
		await expect(
			replaceFileAtomic(path.join(sandbox.library, 'payload'), async temporary => {
				await writeFile(temporary, 'partial');
				throw primary;
			}),
		).rejects.toBe(primary);
		expect(await readdir(sandbox.library)).toEqual([]);
	});

	it('does not clean a staging path after successful rename consumed it', async () => {
		failure.cleanup = true;
		const destination = path.join(sandbox.library, 'payload');
		await replaceFileAtomic(destination, async temporary => {
			await writeFile(temporary, 'complete');
		});
		expect(await readFile(destination, 'utf8')).toBe('complete');
		expect(failure.cleanupCalls).toBe(0);
	});
});
