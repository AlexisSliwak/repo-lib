import {expect, it, vi} from 'vitest';
import {RepoLibError} from '../src/core/errors.js';
import {envelopeBytes, seal, unseal, validId, vaultId, vaultKey, VaultKeyring} from '../src/core/vault-keyring.js';

const first = 'a'.repeat(32);
const second = 'b'.repeat(32);
const key = () => Buffer.alloc(32, 57);

it('issues distinct canonical vault IDs and rejects malformed identifiers before any prompt', async () => {
	const generated = new Set(Array.from({length: 20}, vaultId));
	expect(generated.size).toBe(20);
	for (const id of generated) expect(validId(id)).toBe(true);
	const secret = vi.fn(async () => 'never requested');
	for (const id of ['', first.slice(1), first + '0', first.toUpperCase(), first + '\n', 'g'.repeat(32)]) {
		expect(validId(id)).toBe(false);
		await expect(vaultKey({secret}, id, [], {})).rejects.toThrow(/authenticate/);
	}
	for (const value of [null, true, 1, [first], {id: first}]) expect(validId(value)).toBe(false);
	expect(secret).not.toHaveBeenCalled();
});

it('keeps independent per-operation copies and evicts the previous library when a different key is remembered', async () => {
	const vaultKeys = new VaultKeyring();
	const input = key();
	vaultKeys.remember(first, input, vaultKeys.generation);
	input.fill(0);
	expect(vaultKeys.has(first)).toBe(true);
	expect(vaultKeys.has(second)).toBe(false);
	expect(vaultKeys.get(second)).toBeUndefined();
	const secret = vi.fn(async () => 'unexpected prompt');
	const reader = await vaultKey({secret, vaultKeys}, first, [], {});
	const otherReader = await vaultKey({secret, vaultKeys}, first, [], {});
	expect(secret).not.toHaveBeenCalled();
	expect(reader).toEqual(key());
	reader.fill(0);
	expect(otherReader).toEqual(key());
	expect(vaultKeys.get(first)).toEqual(key());
	const replacement = Buffer.alloc(32, 21);
	vaultKeys.remember(second, replacement, vaultKeys.generation);
	expect(vaultKeys.get(first)).toBeUndefined();
	expect(vaultKeys.get(second)).toEqual(replacement);
	expect(otherReader).toEqual(key());
	vaultKeys.clear();
	expect(vaultKeys.get(second)).toBeUndefined();
	expect(replacement).toEqual(Buffer.alloc(32, 21));
});

it('invalidates a late unlock even when the keyring was empty, without discarding a newer unlock', () => {
	const keys = new VaultKeyring();
	const pending = keys.generation;
	keys.clear();
	expect(() => keys.remember(first, key(), pending)).toThrow(/locked/);
	expect(keys.has(first)).toBe(false);
	const current = keys.generation;
	keys.remember(second, key(), current);
	expect(() => keys.remember(second, Buffer.alloc(32), pending)).toThrow(/locked/);
	expect(keys.get(second)).toEqual(key());
	keys.clear();
	keys.clear();
	expect(keys.has(second)).toBe(false);
	expect(() => keys.remember(second, key(), current)).toThrow(/locked/);
});

it('requires a private prompt and never reuses a cached key for creation or a different library', async () => {
	const vaultKeys = new VaultKeyring();
	vaultKeys.remember(first, key(), vaultKeys.generation);
	await expect(vaultKey({vaultKeys}, first, [], {}, 'create')).rejects.toThrow(/private terminal prompt/);
	await expect(vaultKey({vaultKeys}, second, [], {})).rejects.toThrow(/private terminal prompt/);
	const cancelled = new AbortController();
	cancelled.abort(new Error('cancelled before unlock'));
	await expect(vaultKey({vaultKeys, signal: cancelled.signal}, first, [], {})).rejects.toThrow(
		'cancelled before unlock',
	);
	expect(vaultKeys.get(first)).toEqual(key());
});

