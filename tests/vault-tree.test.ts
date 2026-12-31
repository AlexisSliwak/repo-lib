import path from 'node:path';
import {expect, it} from 'vitest';
import {PROFILE_DIRECTORY, REMOTE_REPO_FILE, VAULT_DIRECTORY} from '../src/core/path-policy.js';
import {vaultId} from '../src/core/vault-keyring.js';
import {VaultTree, type BlobRef} from '../src/core/vault-tree.js';

// No disk or credentials. Retiring a still-referenced blob makes its next read fail.
const base = path.resolve('synthetic-vault-tree');
const library = path.join(base, 'library');
const target = path.join(library, 'app', 'local.env');
const id = 'a'.repeat(32);
const work = path.join(base, 'work');
class Storage {
	readonly root = library;
	readonly blobs = new Map<string, Buffer>();
	writing = true;
	requireWriter() {
		if (!this.writing) throw new Error('No transaction');
	}
	async *get(blob: BlobRef) {
		const value = this.blobs.get(blob.id);
		if (!value) throw new Error('Missing blob');
		yield value;
	}
	async put(bytes: AsyncIterable<Uint8Array>) {
		const chunks = [];
		for await (const chunk of bytes) chunks.push(chunk);
		const value = Buffer.concat(chunks);
		const blob = {id: vaultId(), size: value.length, parts: 1};
		this.blobs.set(blob.id, value);
		return blob;
	}
	retire(blob: BlobRef) {
		if (!this.blobs.delete(blob.id)) throw new Error('Blob already retired');
	}
}

function enroll(tree: VaultTree, name: string) {
	const worktree = path.join(base, name);
	const member = tree.enroll(worktree);
	return (view = tree) => view.bind({id, member}, worktree);
}

async function* source(value: string, duringCopy?: () => void) {
	yield Buffer.from(value);
	duringCopy?.();
}
async function read(tree: VaultTree, file = target) {
	const bytes = [];
	for await (const chunk of tree.read(file)) bytes.push(chunk);
	return Buffer.concat(bytes).toString();
}

it('binds the exact member and worktree and keeps private copies independent across reloads', async () => {
	const storage = new Storage();
	const tree = new VaultTree(storage);
	expect(() => tree.stat(library)).toThrow(/authenticate/);
	const first = enroll(tree, 'worktrees/first');
	const original = tree.memberId!;
	for (const root of ['worktrees/first', 'worktrees/first/subdirectory', 'worktrees']) {
		expect(() => enroll(tree, root)).toThrow(/overlap/);
	}
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('first only'), true);
	const second = enroll(tree, 'worktrees/first-copy');
	expect(tree.size).toBe(0);
	expect(tree.children(library)).toEqual([]);
	expect(tree.stat(target)).toBeUndefined();
	expect(tree.offers('app')).toEqual([]);
	expect(() => tree.read(target)).toThrow('ENOENT');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('second only'), true);
	expect(tree.changed).toBe(true);
	expect(tree.registrations).toEqual(['first', 'first-copy'].map(name => path.join(base, 'worktrees', name)));
	const reopened = new VaultTree(storage);
	reopened.load(structuredClone(tree.serialize()));
	expect(() => reopened.bind({id, member: original}, path.join(base, 'worktrees', 'first-copy'))).toThrow(/not linked/);
	first(reopened);
	expect(reopened.memberId).toBe(original);
	expect(await read(reopened)).toBe('first only');
	const before = reopened.stat(target);
	expect(reopened.changed).toBe(false);
	second(reopened);
	expect(await read(reopened)).toBe('second only');
	await reopened.write(target, source('second updated'), false);
	expect(await read(reopened)).toBe('second updated');
	first(reopened);
	expect(await read(reopened)).toBe('first only');
	expect(reopened.stat(target)).toEqual(before);
	expect(storage.blobs.size).toBe(2);
});

