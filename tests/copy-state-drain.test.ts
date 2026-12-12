import {expect, it, vi} from 'vitest';
import {captureCopyState} from '../src/core/filesystem.js';

const state = vi.hoisted(() => ({
	finish: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (target: unknown, ...args: unknown[]) => {
			if (target === 'failed-source') throw new Error('inspection failed');
			if (target === 'pending-destination') {
				await new Promise<void>(resolve => {
					state.finish = resolve;
				});
				throw Object.assign(new Error('missing'), {code: 'ENOENT'});
			}
			return Reflect.apply(actual.lstat, actual, [target, ...args]);
		},
	};
});

it('waits for a pending destination inspection before reporting a failed source inspection', async () => {
	let settled = false;
	const operation = captureCopyState('failed-source', 'pending-destination');
	const observed = operation.catch(error => {
		settled = true;
		expect(error).toMatchObject({message: 'inspection failed'});
	});
	try {
		// Let both fileState rejections/continuations reach the grouping promise.
		for (let turn = 0; turn < 8; turn++) await Promise.resolve();
		expect(state.finish).toBeTypeOf('function');
		expect(settled).toBe(false);
	} finally {
		state.finish?.();
		state.finish = undefined;
		await observed;
	}
	expect(settled).toBe(true);
});
