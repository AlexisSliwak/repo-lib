import {createHash} from 'node:crypto';
import {drainAll} from './concurrency.js';
import {libraryRead, type FileState} from './vault-io.js';

export type LinkChange = 'local' | 'incoming' | 'conflict' | 'unknown' | 'match';

// A match can be remembered without writing either file. An absent checkout
// is always a restore candidate, never an instruction to delete a saved copy.
export function linkChange(saved: string, local: string | null, lastMatch?: string): LinkChange | undefined {
	if (local === null) return 'incoming';
	if (saved === local) return saved === lastMatch ? undefined : 'match';
	if (lastMatch === undefined) return 'unknown';
	if (saved === lastMatch) return 'local';
	if (local === lastMatch) return 'incoming';
	return 'conflict';
}

export async function fileDigest(file: string, state?: FileState, signal?: AbortSignal) {
	const hash = createHash('sha256');
	for await (const bytes of libraryRead(file, signal, state)) {
		hash.update(bytes);
		bytes.fill(0);
	}
	return hash.digest('hex');
}

export async function compareLinked(
	saved: string,
	savedState: FileState,
	local: string,
	localState: FileState,
	lastMatch: string | undefined,
	signal?: AbortSignal,
) {
	const [stored, checkout] = await drainAll([
		fileDigest(saved, savedState, signal),
		fileDigest(local, localState, signal),
	]);
	return {change: linkChange(stored, checkout, lastMatch), localDigest: checkout};
}