it('offers explicit base files only to the matching project, and never replaces a private path on join', async () => {
	const tree = new VaultTree(new Storage());
	const owner = enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	const other = path.join(library, 'app', 'a');
	const localOnly = path.join(library, 'app', 'secret');
	const root = path.join(library, 'machine');
	for (const file of [target, other, localOnly, root]) await tree.write(file, source('original'), true);
	for (const file of [target, other]) tree.share('share', 'app', file);
	tree.share('share', '.', root);
	expect(tree.linkedCount).toBe(3);
	expect(tree.linked(localOnly)).toBe(false);
	const next = enroll(tree, 'next');
	expect(tree.offers('app')).toEqual(['a', 'local.env']);
	expect(tree.offers('.')).toEqual(['machine']);
	expect(tree.offersForProjects(['.', 'app', 'ap'])).toEqual(
		new Map([
			['app', ['a', 'local.env']],
			['.', ['machine']],
		]),
	);
	expect(tree.offersForProjects(['.'])).toEqual(new Map([['.', ['machine']]]));
	expect(tree.offersForProjects([]).size).toBe(0);
	expect(tree.offers('ap')).toEqual([]);
	expect(tree.offers('app/sub')).toEqual([]);
	expect(tree.children(library)).toEqual([]);
	expect(() => tree.share('join', '.', target)).toThrow(/no matching/i);
	expect(() => tree.share('join', 'ap', target)).toThrow(/inside this project/);
	expect(() => tree.share('join', 'app', localOnly)).toThrow(/no matching/i);
	tree.share('join', 'app', target);
	expect(await read(tree)).toBe('original');
	expect(tree.children(library)).toEqual([{name: 'app', directory: true}]);
	expect(tree.offers('app')).toEqual(['a']);
	expect(tree.offersForProjects(['app'])).toEqual(new Map([['app', ['a']]]));
	expect(tree.stat(localOnly)).toBeUndefined();
	tree.share('join', '.', root);
	expect(tree.offers('.')).toEqual([]);
	await tree.write(other, source('private'), true);
	expect(() => tree.share('join', 'app', other)).toThrow(/cannot replace/i);
	expect(() => tree.share('share', 'app', other)).toThrow(/already exists/i);
	expect(() => tree.share('detach', 'app', other)).toThrow(/already private/i);
	expect(tree.offers('app')).toEqual([]);
	owner();
	await tree.write(other, source('updated'), false);
	next();
	expect(await read(tree, other)).toBe('private');
	enroll(tree, 'third');
	expect(tree.offers('app')).toEqual(['a', 'local.env']);
	expect(tree.offers('.')).toEqual(['machine']);
});

it('updates only attached members, keeping detached bytes until their last reference is removed', async () => {
	const storage = new Storage();
	const tree = new VaultTree(storage);
	const first = enroll(tree, 'first');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('initial'), true);
	tree.share('share', 'app', target);
	const second = enroll(tree, 'second');
	tree.share('join', 'app', target);
	const third = enroll(tree, 'third');
	tree.share('join', 'app', target);
	expect(storage.blobs.size).toBe(1);
	const original = tree.stat(target);
	second();
	await tree.write(target, source('common'), false);
	expect(storage.blobs.size).toBe(1);
	first();
	expect(tree.stat(target)?.revision).not.toBe(original?.revision);
	expect(await read(tree)).toBe('common');
	third();
	expect(await read(tree)).toBe('common');
	tree.share('detach', 'app', target);
	expect(tree.linkedCount).toBe(0);
	expect(tree.offers('app')).toEqual([]);
	const reopened = new VaultTree(storage);
	reopened.load(structuredClone(tree.serialize()));
	first(reopened);
	await reopened.write(target, source('new shared'), false);
	expect(storage.blobs.size).toBe(2);
	second(reopened);
	expect(await read(reopened)).toBe('new shared');
	third(reopened);
	expect(await read(reopened)).toBe('common');
	await reopened.write(target, source('private'), false);
	expect(storage.blobs.size).toBe(2);
	first(reopened);
	expect(await read(reopened)).toBe('new shared');
	reopened.remove(target, false);
	expect(reopened.stat(target)).toBeUndefined();
	expect(reopened.offers('app')).toEqual(['local.env']);
	second(reopened);
	expect(await read(reopened)).toBe('new shared');
	reopened.remove(target, false);
	expect(storage.blobs.size).toBe(1);
	expect(reopened.offers('app')).toEqual([]);
	first(reopened);
	expect(() => reopened.share('join', 'app', target)).toThrow(/no matching/i);
	third(reopened);
	expect(await read(reopened)).toBe('private');
	reopened.remove(target, false);
	expect(storage.blobs.size).toBe(0);
});

