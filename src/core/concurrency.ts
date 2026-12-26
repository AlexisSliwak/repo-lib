/** Await a heterogeneous group without leaving started work running on error. */
export async function drainAll<T extends readonly unknown[]>(operations: {[K in keyof T]: Promise<T[K]>}): Promise<T> {
	const settled = await Promise.allSettled(operations);
	return settled.map(result => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	}) as unknown as T;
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
