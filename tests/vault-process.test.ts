import {execFile, fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {Worker} from 'node:worker_threads';
import {beforeAll, expect, it} from 'vitest';
import {VAULT_DIRECTORY} from '../src/core/path-policy.js';
import {maxChunk, VaultDatabase, vaultDatabaseName} from '../src/core/vault-database.js';
import {seal, unseal, vaultId} from '../src/core/vault-keyring.js';
import {createSandbox, type Sandbox} from './helpers.js';

let modulePath: string;
beforeAll(async () => {
	// The normal test suite runs before build. Emit into an isolated directory
	// so children never execute stale build products or depend on a TS loader.
	const build = await createSandbox();
	try {
		await writeFile(path.join(build.root, 'package.json'), '{"type":"module"}');
		await promisify(execFile)(
			process.execPath,
			['node_modules/typescript/bin/tsc', '-p', 'desktop/tsconfig.json', '--noCheck', '--outDir', build.root],
			{windowsHide: true},
		);
		modulePath = path.join(build.root, 'src', 'core', 'vault-database.js');
		return build.cleanup;
	} catch (error) {
		await build.cleanup();
		throw error;
	}
});

function threadedWriter(box: Sandbox, name: string) {
	const worker = new Worker(new URL('./fixtures/vault-process.mjs', import.meta.url), {
		argv: [modulePath, box.library],
		execArgv: [],
		env: {...process.env, REPO_LIB_CONFIG: path.join(box.root, name + '.json')},
	});
	const closed = once(worker, 'exit');
	return {
		async send(action: string, data: object = {}): Promise<unknown> {
			const reply = once(worker, 'message', {signal: AbortSignal.timeout(30_000)});
			worker.postMessage({action, ...data});
			const [result] = await Promise.race([
				reply,
				closed.then(() => {
					throw new Error('Worker stopped before replying.');
				}),
			]);
			return result;
		},
		async [Symbol.asyncDispose]() {
			worker.postMessage({action: 'close'});
			await closed;
		},
	};
}

function writer(box: Sandbox, name: string) {
	const child = fork(new URL('./fixtures/vault-process.mjs', import.meta.url), [modulePath, box.library], {
		cwd: box.root,
		execArgv: [],
		env: {...process.env, REPO_LIB_CONFIG: path.join(box.root, name + '.json'), REPO_LIB_KEY_FILE: undefined},
		serialization: 'advanced',
		silent: true,
	});
	const closed = once(child, 'close');
	let diagnostics = '';
	child.stderr?.on('data', bytes => {
		diagnostics += bytes;
	});
	return {
		async send(action: string, data: object = {}): Promise<unknown> {
			const reply = once(child, 'message', {signal: AbortSignal.timeout(30_000)});
			child.send({action, ...data});
			const [result] = await Promise.race([
				reply,
				closed.then(() => {
					throw new Error('Vault fixture exited before replying. ' + diagnostics);
				}),
			]);
			return result;
		},
		async crash() {
			expect(child.kill('SIGKILL')).toBe(true);
			await closed;
		},
		async [Symbol.asyncDispose]() {
			if (child.connected) child.send({action: 'close'});
			await closed;
		},
	};
}

// One synthetic key stays in the test process. Each version has a fresh
// authenticated manifest and blob. Neither plaintext nor keys cross IPC.
const key = randomBytes(32);
function version(id: string, text: string) {
	const blob = vaultId();
	return {
		blob,
		chunk: seal(key, id + '/' + blob + '/0', Buffer.from(text)),
		sealed: seal(key, id, Buffer.from(blob)),
	};
}
type Version = ReturnType<typeof version>;

async function populated(box: Sandbox) {
	const id = vaultId();
	const old = version(id, 'original');
	const db = await VaultDatabase.open(box.library, {id, sealed: seal(key, id, Buffer.alloc(0))});
	try {
		await db.begin();
		db.insert(old.blob, 0, old.chunk);
		await db.publish(old.sealed);
	} finally {
		db.close();
	}
	return {id, old};
}

function check(db: VaultDatabase, expected: Version, text: string, ...absent: Version[]) {
	db.assertCurrent();
	expect(db.snapshot).toEqual(expected.sealed);
	const blob = unseal(key, db.id, db.snapshot).toString();
	expect(blob).toBe(expected.blob);
	expect(unseal(key, db.id + '/' + blob + '/0', db.readChunk(blob, 0)).toString()).toBe(text);
	for (const missing of absent) expect(() => db.readChunk(missing.blob, 0)).toThrow(/authenticate/u);
}

it('allows one initializer across independent configurations and preserves its exact vault identity', async () => {
	await using box = await createSandbox();
	await using first = writer(box, 'peer');
	await using second = writer(box, 'desktop');
	await Promise.all([first.send('ready'), second.send('ready')]);
	const candidates = ['first', 'second'].map(text => {
		const id = vaultId();
		return {id, sealed: seal(key, id, Buffer.from(text)), text};
	});
	const results = await Promise.all(
		[first, second].map((client, i) => {
			const {id, sealed} = candidates[i]!;
			return client.send('open', {initial: {id, sealed}});
		}),
	);
	const db = await VaultDatabase.open(box.library);
	try {
		const winner = candidates.findIndex(item => item.id === db.id);
		expect(winner).toBeGreaterThanOrEqual(0);
		expect(results[winner]).toMatchObject({ok: true, writing: false});
		expect(results[1 - winner]).toMatchObject({ok: false, message: expect.stringMatching(/empty|EEXIST/u)});
		expect(db.snapshot).toEqual(candidates[winner]!.sealed);
		expect(unseal(key, db.id, db.snapshot).toString()).toBe(candidates[winner]!.text);
	} finally {
		db.close();
	}
});

it('commits only one of two reviews of the same snapshot and survives writer death after commit', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	await using first = writer(box, 'peer');
	await using second = writer(box, 'desktop');
	const clients = [first, second];
	const opened = await Promise.all(clients.map(client => client.send('open')));
	for (const response of opened) expect(response).toMatchObject({ok: true, sealed: old.sealed});
	const next = [version(id, 'first'), version(id, 'second')];
	const results = await Promise.all(
		clients.map((client, i) => client.send('replace', {previous: old.blob, next: next[i]})),
	);
	await Promise.all(clients.map(client => client.crash()));
	const db = await VaultDatabase.open(box.library);
	try {
		const winner = db.snapshot.equals(next[0]!.sealed) ? 0 : 1;
		expect(results[winner]).toMatchObject({ok: true, writing: false});
		expect(results[1 - winner]).toMatchObject({
			ok: false,
			writing: false,
			message: expect.stringMatching(/changed since this review/u),
		});
		check(db, next[winner]!, winner ? 'second' : 'first', old, next[1 - winner]!);
	} finally {
		db.close();
	}
});

