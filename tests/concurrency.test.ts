import {setImmediate} from 'node:timers/promises';
import {expect, it, vi} from 'vitest';
import {drainAll, limitConcurrency, mapConcurrent, visitConcurrent} from '../src/core/concurrency.js';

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

it('hands shared slots to waiting batches in order, including after failures', async () => {
	const limited = limitConcurrency(2);
	const gates = Array.from({length: 5}, deferred);
	const started: number[] = [];
	const jobs = gates.map(({promise}, i) =>
		limited(async () => {
			started.push(i);
			await promise;
			if (i === 1) throw new Error('read failed');
			return i;
		}),
	);
	expect(started).toEqual([0, 1]);
	gates[1]!.resolve();
	await expect(jobs[1]).rejects.toThrow('read failed');
	expect(started).toEqual([0, 1, 2]);
	gates[2]!.resolve();
	await jobs[2];
	expect(started).toEqual([0, 1, 2, 3]);
	gates[0]!.resolve();
	await jobs[0];
	expect(started).toEqual([0, 1, 2, 3, 4]);
	gates[4]!.resolve();
	gates[3]!.resolve();
	expect(await Promise.all(jobs.slice(3))).toEqual([3, 4]);
	await expect(limited(async () => 5)).resolves.toBe(5);
	expect(() => limitConcurrency(0)).toThrow(RangeError);
});

it('drains a shared slot without starting any queued or future work after cancellation', async () => {
	const controller = new AbortController();
	const limited = limitConcurrency(1, controller.signal);
	const gate = deferred();
	const queued = vi.fn(async () => 'unreachable');
	const first = limited(() => gate.promise);
	const waiting = [limited(queued), limited(queued)];
	const reason = new Error('stopped');
	controller.abort(reason);
	gate.resolve();
	await first;
	for (const job of [...waiting, limited(queued)]) await expect(job).rejects.toBe(reason);
	expect(queued).not.toHaveBeenCalled();
});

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

it('visits a tree of any width with one shared budget and stops at every leaf', async () => {
	const tree = new Map<string, string[]>([
		['root', Array.from({length: 40}, (_, i) => 'a' + i)],
		...Array.from({length: 40}, (_, i): [string, string[]] => ['a' + i, ['b' + i, 'c' + i]]),
	]);
	const visited: string[] = [];
	let active = 0;
	let peak = 0;
	let peakBelowRoot = 0;
	await visitConcurrent(['root'], 6, async name => {
		peak = Math.max(peak, ++active);
		if (/^[bc]/u.test(name)) peakBelowRoot = Math.max(peakBelowRoot, active);
		await setImmediate();
		visited.push(name);
		active--;
		return tree.get(name) ?? [];
	});
	expect(new Set(visited).size).toBe(121);
	expect(visited).toHaveLength(121);
	expect(peak).toBe(6);
	expect(peakBelowRoot).toBe(6);
});

it.each(['failure', 'cancellation'])('drains a tree visit and schedules no children after %s', async kind => {
	const controller = new AbortController();
	const reason = new Error('Stopped');
	const gate = deferred();
	const finished: string[] = [];
	const started: string[] = [];
	const result = visitConcurrent(
		['stop', 'slow', 'queued'],
		2,
		async name => {
			started.push(name);
			if (name === 'stop') {
				// Let the second slot start before stopping.
				await Promise.resolve();
				if (kind === 'failure') throw reason;
				controller.abort(reason);
				return ['child'];
			}
			await gate.promise;
			finished.push(name);
			return ['late child'];
		},
		controller.signal,
	);
	let settled = false;
	const outcome = result.catch(error => error).finally(() => (settled = true));
	await setImmediate();
	expect(settled).toBe(false);
	gate.resolve();
	expect(await outcome).toBe(reason);
	expect(finished).toEqual(['slow']);
	expect(started).toEqual(['stop', 'slow']);
});

it('accepts an empty tree and rejects an invalid budget', async () => {
	const visit = vi.fn(async () => []);
	await visitConcurrent([], 2, visit);
	for (const limit of [0, -1, 1.5, Infinity])
		await expect(visitConcurrent(['item'], limit, visit)).rejects.toThrow(RangeError);
	expect(visit).not.toHaveBeenCalled();
});
