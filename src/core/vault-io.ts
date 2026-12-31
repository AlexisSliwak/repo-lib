import {constants, type BigIntStats} from 'node:fs';
import {lstat, mkdir, open, readdir, realpath, rm, rmdir, type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import {RepoLibError} from './errors.js';
import {hasWindowsStreamPath, isWellFormedUnicode, payloadPathIdentity} from './path-policy.js';
import {vaultFiles} from './vault-context.js';

/** The active transaction presents native absolute paths. A write publishes only
 * after consuming the entire input, including its final validation after EOF. */
export interface VaultFiles {
	readonly root: string;
	readonly rootIdentity?: string;
	stat(target: string): {directory: boolean; size: bigint; ino: bigint; revision: bigint} | undefined;
	children(target: string): {name: string; directory: boolean}[];
	canonical(target: string): string;
	mkdir(target: string, recursive: boolean): void;
	read(target: string): AsyncIterable<Buffer>;
	write(target: string, bytes: AsyncIterable<Uint8Array>, exclusive: boolean): Promise<void>;
	remove(target: string, directory: boolean): void;
}

export type FileState = Pick<BigIntStats, 'dev' | 'ino' | 'mode' | 'size' | 'mtimeNs' | 'ctimeNs'>;

export function sameFileState(previous: FileState | null, current: FileState | null): boolean {
	return previous === null || current === null
		? previous === current
		: (['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const).every(key => previous[key] === current[key]);
}

export function isVaultRoot(target: string, vault = vaultFiles(target)) {
	return vault !== undefined && payloadPathIdentity(target) === payloadPathIdentity(vault.root);
}

// Some Windows runtimes omit the volume ID on path lookups but return it
// for open handles. Recover it from the checked parent without opening a
// payload, credential or SQLite file just to identify it.
export async function nativeFileStat(target: string, observed?: BigIntStats) {
	const entry = observed ?? (await lstat(target, {bigint: true}));
	if (process.platform !== 'win32' || entry.dev !== 0n || !entry.isFile()) return entry;
	const parent = path.dirname(target);
	const changed = () =>
		new RepoLibError('Could not verify the file and its volume. Check the folder and review again.');
	try {
		const before = await lstat(parent, {bigint: true});
		if (!before.isDirectory() || before.isSymbolicLink()) throw changed();
		await using directory = await open(parent, readFlags);
		const volume = await directory.stat({bigint: true});
		if (!volume.isDirectory() || !volume.dev || volume.ino !== before.ino || (before.dev && before.dev !== volume.dev))
			throw changed();
		const current = await lstat(target, {bigint: true});
		const after = await lstat(parent, {bigint: true});
		if (
			!after.isDirectory() ||
			after.isSymbolicLink() ||
			after.ino !== before.ino ||
			after.dev !== before.dev ||
			!current.isFile() ||
			current.nlink !== entry.nlink ||
			!sameFileState(entry, current)
		)
			throw changed();
		current.dev = volume.dev;
		return current;
	} catch {
		// A missing parent during the recheck cannot mean an absent destination.
		throw changed();
	}
}

// The mount itself is real. Keep native identity, link and Git checks at that boundary.
export async function libraryStat(target: string) {
	const vault = vaultFiles(target);
	if (!vault || isVaultRoot(target, vault)) return nativeFileStat(target);
	const entry = vault.stat(target);
	if (!entry) return;
	const {directory, size, ino, revision} = entry;
	return {
		dev: -1n,
		ino,
		size,
		nlink: 1n,
		mode: directory ? 0o40700n : 0o100600n,
		mtimeNs: revision,
		ctimeNs: revision,
		isDirectory: () => directory,
		isFile: () => !directory,
		isSymbolicLink: () => false,
	};
}

export async function libraryRealpath(target: string): Promise<string> {
	const vault = vaultFiles(target);
	return vault && !isVaultRoot(target, vault) ? vault.canonical(target) : realpath(target);
}

export async function libraryMkdir(target: string, options: {recursive?: boolean; mode?: number} = {}) {
	const vault = vaultFiles(target);
	if (vault) vault.mkdir(target, options.recursive ?? false);
	else await mkdir(target, options);
}

export async function libraryRemove(target: string, force = false) {
	const vault = vaultFiles(target);
	if (vault) vault.remove(target, false);
	else await rm(target, {force});
}

export async function libraryRmdir(target: string) {
	const vault = vaultFiles(target);
	if (vault) vault.remove(target, true);
	else await rmdir(target);
}

export async function libraryEntries(target: string) {
	const vault = vaultFiles(target);
	if (!vault) return readdir(target, {withFileTypes: true, encoding: 'buffer'});
	return vault.children(target).map(({name, directory}) => {
		if (
			!name ||
			name === '.' ||
			name === '..' ||
			name.includes('\0') ||
			!isWellFormedUnicode(name) ||
			path.basename(name) !== name ||
			hasWindowsStreamPath(path.join(target, name))
		)
			throw new RepoLibError('Invalid filename in encrypted storage.');
		return {
			name: Buffer.from(name),
			isDirectory: () => directory,
			isFile: () => !directory,
			isSymbolicLink: () => false,
		};
	});
}

export const readFlags =
	process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** A short native read is not necessarily EOF. */
export async function readBlock(
	handle: FileHandle,
	buffer: Buffer,
	signal?: AbortSignal,
	length = buffer.length,
): Promise<number> {
	let offset = 0;
	while (offset < length) {
		signal?.throwIfAborted();
		const {bytesRead} = await handle.read(buffer, offset, length - offset, null);
		signal?.throwIfAborted();
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	return offset;
}

async function* readNative(handle: FileHandle, size: bigint, signal?: AbortSignal) {
	let remaining = size;
	for (;;) {
		signal?.throwIfAborted();
		const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Number(remaining + 1n)));
		const bytesRead = await readBlock(handle, buffer, signal);
		if (!bytesRead) return;
		remaining -= BigInt(bytesRead);
		yield buffer.subarray(0, bytesRead);
		if (bytesRead < buffer.length) return;
	}
}

/** Check the open native file or the logical revision before and after streaming.
 * Even an empty encrypted file must reach authenticated EOF. */
export async function* libraryRead(target: string, signal?: AbortSignal, expected?: FileState) {
	signal?.throwIfAborted();
	const source = vaultFiles(target) ?? (await open(target, readFlags));
	const changed = () => new RepoLibError('File changed while reading the saved copy.');
	try {
		const check = async (snapshot?: FileState) => {
			const state = 'root' in source ? await libraryStat(target) : await source.stat({bigint: true});
			if (!state?.isFile() || (snapshot && !sameFileState(snapshot, state))) throw changed();
			return state;
		};
		const state = await check(expected);
		const chunks = 'root' in source ? source.read(target) : readNative(source, state.size, signal);
		let nextYield = 0;
		let count = 0n;
		for await (const chunk of chunks) {
			signal?.throwIfAborted();
			count += BigInt(chunk.length);
			if (count > state.size) throw changed();
			if (chunk.length) yield chunk;
			// SQLite-to-SQLite transfers can run entirely in microtasks. Service queued
			// cancellation and lock events before reading another authenticated chunk.
			if ('root' in source && count < state.size && performance.now() >= nextYield) {
				await new Promise<void>(resolve => setImmediate(resolve));
				signal?.throwIfAborted();
				nextYield = performance.now() + 20;
			}
		}
		signal?.throwIfAborted();
		if (count !== state.size) throw changed();
		await check(state);
		signal?.throwIfAborted();
	} finally {
		if (!('root' in source)) await source.close();
	}
}