it('serializes simultaneous OS threads and a separate client process under the same sealed head', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	await using first = threadedWriter(box, 'first');
	await using second = threadedWriter(box, 'second');
	await using third = writer(box, 'third');
	const clients = [first, second, third];
	const opened = await Promise.all(clients.map(client => client.send('open')));
	expect(opened).toMatchObject(clients.map(() => ({ok: true, writing: false})));
	const versions = clients.map((_, i) => version(id, 'revision ' + i));
	const results = await Promise.all(
		clients.map((client, i) => client.send('replace', {previous: old.blob, next: versions[i]})),
	);
	const db = await VaultDatabase.open(box.library);
	try {
		const winner = versions.findIndex(item => db.snapshot.equals(item.sealed));
		expect(winner).toBeGreaterThanOrEqual(0);
		for (const [index, result] of results.entries()) {
			if (index === winner) expect(result).toMatchObject({ok: true, writing: false});
			else
				expect(result).toMatchObject({
					ok: false,
					writing: false,
					message: expect.stringMatching(/changed since this review/iu),
				});
		}
		check(db, versions[winner]!, 'revision ' + winner, old, ...versions.filter((_, i) => i !== winner));
	} finally {
		db.close();
	}
});

it('hides uncommitted data from readers and recovers the original manifest and chunks after a crash', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	const next = version(id, 'pending');
	await using client = writer(box, 'peer');
	expect(await client.send('open')).toMatchObject({ok: true});
	expect(await client.send('stage', {previous: old.blob, next})).toMatchObject({ok: true, writing: true});
	const reader = await VaultDatabase.open(box.library);
	try {
		check(reader, old, 'original', next);
	} finally {
		reader.close();
	}
	// Exceed the ordinary SQLite cache to exercise recovery of dirty pages.
	const extra = Array.from({length: 16}, (_, i) =>
		seal(key, id + '/' + next.blob + '/' + (i + 1), Buffer.alloc(maxChunk, i)),
	);
	expect(await client.send('append', {next, extra})).toMatchObject({ok: true, writing: true});
	const journal = path.join(box.library, VAULT_DIRECTORY, vaultDatabaseName + '-journal');
	expect((await stat(journal)).size).toBeGreaterThan(0);
	await client.crash();
	const recovered = await VaultDatabase.open(box.library);
	try {
		check(recovered, old, 'original', next);
		expect(() => recovered.readChunk(next.blob, extra.length)).toThrow(/authenticate/u);
		await recovered.begin();
		recovered.rollback();
	} finally {
		recovered.close();
	}
});