it('enforces directory and file types, root containment and reserved metadata on every scope change', async () => {
	const tree = new VaultTree(new Storage());
	enroll(tree, 'owner');
	const app = path.dirname(target);
	expect(tree.stat(library)).toMatchObject({directory: true, size: 0n});
	expect(tree.canonical(library)).toBe(library);
	expect(() => tree.canonical(target)).toThrow('ENOENT');
	expect(() => tree.stat(path.join(base, 'library-other'))).toThrow(/authenticate/);
	expect(() => tree.mkdir(path.join(base, 'other'), false)).toThrow(/authenticate/);
	expect(() => tree.mkdir(path.join(app, 'nested'), false)).toThrow('ENOENT');
	await expect(tree.write(target, source('absent parent'), true)).rejects.toMatchObject({code: 'ENOENT'});
	tree.mkdir(app, false);
	tree.mkdir(app, true);
	expect(() => tree.mkdir(app, false)).toThrow('EEXIST');
	expect(() => tree.read(app)).toThrow('EISDIR');
	expect(() => tree.remove(app, false)).toThrow('EISDIR');
	await expect(tree.write(app, source('file'), false)).rejects.toMatchObject({code: 'EISDIR'});
	await tree.write(target, source(''), true);
	expect(tree.stat(target)).toMatchObject({directory: false, size: 0n});
	expect(tree.canonical(target)).toBe(target);
	expect(tree.children(app)).toEqual([{name: 'local.env', directory: false}]);
	expect(() => tree.children(target)).toThrow('ENOTDIR');
	expect(() => tree.mkdir(path.join(target, 'child'), true)).toThrow('ENOTDIR');
	expect(() => tree.remove(target, true)).toThrow('ENOTDIR');
	expect(() => tree.remove(app, true)).toThrow('ENOTEMPTY');
	await expect(tree.write(target, source('replace'), true)).rejects.toMatchObject({code: 'EEXIST'});
	expect(await read(tree)).toBe('');
	tree.remove(target, false);
	expect(() => tree.remove(target, false)).toThrow('ENOENT');
	expect(() => tree.share('share', 'app', target)).toThrow(/existing base file/i);
	tree.remove(app, true);
	expect(tree.children(library)).toEqual([]);
	for (const segment of ['.GiT', VAULT_DIRECTORY.toUpperCase()]) {
		expect(() => tree.mkdir(path.join(library, segment), false)).toThrow(/authenticate/);
	}
	for (const file of [REMOTE_REPO_FILE.toUpperCase(), PROFILE_DIRECTORY + '/id/app/local.env']) {
		const location = path.join(library, file);
		tree.mkdir(path.dirname(location), true);
		await tree.write(location, source('metadata'), true);
		expect(() => tree.share('share', '.', location)).toThrow(/inside this project/);
		expect(tree.linked(location)).toBe(false);
	}
});

it('requires a writer before mutation and again after streaming bytes', async () => {
	const storage = new Storage();
	const tree = new VaultTree(storage);
	enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('before'), true);
	const stream = source('rejected', () => {
		storage.writing = false;
	});
	await expect(tree.write(target, stream, false)).rejects.toThrow('No transaction');
	expect(() => enroll(tree, 'new')).toThrow('No transaction');
	expect(() => tree.mkdir(path.join(library, 'new'), false)).toThrow('No transaction');
	expect(() => tree.share('share', 'app', target)).toThrow('No transaction');
	expect(() => tree.remove(target, false)).toThrow('No transaction');
	await expect(tree.write(target, source('new'), false)).rejects.toThrow('No transaction');
	expect(await read(tree)).toBe('before');
	expect(tree.linked(target)).toBe(false);
});

it('preserves path spelling and rejects case aliases on platforms where they collide', async () => {
	const storage = new Storage();
	const tree = new VaultTree(storage);
	enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('first'), true);
	const alias = path.join(library, 'app', 'LOCAL.env');
	if (process.platform === 'win32') {
		expect(tree.canonical(alias)).toBe(target);
		await expect(tree.write(alias, source('duplicate'), true)).rejects.toMatchObject({code: 'EEXIST'});
		const duplicate = tree.serialize().map(member => ({
			...member,
			entries: [...member.entries, {path: 'app/LOCAL.env'}],
		}));
		expect(() => new VaultTree(storage).load(duplicate)).toThrow(/authenticate/);
	} else {
		expect(tree.stat(alias)).toBeUndefined();
		await tree.write(alias, source('second'), true);
		expect(await read(tree, alias)).toBe('second');
	}
	expect(await read(tree)).toBe('first');
});

it('rejects an in-flight creation redirected to a different member with the same empty path', async () => {
	const tree = new VaultTree(new Storage());
	const first = enroll(tree, 'first');
	tree.mkdir(path.dirname(target), false);
	const second = enroll(tree, 'second');
	tree.mkdir(path.dirname(target), false);
	first();
	await expect(tree.write(target, source('first only', second), true)).rejects.toThrow(/changed while copying/);
	second();
	expect(tree.stat(target)).toBeUndefined();
	first();
	expect(tree.stat(target)).toBeUndefined();
});

