import {mkdir, open, readFile, readdir, rename, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {
	assertSafePath,
	captureCopyState,
	copyFileAtomic,
	filesEqual,
	getPathType,
	maxReviewBytes,
	planTrackedLibraryCleanup,
	readCapturedBytes,
	removeTrackedLibraryPaths,
	walkRegularFiles,
} from '../src/core/filesystem.js';
import {readRemoteMarker, writeRemoteMarker} from '../src/core/markers.js';
import {isPathInside} from '../src/core/path-policy.js';
import {applyProfileSwitch, inspectProfileFile, writeProfileFile} from '../src/core/profile-files.js';
import {resolvePathInProject} from '../src/core/projects.js';
import {libraryEntries, libraryMkdir, libraryRealpath, type VaultFiles} from '../src/core/vault-io.js';
import {createSandbox, linkDirectory} from './helpers.js';

const mounts = vi.hoisted(() => new Map<string, VaultFiles>());
vi.mock('../src/core/vault-context.js', async importOriginal => ({
	...(await importOriginal<typeof import('../src/core/vault-context.js')>()),
	vaultFiles: (target: string) => [...mounts.values()].find(store => isPathInside(store.root, target)),
}));
afterEach(() => {
	mounts.clear();
	vi.restoreAllMocks();
});

it('matches the native volume and inode of a reviewed file and rejects a different volume', async () => {
	await using box = await createSandbox();
	const target = path.join(box.root, 'review.txt');
	await writeFile(target, 'synthetic bytes');
	const {source} = await captureCopyState(target, path.join(box.root, 'absent'));
	await using handle = await open(target, 'r');
	const actual = await handle.stat({bigint: true});
	expect(source.dev).toBe(actual.dev);
	expect(source.ino).toBe(actual.ino);
	expect(String(await readCapturedBytes(target, source))).toBe('synthetic bytes');
	await expect(readCapturedBytes(target, {...source, dev: actual.dev + 1n})).rejects.toThrow(/changed during review/i);
});

// Model logical revisions and publication at EOF, independently of the database implementation.
async function mount(root: string) {
	await mkdir(root);
	await writeFile(path.join(root, 'vault.db'), 'opaque');
	let revision = 0n;
	const entries = new Map<string, {revision: bigint; bytes: Buffer | undefined}>();
	const put = (target: string, bytes?: Buffer) => entries.set(target, {revision: ++revision, bytes});
	put(root);
	const missing = () => Object.assign(new Error('Missing entry'), {code: 'ENOENT'});
	const store: VaultFiles = {
		root,
		stat(target) {
			const entry = entries.get(target);
			if (entry)
				return {directory: !entry.bytes, size: BigInt(entry.bytes?.length ?? 0), ino: 1n, revision: entry.revision};
			return undefined;
		},
		children(target) {
			if (!entries.has(target)) throw missing();
			return [...entries]
				.filter(([file]) => path.dirname(file) === target)
				.map(([file, entry]) => ({name: path.basename(file), directory: !entry.bytes}));
		},
		canonical(target) {
			if (!entries.has(target)) throw missing();
			return target;
		},
		mkdir(target, recursive) {
			if (entries.has(target)) return;
			if (recursive && isPathInside(root, path.dirname(target))) store.mkdir(path.dirname(target), true);
			put(target);
		},
		async *read(target) {
			const value = entries.get(target)?.bytes;
			if (!value) throw missing();
			for (let i = 0; i < value.length; i += 65533) yield value.subarray(i, i + 65533);
		},
		async write(target, bytes, exclusive) {
			const chunks = [];
			for await (const chunk of bytes) chunks.push(chunk);
			if (exclusive && entries.has(target)) throw Object.assign(new Error('Exists'), {code: 'EEXIST'});
			put(target, Buffer.concat(chunks));
		},
		remove(target, directory) {
			if (directory && store.children(target).length) throw Object.assign(new Error('Not empty'), {code: 'ENOTEMPTY'});
			if (!entries.delete(target)) throw missing();
		},
	};
	mounts.set(root, store);
	return {store, put, bytes: (file: string) => entries.get(file)?.bytes};
}

it.each([0, 12, maxReviewBytes, maxReviewBytes * 2 + 1])(
	'round trips %i bytes without writing plaintext to the physical library',
	async size => {
		await using box = await createSandbox();
		await mount(box.library);
		const value = Buffer.alloc(size, 37);
		const local = path.join(box.worktree, 'private');
		const saved = path.join(box.library, 'local', 'nested', '私密');
		await writeFile(local, value);
		await copyFileAtomic(local, saved, box.library, undefined, box.worktree, {libraryRoot: box.library});
		expect(await filesEqual(saved, local)).toBe(true);
		expect(await filesEqual(local, saved)).toBe(true);
		const snapshot = await captureCopyState(saved, local);
		if (size <= maxReviewBytes) expect((await readCapturedBytes(saved, snapshot.source)).equals(value)).toBe(true);
		else await expect(readCapturedBytes(saved, snapshot.source)).rejects.toThrow(/preview limit/);
		await writeFile(local, Buffer.alloc(size || 1, 43));
		expect(await filesEqual(local, saved)).toBe(false);
		await copyFileAtomic(saved, local, box.worktree, undefined, box.library, {libraryRoot: box.library});
		expect((await readFile(local)).equals(value)).toBe(true);
		if (process.platform !== 'win32') expect((await stat(local)).mode & 0o077).toBe(0);
		expect((await walkRegularFiles(box.library)).files).toEqual(['local/nested/私密']);
		expect(await readdir(box.library)).toEqual(['vault.db']);
		expect(await readdir(box.worktree)).toEqual(['private']);
	},
);

it('keeps markers exclusive and outside payload at the logical root', async () => {
	await using box = await createSandbox();
	const {store} = await mount(box.library);
	const address = 'https://example.invalid/one';
	const other = 'https://example.invalid/two';
	expect(await readRemoteMarker(box.library)).toBeUndefined();
	await writeRemoteMarker(box.library, address, {exclusive: true});
	await expect(writeRemoteMarker(box.library, other, {exclusive: true})).rejects.toMatchObject({code: 'EEXIST'});
	await expect(
		writeRemoteMarker(box.library, other, {
			beforeReplace: async () => {
				throw new Error('stale');
			},
		}),
	).rejects.toThrow('stale');
	expect(await readRemoteMarker(box.library)).toBe(address);
	await writeRemoteMarker(box.library, other);
	expect(await readRemoteMarker(box.library)).toBe(other);
	expect(await walkRegularFiles(box.library)).toEqual({
		files: [],
		skipped: [{relativePath: 'remote-repo.txt', reason: 'reserved'}],
	});
	expect(await readdir(box.library)).toEqual(['vault.db']);
	// Missing encrypted content behind a present marker must not turn a remote into a local project.
	store.read = () => {
		throw Object.assign(new Error('Missing marker bytes'), {code: 'ENOENT'});
	};
	await expect(readRemoteMarker(box.library)).rejects.toThrow('Missing marker bytes');
});

it('checks both physical vault roots when a backup changes during a logical transfer', async () => {
	await using box = await createSandbox();
	const copy = path.join(box.root, 'backup');
	const source = await mount(box.library);
	const destination = await mount(copy);
	const saved = path.join(box.library, 'private');
	const target = path.join(copy, 'private');
	source.put(saved, Buffer.from('approved'));
	await copyFileAtomic(saved, target, copy);
	expect(await filesEqual(saved, target)).toBe(true);
	source.put(saved, Buffer.from('updated'));
	source.store.read = async function* () {
		yield Buffer.from('updated');
		await mkdir(path.join(copy, '.git'));
	};
	await expect(copyFileAtomic(saved, target, copy)).rejects.toThrow(/Git metadata/);
	expect(destination.bytes(target)?.toString()).toBe('approved');
	expect(await readdir(box.library)).toEqual(['vault.db']);
	expect((await readdir(copy)).sort()).toEqual(['.git', 'vault.db']);
});

it('recovers the worktree from the encrypted original when the profile selection fails', async () => {
	await using box = await createSandbox();
	const {put} = await mount(box.library);
	const root = path.join(box.library, '.repo-lib-profiles', 'profile');
	await libraryMkdir(root, {recursive: true});
	const file = 'settings';
	const target = path.join(box.worktree, file);
	await writeFile(target, 'old');
	put(path.join(root, file), Buffer.from('new'));
	put(path.join(box.library, file), Buffer.from('old'));
	const change = {
		before: await inspectProfileFile(box.worktree, file),
		previous: await inspectProfileFile(box.library, file),
		after: await inspectProfileFile(root, file),
	};
	await expect(
		applyProfileSwitch(
			box.library,
			[change],
			async () => {},
			async () => {
				expect(await readFile(target, 'utf8')).toBe('new');
				throw new Error('Selection failed');
			},
		),
	).rejects.toThrow('Selection failed');
	expect(await readFile(target, 'utf8')).toBe('old');
	expect(await readdir(box.library)).toEqual(['vault.db']);
});

it('isolates profile writes and prunes only approved tracked copies and empty parents', async () => {
	await using box = await createSandbox();
	const {put} = await mount(box.library);
	const root = path.join(box.library, '.repo-lib-profiles', 'profile');
	await libraryMkdir(root, {recursive: true});
	const shared = path.join(box.library, 'shared');
	put(shared, Buffer.from('old'));
	const first = await inspectProfileFile(box.library, 'shared');
	await writeProfileFile(box.library, await inspectProfileFile(root, 'dir/shared'), first);
	const own = path.join(root, 'dir', 'shared');
	expect(await filesEqual(shared, own)).toBe(true);
	const tracked = new Set(['dir/shared']);
	const plan = await planTrackedLibraryCleanup(root, tracked, [], box.worktree);
	put(own, Buffer.from('new'));
	await expect(removeTrackedLibraryPaths(root, tracked, [], box.worktree, undefined, plan.files)).rejects.toThrow(
		/changed/,
	);
	expect(await getPathType(own)).toBe('file');
	const current = await planTrackedLibraryCleanup(root, tracked, [], box.worktree);
	expect((await removeTrackedLibraryPaths(root, tracked, [], box.worktree, undefined, current.files)).removed).toEqual([
		'dir/shared',
	]);
	expect(await getPathType(path.dirname(own))).toBe('missing');
	expect(await getPathType(shared)).toBe('file');
	await writeProfileFile(box.library, first);
	expect(await getPathType(shared)).toBe('missing');
	expect(await readdir(box.library)).toEqual(['vault.db']);
});

it.each(['corrupt empty', 'corrupt tail', 'long', 'short', 'abort', 'source edit', 'local edit'])(
	'preserves the worktree and cleans staging on %s',
	async fault => {
		await using box = await createSandbox();
		const {store, put} = await mount(box.library);
		const local = path.join(box.worktree, 'file');
		const saved = path.join(box.library, 'file');
		const abort = new AbortController();
		await writeFile(local, 'keep');
		put(saved, Buffer.from(fault === 'corrupt empty' ? '' : 'stored'));
		const snapshot = await captureCopyState(saved, local);
		store.read = async function* () {
			if (fault !== 'corrupt empty')
				yield Buffer.from(fault === 'long' ? 'too long' : fault === 'short' ? 's' : 'stored');
			if (fault.startsWith('corrupt')) throw new Error('Authentication failed');
			if (fault === 'abort') abort.abort();
			if (fault === 'source edit') put(saved, Buffer.from('edited'));
			if (fault === 'local edit') await writeFile(local, 'changed');
		};
		await expect(
			copyFileAtomic(saved, local, box.worktree, snapshot, box.library, {
				signal: abort.signal,
				libraryRoot: box.library,
			}),
		).rejects.toThrow();
		expect(await readFile(local, 'utf8')).toBe(fault === 'local edit' ? 'changed' : 'keep');
		expect(await readdir(box.worktree)).toEqual(['file']);
	},
);

it.each(['source', 'destination', 'root', 'abort'])('rejects a %s change while storing', async change => {
	await using box = await createSandbox();
	const {store, put, bytes} = await mount(box.library);
	const local = path.join(box.worktree, 'file');
	const saved = path.join(box.library, 'file');
	const abort = new AbortController();
	await writeFile(local, 'private');
	put(saved, Buffer.from('old'));
	const write = store.write;
	store.write = (target, source, exclusive) => {
		async function* interrupt() {
			for await (const chunk of source) {
				yield chunk;
				if (change === 'source') await writeFile(local, 'modified');
				if (change === 'destination') put(saved, Buffer.from('new'));
				if (change === 'root') await mkdir(path.join(box.library, '.git'));
				if (change === 'abort') abort.abort();
			}
		}
		return write(target, interrupt(), exclusive);
	};
	await expect(
		copyFileAtomic(local, saved, box.library, undefined, box.worktree, {
			signal: abort.signal,
			libraryRoot: box.library,
		}),
	).rejects.toThrow();
	expect(bytes(saved)?.toString()).toBe(change === 'destination' ? 'new' : 'old');
});

it('verifies empty and differing reads through authenticated EOF before returning a result', async () => {
	await using box = await createSandbox();
	const {store, put} = await mount(box.library);
	const saved = path.join(box.library, 'file');
	const local = path.join(box.worktree, 'file');
	for (const contents of ['', 'secret']) {
		await writeFile(local, 'x'.repeat(contents.length));
		put(saved, Buffer.from(contents));
		const snapshot = await captureCopyState(saved, local);
		store.read = async function* () {
			yield Buffer.from(contents);
			throw new Error('Authentication failed');
		};
		await expect(filesEqual(local, saved)).rejects.toThrow('Authentication failed');
		await expect(readCapturedBytes(saved, snapshot.source)).rejects.toThrow('Authentication failed');
		put(saved, Buffer.from(contents));
		await expect(filesEqual(saved, local, undefined, snapshot)).rejects.toThrow(/changed/);
	}
});

it('keeps native root identity and rejects corrupt logical paths and physical redirects', async () => {
	await using box = await createSandbox();
	const {store} = await mount(box.library);
	const child = path.join(box.library, 'project');
	await libraryMkdir(child);
	expect(await libraryRealpath(child)).toBe(child);
	const missing = path.join(child, 'new');
	expect(
		await resolvePathInProject(
			missing,
			{
				libraryPath: child,
				worktreePath: box.worktree,
				relativePath: 'project',
			},
			{space: 'library'},
		),
	).toBe(missing);
	store.children = () => [{name: '../bad', directory: false}];
	await expect(libraryEntries(child)).rejects.toThrow(/Invalid filename/);
	await rename(box.library, box.library + '-old');
	await linkDirectory(box.worktree, box.library);
	await expect(assertSafePath(box.library, child)).rejects.toThrow(/link|junction/);
});