it('validates single-line UTF-8 and counts characters and bytes separately before derivation', async () => {
	for (const value of ['', '\t  ', 'two\nlines', 'two\rlines', 'null\0byte', '\uD800', '🙂'.repeat(1024) + 'x']) {
		await expect(vaultKey({secret: async () => value}, first, [], {})).rejects.toThrow(/single-line/);
	}
	const short = vi.fn(async () => '🙂'.repeat(11));
	await expect(vaultKey({secret: short}, first, [], {}, 'create')).rejects.toThrow(/at least 12 characters/);
	expect(short).toHaveBeenCalledOnce();
	for (const repeated of ['different', 'second value']) {
		const secret = vi.fn().mockResolvedValueOnce('first phrase').mockResolvedValueOnce(repeated);
		await expect(vaultKey({secret}, first, [], {}, 'create')).rejects.toThrow(/did not match/);
		expect(secret).toHaveBeenCalledTimes(2);
	}
});

it('honors cancellation at the final confirmation without retaining the supplied passphrase', async () => {
	const vaultKeys = new VaultKeyring();
	for (const length of [12, 1024]) {
		const controller = new AbortController();
		let prompts = 0;
		const secret = async () => {
			if (++prompts === 2) controller.abort(new Error('cancelled during confirmation'));
			return '🙂'.repeat(length);
		};
		await expect(vaultKey({secret, signal: controller.signal, vaultKeys}, first, [], {}, 'create')).rejects.toThrow(
			'cancelled during confirmation',
		);
		expect(prompts).toBe(2);
		expect(vaultKeys.get(first)).toBeUndefined();
	}
});

it.each([0, 1, 256 * 1024])('authenticates fresh envelopes for %i bytes, including empty and binary chunks', size => {
	const plain = Buffer.alloc(size, 0xff);
	const context = first + '/blob/' + second + '/0';
	const master = key();
	const saved = seal(master, context, plain);
	const again = seal(master, context, plain);
	expect(saved.length).toBe(size + envelopeBytes);
	expect(saved.equals(again)).toBe(false);
	expect(unseal(master, context, saved).equals(plain)).toBe(true);
	expect(unseal(master, context, again).equals(plain)).toBe(true);
	expect(master).toEqual(key());
});

it('reports one safe authentication error for an incorrect key, wrong record context or damaged input', () => {
	const master = key();
	const context = first + '/blob/' + second + '/0';
	const bytes = Buffer.from('synthetic private payload');
	const saved = seal(master, context, bytes);
	const corrupt = Buffer.from(saved);
	corrupt[corrupt.length - 1] = corrupt.at(-1)! ^ 1;
	const failures = [
		() => unseal(Buffer.alloc(32, 58), context, saved),
		() => unseal(master, second + '/blob/' + second + '/0', saved),
		() => unseal(master, first + '/manifest', saved),
		() => unseal(master, first + '/blob/' + first + '/0', saved),
		() => unseal(master, first + '/blob/' + second + '/1', saved),
		() => unseal(master, context, corrupt),
		() => unseal(master, context, saved.subarray(0, envelopeBytes - 1)),
		() => unseal(master, context, saved.subarray(0, -1)),
		() => unseal(master, context, Buffer.alloc(0)),
	];
	const errors = new Set<string>();
	for (const attempt of failures) {
		try {
			attempt();
			expect.fail('The unauthenticated record was accepted');
		} catch (error) {
			if (!(error instanceof RepoLibError)) throw error;
			expect(error.message).toMatch(/cannot authenticate/i);
			expect(error.message).not.toContain(bytes.toString());
			expect(error.message).not.toContain(first);
			expect(error.message).not.toContain(second);
			errors.add(error.message);
		}
	}
	expect(errors.size).toBe(1);
	expect(unseal(master, context, saved)).toEqual(bytes);
});
