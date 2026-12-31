import path from 'node:path';
import {lstat, mkdir, open, readdir, realpath} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import type {DatabaseSync, StatementSync} from 'node:sqlite';
import {drainAll} from './concurrency.js';
import {nativeStorage, staleReview} from './vault-context.js';
import {assertSafePath} from './filesystem.js';
import {VAULT_DIRECTORY} from './path-policy.js';
import {damagedVault, validId} from './vault-keyring.js';
import {RecoveryRequiredError, RepoLibError} from './errors.js';

export const vaultDatabaseName = 'library.sqlite';
const schema = [
	'CREATE TABLE head(slot INTEGER PRIMARY KEY CHECK(slot=1), vault TEXT NOT NULL, sealed BLOB NOT NULL) STRICT',
	'CREATE TABLE chunks(blob TEXT NOT NULL, part INTEGER NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY(blob,part)) STRICT, WITHOUT ROWID',
];
const maxBusyRetries = 32;
const sqliteBusy = 5;
const sqliteLocked = 6;
const maxManifest = 128 * 1024 * 1024;
export const maxChunk = 256 * 1024;

function sqliteError(error: unknown): never {
	if (error instanceof RepoLibError) throw error;
	if (isBusy(error))
		throw new RepoLibError('The encrypted library is busy. Wait for the current write to finish, then review again.');
	throw new RepoLibError(
		'Could not read or write the encrypted library. Check available disk space, permissions and library integrity.',
	);
}
function primaryCode(error: unknown) {
	if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') return error.errcode & 255;
	return undefined;
}
function isBusy(error: unknown) {
	const code = primaryCode(error);
	return code === sqliteBusy || code === sqliteLocked;
}
function waitForLock(attempt: number, signal?: AbortSignal) {
	return delay(Math.min(5 + attempt * 5, 100), undefined, {signal});
}
function sqlite<T>(op: () => T): T {
	try {
		return op();
	} catch (error) {
		return sqliteError(error);
	}
}

function changed() {
	return new RepoLibError(
		'The library folder, database or its private files changed unexpectedly. Stop using this location and check the original library.',
	);
}

async function checkEntry(location: string, directory: boolean) {
	const entry = await lstat(location, {bigint: true});
	if (entry.isSymbolicLink() || (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n))
		throw changed();
	return String(entry.dev) + '/' + String(entry.ino);
}

