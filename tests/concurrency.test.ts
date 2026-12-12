import {expect, it} from 'vitest';
import {drainAll, mapConcurrent} from '../src/core/concurrency.js';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => {
		resolve = done;
	});
	return {promise, resolve};
}

it('drains heterogeneous groups without changing value order', async () => {
	expect(await drainAll([Promise.resolve(7), Promise.resolve('done')] as const)).toEqual([7, 'done']);
	expect(await drainAll([])).toEqual([]);
});

it.each([new Error('failed'), undefined])(
	'waits for every sibling before reporting group failure (%s)',
	async failure => {
		const gate = deferred();
		let settled = false;
		const result = drainAll([Promise.reject(failure), gate.promise] as const);
		const observed = result.catch(error => {
			settled = true;
			expect(error).toBe(failure);
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(settled).toBe(false);
		gate.resolve();
		await observed;
		expect(settled).toBe(true);
	},
);

it('preserves input order with bounded work completing out of order', async () => {
	const gates = Array.from({length: 4}, deferred);
	const started: number[] = [];
	const result = mapConcurrent([0, 1, 2, 3], 2, async (item, index) => {
		started.push(index);
		await gates[index]!.promise;
		return item * 10;
	});
	expect(started).toEqual([0, 1]);
	gates[1]!.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(started).toEqual([0, 1, 2]);
	gates[2]!.resolve();
	gates[3]!.resolve();
	gates[0]!.resolve();
	expect(await result).toEqual([0, 10, 20, 30]);
});

it.each([new Error('failed'), undefined])(
	'stops scheduling after failure and drains in-flight operations (%s)',
	async failure => {
		const gate = deferred();
		const started: number[] = [];
		let settled = false;
		const result = mapConcurrent([0, 1, 2, 3], 2, async item => {
			started.push(item);
			if (item === 0) throw failure;
			await gate.promise;
			return item;
		});
		const observed = result.then(
			() => {
				settled = true;
			},
			error => {
				settled = true;
				expect(error).toBe(failure);
			},
		);
		await Promise.resolve();
		await Promise.resolve();
		expect(started).toEqual([0, 1]);
		expect(settled).toBe(false);
		gate.resolve();
		await observed;
		expect(started).toEqual([0, 1]);
	},
);

it('stops scheduling when cancelled and drains already-started operations', async () => {
	const controller = new AbortController();
	const gate = deferred();
	const started: number[] = [];
	const reason = new Error('cancelled');
	const result = mapConcurrent(
		[0, 1, 2],
		2,
		async item => {
			started.push(item);
			await gate.promise;
			return item;
		},
		controller.signal,
	);
	controller.abort(reason);
	gate.resolve();
	await expect(result).rejects.toBe(reason);
	expect(started).toEqual([0, 1]);
});

it('rejects cancellation even when the last operation completes or the input is empty', async () => {
	const controller = new AbortController();
	const reason = new Error('cancelled');
	await expect(
		mapConcurrent(
			[1],
			1,
			async item => {
				controller.abort(reason);
				return item;
			},
			controller.signal,
		),
	).rejects.toBe(reason);
	await expect(mapConcurrent([], 1, async item => item, controller.signal)).rejects.toBe(reason);
	let called = false;
	await expect(
		mapConcurrent(
			[1],
			1,
			async item => {
				called = true;
				return item;
			},
			controller.signal,
		),
	).rejects.toBe(reason);
	expect(called).toBe(false);
});

it('accepts empty input without invoking the operation', async () => {
	expect(
		await mapConcurrent([], 4, async () => {
			throw new Error('unexpected work');
		}),
	).toEqual([]);
});

it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid concurrency %s', async limit => {
	await expect(mapConcurrent([], limit, async item => item)).rejects.toThrow(RangeError);
});