it('rejects a pending private update if the file is shared during the copy', async () => {
	const tree = new VaultTree(new Storage());
	const peer = enroll(tree, 'peer');
	const owner = enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('approved'), true);
	const update = source('private change', () => tree.share('share', 'app', target));
	await expect(tree.write(target, update, false)).rejects.toThrow(/changed while copying/);
	peer();
	tree.share('join', 'app', target);
	expect(await read(tree)).toBe('approved');
	owner();
	expect(await read(tree)).toBe('approved');
});

it('preserves the newer version if the same entry changes before a stream finishes', async () => {
	const tree = new VaultTree(new Storage());
	enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('before'), true);
	async function* interrupted() {
		yield Buffer.from('obsolete');
		await tree.write(target, source('updated'), false);
	}
	await expect(tree.write(target, interrupted(), false)).rejects.toThrow(/changed while copying/);
	expect(await read(tree)).toBe('updated');
});

it('stores matches per member and never transfers them on join, detach or removal', async () => {
	const storage = new Storage();
	const tree = new VaultTree(storage);
	const peer = enroll(tree, 'peer');
	const owner = enroll(tree, 'owner');
	tree.mkdir(path.dirname(target), false);
	await tree.write(target, source('initial'), true);
	const a = 'a'.repeat(64);
	const b = 'b'.repeat(64);
	expect(() => tree.rememberMatch(target, a)).toThrow(/authenticate/);
	tree.share('share', 'app', target);
	tree.rememberMatch(target, a);
	peer();
	tree.share('join', 'app', target);
	expect(tree.lastMatch(target)).toBeUndefined();
	tree.rememberMatch(target, b);
	await tree.write(target, source('peer edit'), false);
	const reopened = new VaultTree(storage);
	reopened.load(structuredClone(tree.serialize()));
	owner(reopened);
	expect(reopened.lastMatch(target)).toBe(a);
	storage.writing = false;
	expect(() => reopened.rememberMatch(target, b)).toThrow(/transaction/);
	storage.writing = true;
	reopened.share('detach', 'app', target);
	expect(reopened.lastMatch(target)).toBeUndefined();
	reopened.remove(target, false);
	reopened.share('join', 'app', target);
	expect(reopened.lastMatch(target)).toBeUndefined();
	peer(reopened);
	expect(reopened.lastMatch(target)).toBe(b);
	reopened.rememberMatch(target, undefined);
	expect(reopened.lastMatch(target)).toBeUndefined();
});

it('rejects malformed and misplaced match records while accepting older links without history', () => {
	const payload = {id: vaultId(), worktree: work, entries: [{path: 'app'}]};
	const file = {path: 'app/local.env', blob: {id: vaultId(), size: 10, parts: 1}};
	const linked = {...file, sharedProject: 'app'};
	const load = (entry: object) =>
		new VaultTree(new Storage()).load([{...payload, entries: [...payload.entries, entry]}]);
	expect(() => load(linked)).not.toThrow();
	expect(() => load({...file, lastMatch: 'a'.repeat(64)})).toThrow(/authenticate/);
	for (const lastMatch of [null, 23, '', '0'.repeat(63), 'G'.repeat(64), 'a'.repeat(65)])
		expect(() => load({...linked, lastMatch})).toThrow(/authenticate/);
});

it('requires one project and one blob for each shared path across the manifest', () => {
	const blob = {id: 'b'.repeat(32), size: 1, parts: 1};
	const member = (name: string, sharedProject: string, contents = blob) => ({
		id: vaultId(),
		worktree: path.join(base, name),
		entries: [{path: 'app'}, {path: 'app/local.env', blob: contents, sharedProject}],
	});
	const first = member('first', 'app');
	for (const second of [member('second', '.'), member('second', 'app', {...blob, id: vaultId()})]) {
		expect(() => new VaultTree(new Storage()).load([first, second])).toThrow(/authenticate/);
	}
});