it('invalidates a review even when a peer reseals identical manifest bytes', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	await using client = writer(box, 'peer');
	expect(await client.send('open')).toMatchObject({ok: true, sealed: old.sealed});
	const reviewed = await VaultDatabase.open(box.library);
	const sealed = seal(key, id, unseal(key, id, old.sealed));
	try {
		expect(sealed).not.toEqual(old.sealed);
		expect(await client.send('reseal', {next: {sealed}})).toMatchObject({ok: true, writing: false, sealed});
		expect(() => reviewed.assertCurrent()).toThrow(/changed since this review/u);
		await expect(reviewed.begin()).rejects.toThrow(/changed since this review/u);
		expect(reviewed.writing).toBe(false);
		expect(reviewed.snapshot).toEqual(old.sealed);
	} finally {
		reviewed.close();
	}
	const fresh = await VaultDatabase.open(box.library);
	try {
		check(fresh, {...old, sealed}, 'original');
	} finally {
		fresh.close();
	}
});

it('can cancel a blocked writer and retry an unchanged snapshot after the other process rolls back', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	const next = version(id, 'pending');
	await using client = writer(box, 'desktop');
	expect(await client.send('open')).toMatchObject({ok: true});
	expect(await client.send('stage', {previous: old.blob, next})).toMatchObject({ok: true, writing: true});
	// Closing an unrelated native descriptor in the writer's own process can
	// release POSIX locks. A sibling reader must leave the reservation intact.
	expect(await client.send('readPeer')).toMatchObject({ok: true, sealed: old.sealed});
	const waiting = await VaultDatabase.open(box.library);
	try {
		await expect(waiting.begin(AbortSignal.timeout(100))).rejects.toMatchObject({
			name: expect.stringMatching(/^(AbortError|TimeoutError)$/u),
		});
		expect(waiting.writing).toBe(false);
		check(waiting, old, 'original', next);
	} finally {
		waiting.close();
	}
	const retry = await VaultDatabase.open(box.library);
	const release = async () => {
		const observer = await VaultDatabase.open(box.library);
		try {
			check(observer, old, 'original', next);
		} finally {
			observer.close();
		}
		expect(await client.send('rollback')).toMatchObject({ok: true, writing: false});
	};
	try {
		await Promise.all([retry.begin(), release()]);
		retry.deleteBlob(old.blob);
		retry.insert(next.blob, 0, next.chunk);
		await retry.publish(next.sealed);
		check(retry, next, 'pending', old);
	} finally {
		retry.close();
	}
});

