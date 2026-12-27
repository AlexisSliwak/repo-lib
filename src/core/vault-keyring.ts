import {createCipheriv, createDecipheriv, hkdfSync, randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {RepoLibError} from './errors.js';
import type {WorkflowUi} from './workflows.js';
import {isWellFormedUnicode} from './path-policy.js';
import {readVaultCredential} from './vault-credential.js';

export const vaultId = () => randomBytes(16).toString('hex');
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
export const damagedVault = () =>
	new RepoLibError(
		'Cannot authenticate this library. Check your passphrase and the selected folder. If the library is damaged, recover a verified backup into a new folder.',
	);

// Only the main process can retain an authenticated key. Each operation uses a
// separate copy so closing one reader cannot zero another reader's key.
export class VaultKeyring {
	#current: {id: string; key: Buffer} | undefined;
	#generation = 0;
	get generation() {
		return this.#generation;
	}
	has(id: string) {
		return this.#current?.id === id;
	}
	get(id: string) {
		return this.#current?.id === id ? Buffer.from(this.#current.key) : undefined;
	}
	remember(id: string, key: Buffer, generation: number) {
		if (generation !== this.#generation) throw new RepoLibError('The library was locked. Unlock it again.');
		this.#current?.key.fill(0);
		this.#current = {id, key: Buffer.from(key)};
	}
	clear() {
		this.#generation++;
		this.#current?.key.fill(0);
		this.#current = undefined;
	}
}

const minimumCharacters = 12;

async function phrase(ui: Pick<WorkflowUi, 'signal' | 'vaultKeys' | 'secret'>, message: string, creating = false) {
	if (!ui.secret) throw new RepoLibError('Unlock requires a private terminal prompt or a protected REPO_LIB_KEY_FILE.');
	const text = creating ? await ui.secret(message, minimumCharacters) : await ui.secret(message);
	if (!isWellFormedUnicode(text) || !text.trim() || /[\r\n\0]/u.test(text) || Buffer.byteLength(text) > 4096)
		throw new RepoLibError('Enter a nonempty, single-line passphrase up to 4096 UTF-8 bytes.');
	return Buffer.from(text);
}

export async function vaultKey(
	ui: Pick<WorkflowUi, 'signal' | 'vaultKeys' | 'secret'>,
	id: string,
	roots: readonly string[],
	env: NodeJS.ProcessEnv | undefined,
	purpose: 'create' | 'library' | 'backup' = 'library',
) {
	ui.signal?.throwIfAborted();
	if (!validId(id)) throw damagedVault();
	const create = purpose === 'create';
	const cached = purpose === 'library' && ui.vaultKeys?.get(id);
	if (cached) return cached;
	const input = await readVaultCredential(roots, env);
	const password =
		input ??
		(await phrase(
			ui,
			create
				? `Choose a library passphrase (at least ${minimumCharacters} characters)`
				: purpose === 'backup'
					? 'Unlock encrypted backup'
					: 'Unlock encrypted library',
			create,
		));
	try {
		if (create) {
			if ([...password.toString('utf8')].length < minimumCharacters)
				throw new RepoLibError(
					`Choose a longer passphrase of at least ${minimumCharacters} characters. Use a unique, hard-to-guess phrase.`,
				);
			if (!input) {
				const repeated = await phrase(ui, 'Repeat the new library passphrase', true);
				try {
					if (password.length !== repeated.length || !timingSafeEqual(password, repeated))
						throw new RepoLibError('The two passphrases did not match. No key was saved.');
				} finally {
					repeated.fill(0);
				}
			}
		}
		ui.signal?.throwIfAborted();
		// The version fixes all KDF parameters. Untrusted headers never pick a
		// work factor. Each new library or backup has a fresh 128-bit salt.
		const key = await new Promise<Buffer>((resolve, reject) =>
			scrypt(
				password,
				Buffer.from(id, 'hex'),
				32,
				{N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024},
				(error, derived) =>
					error
						? reject(new RepoLibError('Could not derive a library key. Check available memory and retry.'))
						: resolve(derived),
			),
		);
		if (ui.signal?.aborted) {
			key.fill(0);
			ui.signal.throwIfAborted();
		}
		return key;
	} finally {
		password.fill(0);
	}
}

// Every envelope has an independent key and IV, including retries after a
// rollback. Context binds the library, record kind and immutable chunk slot.
function subkey(master: Buffer, salt: Buffer) {
	return Buffer.from(hkdfSync('sha256', master, salt, 'repo-lib-vaults-1 / AES-256-GCM', 32));
}
export const envelopeBytes = 32 + 12 + 16;

export function seal(master: Buffer, context: string, plain: Uint8Array) {
	const salt = randomBytes(32);
	const iv = randomBytes(12);
	const key = subkey(master, salt);
	try {
		const cipher = createCipheriv('aes-256-gcm', key, iv, {authTagLength: 16});
		cipher.setAAD(Buffer.from(context));
		const encrypted = cipher.update(plain);
		const tail = cipher.final();
		return Buffer.concat([salt, iv, cipher.getAuthTag(), encrypted, tail]);
	} finally {
		key.fill(0);
	}
}

export function unseal(master: Buffer, context: string, encoded: Buffer) {
	if (encoded.length < envelopeBytes) throw damagedVault();
	const key = subkey(master, encoded.subarray(0, 32));
	let tentative: Buffer | undefined;
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(32, 44), {authTagLength: 16});
		decipher.setAAD(Buffer.from(context));
		decipher.setAuthTag(encoded.subarray(44, 60));
		tentative = decipher.update(encoded.subarray(60));
		const tail = decipher.final();
		return tail.length ? Buffer.concat([tentative, tail]) : tentative;
	} catch {
		tentative?.fill(0);
		throw damagedVault();
	} finally {
		key.fill(0);
	}
}