it('rejects damaged member roots, including nested registrations and any overlap with the library', () => {
	const registration = (worktree: string) => ({id: vaultId(), worktree, entries: []});
	for (const invalid of [
		'relative',
		work + '\0tail',
		work + '\uD800',
		work + path.sep + '.' + path.sep + 'child',
		work + path.sep + '..' + path.sep + 'sibling',
		library,
		base,
		path.join(library, 'inside'),
	]) {
		expect(() => new VaultTree(new Storage()).load([registration(invalid)])).toThrow(/authenticate/);
		expect(() => new VaultTree(new Storage()).enroll(invalid)).toThrow(/authenticate/);
	}
	for (const invalid of ['', work, path.join(work, 'inside')]) {
		const pair = [registration(work), registration(invalid)];
		for (const members of [pair, pair.toReversed()]) {
			expect(() => new VaultTree(new Storage()).load(members)).toThrow(/authenticate/);
		}
	}
});

it('opens only a single anonymous member without live sharing as a backup', async () => {
	const storage = new Storage();
	const backup = new VaultTree(storage);
	backup.enroll('');
	backup.mkdir(path.dirname(target), false);
	await backup.write(target, source('saved'), true);
	expect(() => backup.enroll('')).toThrow();
	expect(() => enroll(backup, 'other')).toThrow();
	const copy = new VaultTree(storage);
	copy.load(structuredClone(backup.serialize()));
	copy.bindBackup();
	expect(await read(copy)).toBe('saved');
	expect(copy.linkedCount).toBe(0);
	const regular = new VaultTree(storage);
	enroll(regular, 'owner');
	expect(() => regular.enroll('')).toThrow();
	expect(() => regular.bindBackup()).toThrow(/authenticate/);
	const damaged = structuredClone(backup.serialize());
	for (const member of damaged) {
		for (const entry of member.entries) {
			if (entry.blob) entry.sharedProject = 'app';
		}
	}
	const linked = new VaultTree(storage);
	expect(() => {
		linked.load(damaged);
		linked.bindBackup();
	}).toThrow(/authenticate/);
});

it('rejects malformed registrations, duplicate identifiers and invalid directory trees', () => {
	const member = {id, worktree: work, entries: []};
	const duplicate = {...member, worktree: path.join(base, 'another')};
	for (const raw of [
		null,
		{},
		[],
		[null],
		[member, duplicate],
		[{...member, id: 'invalid'}],
		[{...member, worktree: 1}],
		[{...member, entries: null}],
	]) {
		expect(() => new VaultTree(new Storage()).load(raw)).toThrow(/authenticate/);
	}
	const dir = {path: 'app'};
	const blob = {id: vaultId(), size: 2, parts: 1};
	const file = {path: 'app/local.env', blob};
	for (const entries of [
		[null],
		[dir, dir],
		[dir, file, file],
		[file],
		[{...dir, blob}, file],
		[{...dir, sharedProject: '.'}],
		[dir, {...file, sharedProject: 'ap'}],
		[dir, {...file, sharedProject: 'app/local.env'}],
		[{path: REMOTE_REPO_FILE.toUpperCase(), blob, sharedProject: '.'}],
		[{path: PROFILE_DIRECTORY}, {path: PROFILE_DIRECTORY + '/file', blob, sharedProject: '.'}],
		[dir, file, {path: 'app/other', blob: {...blob, size: 3}}],
		[dir, file, {path: 'app/other', blob: {...blob, parts: 2}}],
	]) {
		expect(() => new VaultTree(new Storage()).load([{...member, entries}])).toThrow(/authenticate/);
	}
});

it('validates saved path components and blob lengths before listing a member', () => {
	const blob = {id: vaultId(), size: 1, parts: 1};
	const load = (entry: unknown) =>
		new VaultTree(new Storage()).load([{id, worktree: work, entries: [{path: 'app'}, entry]}]);
	for (const name of [
		null,
		'',
		'.',
		'..',
		'app//file',
		'app/',
		'app/.',
		'app/..',
		'app/.GiT',
		'app/' + VAULT_DIRECTORY,
		'app/a\0b',
		'app/\uD800',
		library,
		...(process.platform === 'win32' ? ['app/file:stream', 'app/literal\\name'] : []),
	]) {
		expect(() => load({path: name, blob})).toThrow(/authenticate/);
	}
	for (const invalid of [
		null,
		{},
		{...blob, id: 'invalid'},
		{...blob, size: -1},
		{...blob, size: 1.5},
		{...blob, size: Number.MAX_SAFE_INTEGER + 1},
		{...blob, parts: 0},
		{...blob, parts: 2},
		{...blob, size: 0, parts: 2},
	]) {
		expect(() => load({path: 'app/file', blob: invalid})).toThrow(/authenticate/);
	}
});