it.each(['publish', 'revoke', 'cancel', 'busy'])(
	'handles a reader at commit without replaying the write (%s)',
	async outcome => {
		await using box = await createSandbox();
		const {id, old} = await populated(box);
		const next = version(id, 'pending');
		const db = await VaultDatabase.open(box.library);
		const reader = new DatabaseSync(path.join(box.library, VAULT_DIRECTORY, vaultDatabaseName), {readOnly: true});
		const controller = new AbortController();
		const stopped = new Error('Approval withdrawn while a reader held its snapshot');
		let released = false;
		try {
			reader.exec('BEGIN');
			expect(reader.prepare('SELECT sealed FROM head').get()?.sealed).toEqual(new Uint8Array(old.sealed));
			await db.begin();
			db.deleteBlob(old.blob);
			db.insert(next.blob, 0, next.chunk);
			const result = db.publish(next.sealed, controller.signal, () => {
				if (outcome === 'busy') return;
				if (released) {
					if (outcome === 'revoke') throw stopped;
					return;
				}
				// Hold a real read transaction through the synchronous first COMMIT.
				// The reader only yields once the writer returns to the event loop.
				queueMicrotask(() => {
					reader.exec('ROLLBACK');
					released = true;
					if (outcome === 'cancel') controller.abort();
				});
			});
			if (outcome === 'publish') {
				await result;
				expect(db.writing).toBe(false);
				check(db, next, 'pending', old);
			} else {
				if (outcome === 'cancel') await expect(result).rejects.toMatchObject({name: 'AbortError'});
				else if (outcome === 'busy') await expect(result).rejects.toThrow(/library is busy/i);
				else await expect(result).rejects.toBe(stopped);
				db.rollback();
				check(db, old, 'original', next);
			}
			expect(released).toBe(outcome !== 'busy');
		} finally {
			reader.close();
			db.close();
		}
	},
);

it('preserves prior data if approval is revoked at the final publication guard', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	const next = version(id, 'revoked');
	const db = await VaultDatabase.open(box.library);
	try {
		await db.begin();
		db.deleteBlob(old.blob);
		db.insert(next.blob, 0, next.chunk);
		const revoked = new Error('Locked during staging');
		await expect(
			db.publish(next.sealed, undefined, () => {
				throw revoked;
			}),
		).rejects.toBe(revoked);
		db.rollback();
		check(db, old, 'original', next);
	} finally {
		db.close();
	}
});

it('uses large pages for new libraries and keeps reading and writing one with the previous page size', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	const file = path.join(box.library, VAULT_DIRECTORY, vaultDatabaseName);
	const inspect = (change?: string) => {
		const raw = new DatabaseSync(file);
		try {
			if (change) raw.exec(change);
			return [
				raw.prepare('PRAGMA page_size').get()?.page_size,
				raw.prepare('PRAGMA journal_mode').get()?.journal_mode,
				raw.prepare('PRAGMA integrity_check').get()?.integrity_check,
			];
		} finally {
			raw.close();
		}
	};
	expect(inspect()).toEqual([65536, 'delete', 'ok']);
	expect(inspect('PRAGMA page_size=4096; VACUUM')).toEqual([4096, 'delete', 'ok']);
	const next = version(id, 'after an upgrade');
	const db = await VaultDatabase.open(box.library);
	try {
		check(db, old, 'original');
		await db.begin();
		db.insert(next.blob, 0, next.chunk);
		db.deleteBlob(old.blob);
		await db.publish(next.sealed);
		check(db, next, 'after an upgrade', old);
	} finally {
		db.close();
	}
	expect(inspect()).toEqual([4096, 'delete', 'ok']);
});

it('returns independent bytes from repeated reads and keeps statements valid across rollback', async () => {
	await using box = await createSandbox();
	const {id, old} = await populated(box);
	const added = version(id, 'discarded');
	const db = await VaultDatabase.open(box.library);
	try {
		const first = db.readChunk(old.blob, 0);
		const second = db.readChunk(old.blob, 0);
		first.fill(0);
		expect(second).toEqual(old.chunk);
		for (let attempt = 0; attempt < 2; attempt++) {
			await db.begin();
			db.insert(added.blob, 0, added.chunk);
			db.deleteBlob(old.blob);
			expect(() => db.readChunk(old.blob, 0)).toThrow(/authenticate/u);
			db.rollback();
			check(db, old, 'original', added);
		}
	} finally {
		db.close();
	}
});