// Do not open database files with fs.readFile: on POSIX closing an unrelated
// descriptor for the same inode can release SQLite's process-wide locks.
async function identity(root: string) {
	return nativeStorage(async () => {
		const folder = path.join(root, VAULT_DIRECTORY);
		const file = path.join(folder, vaultDatabaseName);
		await assertSafePath(root, root, {allowRoot: true, allowMissing: false, location: 'outside-checkouts'});
		const [resolved, roots, parent, directory] = await drainAll([
			realpath(root),
			readdir(root),
			checkEntry(root, true),
			checkEntry(folder, true),
		]);
		if (resolved !== root) throw changed();
		if (roots.length !== 1 || roots[0] !== VAULT_DIRECTORY) throw changed();
		const [entries, id] = await drainAll([readdir(folder), checkEntry(file, false)]);
		for (const name of entries) {
			if (name === vaultDatabaseName) continue;
			// With DELETE journaling a writer may remove its journal between
			// enumeration and inspection. No other sidecar format is supported.
			if (name !== vaultDatabaseName + '-journal') throw changed();
			try {
				await checkEntry(path.join(folder, name), false);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}
		return parent + ':' + directory + ':' + id;
	});
}

async function createStorage(root: string) {
	await nativeStorage(async () => {
		await assertSafePath(root, root, {allowRoot: true, location: 'outside-checkouts'});
		await mkdir(root, {recursive: true, mode: 0o700});
		await assertSafePath(root, root, {allowRoot: true, allowMissing: false, location: 'outside-checkouts'});
		if ((await realpath(root)) !== root || (await readdir(root)).length)
			throw new RepoLibError('Choose a new or empty encrypted library folder.');
		const folder = path.join(root, VAULT_DIRECTORY);
		await mkdir(folder, {mode: 0o700});
		await checkEntry(folder, true);
		const file = await open(path.join(folder, vaultDatabaseName), 'wx', 0o600);
		await file.close();
	});
}

// Each result owns its bytes. Keep this view instead of copying them again.
function resultBytes(value: Uint8Array) {
	return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
const headerQuery = 'SELECT vault,sealed FROM head WHERE slot=1 AND length(sealed)<=?';
function readHeader(query: StatementSync) {
	const row = query.get(maxManifest);
	if (!row || !validId(row.vault) || !(row.sealed instanceof Uint8Array)) throw damagedVault();
	return {id: row.vault, sealed: resultBytes(row.sealed)};
}
function checkSchema(db: DatabaseSync) {
	const rows = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name DESC").all();
	if (rows.length !== schema.length || rows.some((r, i) => r.sql !== schema[i])) throw damagedVault();
}

/** Only ciphertext and random identifiers reach SQLite. The connection is
 * operation-local. No transaction spans a human prompt. */
export class VaultDatabase {
	#writing = false;
	private readonly statements = new Map<string, StatementSync>();
	private constructor(
		private readonly db: DatabaseSync,
		readonly root: string,
		readonly id: string,
		private readonly location: string,
		private head: Buffer,
	) {}
	static async open(root: string, initial?: {id: string; sealed: Buffer}) {
		const {DatabaseSync} = await import('node:sqlite').catch(() => {
			throw new RepoLibError('Encrypted libraries need Node.js 22.13 or newer with SQLite support.');
		});
		if (initial) await createStorage(root);
		const location = await identity(root).catch(() => {
			throw changed();
		});
		const db = sqlite(() => new DatabaseSync(path.join(root, VAULT_DIRECTORY, vaultDatabaseName)));
		try {
			db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=0; PRAGMA synchronous=EXTRA;');
			if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw changed();
			if (initial) {
				// Fewer overflow pages per 256 KiB chunk. Only an empty database can
				// adopt this, and existing libraries keep their page size.
				db.exec('PRAGMA page_size=65536');
				db.exec('BEGIN IMMEDIATE');
				for (const ddl of schema) db.exec(ddl);
				db.prepare('INSERT INTO head(slot,vault,sealed) VALUES(1,?,?)').run(initial.id, initial.sealed);
				db.exec('COMMIT');
			}
			checkSchema(db);
			const {id, sealed} = readHeader(db.prepare(headerQuery));
			if ((await identity(root)) !== location) throw changed();
			return new VaultDatabase(db, root, id, location, sealed);
		} catch (error) {
			db.close();
			return sqliteError(error);
		}
	}
	/** Compile each fixed statement once per connection. Closing it releases them. */
	private statement(sql: string) {
		let prepared = this.statements.get(sql);
		if (!prepared) this.statements.set(sql, (prepared = this.db.prepare(sql)));
		return prepared;
	}
	get snapshot() {
		return this.head;
	}
	get writing() {
		return this.#writing;
	}
	async checkLocation() {
		if (
			(await identity(this.root).catch(() => {
				throw changed();
			})) !== this.location
		)
			throw changed();
	}
	assertCurrent() {
		const {id, sealed} = sqlite(() => readHeader(this.statement(headerQuery)));
		if (id !== this.id || !this.head.equals(sealed)) throw staleReview();
	}
	async begin(signal?: AbortSignal) {
		if (this.#writing) throw new RepoLibError('Nested library write refused.');
		await this.checkLocation();
		for (let attempt = 0; ; attempt++) {
			signal?.throwIfAborted();
			try {
				this.db.exec('BEGIN IMMEDIATE');
				this.#writing = true;
				break;
			} catch (error) {
				if (!isBusy(error) || attempt >= maxBusyRetries) sqliteError(error);
				await waitForLock(attempt, signal);
			}
		}
		try {
			checkSchema(this.db);
			this.assertCurrent();
			await this.checkLocation();
		} catch (error) {
			this.rollback();
			sqliteError(error);
		}
	}
	// A profile reset may need the old encrypted override to undo a native
	// worktree write. Keep the same writer reservation throughout that undo.
	savepoint() {
		this.requireWriter();
		sqlite(() => this.db.exec('SAVEPOINT worktree_restore'));
	}
	rewind() {
		this.requireWriter();
		sqlite(() => this.db.exec('ROLLBACK TO worktree_restore'));
		this.assertCurrent();
	}
	requireWriter() {
		if (!this.#writing) throw new RepoLibError('A library write requires a current, reviewed transaction.');
	}
	readChunk(blob: string, part: number) {
		const result = sqlite(() =>
			this.statement('SELECT sealed FROM chunks WHERE blob=? AND part=? AND length(sealed)<=?').get(
				blob,
				part,
				maxChunk + 60,
			),
		);
		if (!(result?.sealed instanceof Uint8Array)) {
			// A concurrent writer can retire old chunks while a reader holds the previous manifest.
			this.assertCurrent();
			throw damagedVault();
		}
		return resultBytes(result.sealed);
	}
	insert(blob: string, part: number, bytes: Buffer) {
		this.requireWriter();
		sqlite(() => this.statement('INSERT INTO chunks(blob,part,sealed) VALUES(?,?,?)').run(blob, part, bytes));
	}
	deleteBlob(blob: string) {
		this.requireWriter();
		sqlite(() => this.statement('DELETE FROM chunks WHERE blob=?').run(blob));
	}
	async publish(sealed: Buffer, signal?: AbortSignal, guard?: () => void) {
		this.requireWriter();
		if (sealed.length > maxManifest)
			throw new RepoLibError('Library metadata is too large for this format. No changes were published.');
		await this.checkLocation();
		signal?.throwIfAborted();
		guard?.();
		const updated = sqlite(() =>
			this.statement('UPDATE head SET sealed=? WHERE slot=1 AND vault=? AND sealed=?').run(sealed, this.id, this.head),
		);
		if (updated.changes !== 1) throw staleReview();
		for (let attempt = 0; ; attempt++) {
			try {
				this.db.exec('COMMIT');
				this.head = sealed;
				this.#writing = false;
				return;
			} catch (error) {
				// SQLITE_BUSY leaves this transaction open. Retry only COMMIT, never
				// the reviewed writes, and never retry an uncertain commit outcome.
				if (primaryCode(error) !== sqliteBusy)
					throw new RecoveryRequiredError(
						'Could not confirm the library commit. Check the saved files and worktree before making another change.',
					);
				if (attempt >= maxBusyRetries) sqliteError(error);
				await waitForLock(attempt, signal);
				await this.checkLocation();
				this.requireWriter();
				signal?.throwIfAborted();
				guard?.();
			}
		}
	}
	rollback() {
		if (!this.#writing) return;
		try {
			this.db.exec('ROLLBACK');
		} catch {
			throw new RecoveryRequiredError(
				'Library rollback could not be confirmed. Close other writers and inspect the library before retrying.',
			);
		} finally {
			this.#writing = false;
		}
	}
	close() {
		try {
			this.rollback();
		} finally {
			sqlite(() => this.db.close());
		}
	}
}
