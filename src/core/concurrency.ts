/** Await a heterogeneous group without leaving started work running on error. */
export async function drainAll<T extends readonly unknown[]>(operations: {[K in keyof T]: Promise<T[K]>}): Promise<T> {
	const settled = await Promise.allSettled(operations);
	return settled.map(result => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	}) as unknown as T;
}

/** Share a bounded number of slots across ordered batches. Hand off in arrival
 * order so an individual batch still starts its comparisons in input order. */
export function limitConcurrency(limit: number, signal?: AbortSignal) {
	if (!Number.isSafeInteger(limit) || limit <= 0)
		throw new RangeError('Concurrency limit must be a positive safe integer');
	const waiting: (() => void)[] = [];
	let free = limit;
	return async <T>(operation: () => Promise<T>) => {
		signal?.throwIfAborted();
		if (free) free--;
		else await new Promise<void>(ready => waiting.push(ready));
		try {
			signal?.throwIfAborted();
			return await operation();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else free++;
		}
	};
}

/** Keep input order, stop scheduling on failure, and drain work already started. */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	limit: number,
	operation: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new RangeError('Concurrency limit must be a positive safe integer');
	}
	signal?.throwIfAborted();
	const results: R[] = [];
	results.length = items.length;
	let next = 0;
	let failed = false;
	let failure: unknown;
	await Promise.all(
		Array.from({length: Math.min(limit, items.length)}, async () => {
			while (!failed && next < items.length) {
				try {
					signal?.throwIfAborted();
					const index = next++;
					results[index] = await operation(items[index]!, index);
				} catch (error) {
					if (!failed) failure = error;
					failed = true;
				}
			}
		}),
	);
	if (failed) throw failure;
	signal?.throwIfAborted();
	return results;
}

/** Visit a growing tree with one budget, however wide or deep it is. Each visit
 * returns its children. Failure stops scheduling and drains started visits. */
export async function visitConcurrent<T>(
	roots: readonly T[],
	limit: number,
	visit: (item: T) => Promise<readonly T[]>,
	signal?: AbortSignal,
): Promise<void> {
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new RangeError('Concurrency limit must be a positive safe integer');
	}
	signal?.throwIfAborted();
	if (!roots.length) return;
	// Newest first keeps the backlog near the depth of the tree, not its width.
	const queue = [...roots].reverse();
	let active = 0;
	let failed = false;
	let failure: unknown;
	await new Promise<void>(resolve => {
		const schedule = () => {
			while (!failed && active < limit && queue.length) {
				active++;
				void run(queue.pop()!);
			}
			if (!active) resolve();
		};
		const run = async (item: T) => {
			try {
				signal?.throwIfAborted();
				const children = await visit(item);
				for (let index = children.length - 1; index >= 0; index--) queue.push(children[index]!);
			} catch (error) {
				if (!failed) failure = error;
				failed = true;
			}
			active--;
			schedule();
		};
		schedule();
	});
	if (failed) throw failure;
	signal?.throwIfAborted();
}

/** Concurrent siblings can share a read, but the next request must see fresh state. */
export function sharePending<K, V>() {
	const pending = new Map<K, Promise<V>>();
	return (key: K, read: () => Promise<V>) => {
		let result = pending.get(key);
		if (!result) {
			result = read().finally(() => pending.delete(key));
			pending.set(key, result);
		}
		return result;
	};
}
