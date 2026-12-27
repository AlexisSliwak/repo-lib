import {execFile} from 'node:child_process';
import {
	appendFile,
	chmod,
	link,
	lstat,
	mkdir,
	readFile,
	rename,
	symlink,
	unlink,
	writeFile,
	type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {afterEach, expect, it, vi} from 'vitest';
import {RepoLibError} from '../src/core/errors.js';
import {assertWindowsCredentialAcl, readVaultCredential} from '../src/core/vault-credential.js';
import {vaultKey} from '../src/core/vault-keyring.js';
import {createBareRemote, createSandbox, initRepository, linkDirectory} from './helpers.js';

const windows = process.platform === 'win32';
const execFileAsync = promisify(execFile);

// Mutate real files at deterministic points between validation, open and EOF.
const probe = vi.hoisted(() => ({
	file: '',
	beforeOpen: vi.fn<() => Promise<void>>(),
	afterRead: vi.fn<(buffer: Buffer) => Promise<void>>(),
	handle: undefined as FileHandle | undefined,
	readLimit: Infinity,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const fs = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...fs,
		open: async (...args: Parameters<typeof fs.open>) => {
			if (args[0] !== probe.file) return fs.open(...args);
			await probe.beforeOpen();
			const handle = await fs.open(...args);
			probe.handle = handle;
			return {
				stat: handle.stat.bind(handle),
				async read(buffer: Buffer, offset: number, length: number, position: number | null) {
					const result = await handle.read(buffer, offset, Math.min(length, probe.readLimit), position);
					await probe.afterRead(buffer);
					return result;
				},
				[Symbol.asyncDispose]: () => handle.close(),
			};
		},
	};
});

afterEach(() => {
	probe.file = '';
	probe.handle = undefined;
	probe.beforeOpen.mockReset();
	probe.afterRead.mockReset();
	probe.readLimit = Infinity;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function windowsTool(tool: 'whoami.exe' | 'icacls.exe', args: string[]) {
	// Git Bash can put its own whoami.exe ahead of System32 on PATH.
	const root = process.env.SystemRoot;
	if (!root || !path.isAbsolute(root)) throw new Error('Windows system directory unavailable.');
	return execFileAsync(path.join(root, 'System32', tool), args, {windowsHide: true});
}

async function acl(file: string, ...args: string[]) {
	try {
		await windowsTool('icacls.exe', [file, ...args, '/q']);
	} catch {
		throw new Error('Could not configure the Windows test ACL.');
	}
}

async function protect(file: string, restrictOwner = true) {
	const {stdout} = await windowsTool('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
	const sid = stdout.split('"')[3];
	if (!sid || !/^S-1-[\d-]+$/u.test(sid)) throw new Error('Could not identify the Windows test account.');
	await acl(file, '/reset');
	await acl(file, '/inheritance:r', '/grant:r', '*' + sid + ':F', ...(restrictOwner ? ['*S-1-3-4:(RC)'] : []));
}

async function fixture(directory: string, contents: string | Buffer = 'synthetic passphrase', name = 'key 🗝.txt') {
	const file = path.join(directory, name);
	await writeFile(file, contents, {mode: 0o600});
	if (windows) await protect(file);
	return file;
}

function read(file: string, roots: readonly string[] = []) {
	return readVaultCredential(roots, {REPO_LIB_KEY_FILE: file});
}

async function rejected(file: string, roots: readonly string[] = []) {
	const error = await read(file, roots).catch((failure: unknown) => failure);
	expect(error).toBeInstanceOf(RepoLibError);
	if (!(error instanceof RepoLibError)) throw new Error('Expected a public error.');
	expect(error.message).toContain('REPO_LIB_KEY_FILE');
	expect(error.cause).toBeUndefined();
	expect(error.message).not.toMatch(/synthetic|ENOENT|EACCES|EPERM|ELOOP|system32|repo-lib-workflow-/iu);
	if (file.length > 5) expect(error.message).not.toContain(file);
}

it('returns no credential only when the path is unset and ignores raw passphrase variables', async () => {
	await expect(readVaultCredential([], {})).resolves.toBeUndefined();
	await expect(readVaultCredential([], {REPO_LIB_PASSPHRASE: 'synthetic'})).resolves.toBeUndefined();
	await rejected('');
	await rejected('relative/key');
});

it('never creates a missing credential or falls back to the ambient environment', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	vi.stubEnv('REPO_LIB_KEY_FILE', file);
	await expect(readVaultCredential([])).resolves.toEqual(Buffer.from('synthetic passphrase'));
	await expect(readVaultCredential([], {})).resolves.toBeUndefined();
	const missing = path.join(box.root, 'synthetic-missing');
	await rejected(missing);
	await expect(lstat(missing)).rejects.toMatchObject({code: 'ENOENT'});
});

it('unlocks with the same typed passphrase and never prompts around an invalid file', async () => {
	await using box = await createSandbox();
	const phrase = '  synthetic 🔑 phrase  ';
	const file = await fixture(box.root, phrase + '\r\n');
	const env = {REPO_LIB_KEY_FILE: file};
	const secret = vi.fn(async () => phrase);
	const id = 'a'.repeat(32);
	const saved = await vaultKey({secret}, id, [], env, 'create');
	try {
		expect(secret).not.toHaveBeenCalled();
		const entered = await vaultKey({secret}, id, [], {});
		try {
			expect(entered.equals(saved)).toBe(true);
		} finally {
			entered.fill(0);
		}
		await writeFile(file, 'broken\nfile');
		await expect(vaultKey({secret}, id, [], env)).rejects.toThrow(/REPO_LIB_KEY_FILE/u);
		expect(secret).toHaveBeenCalledOnce();
	} finally {
		saved.fill(0);
	}
});

it.each(['', '\n', '\r\n'])('preserves UTF-8, whitespace and every byte up to the limit with %j', async ending => {
	await using box = await createSandbox();
	const phrase = ' \t' + '🔑'.repeat(1022) + '漢字';
	expect(Buffer.byteLength(phrase)).toBe(4096);
	const file = await fixture(box.root, phrase + ending);
	const bytes = await read(file, [box.worktree, box.library]);
	expect(bytes).toEqual(Buffer.from(phrase));
	bytes?.fill(0);
	expect(await readFile(file)).toEqual(Buffer.from(phrase + ending));
});

it('handles short reads without normalizing significant spaces or Unicode', async () => {
	await using box = await createSandbox();
	const phrase = '   e\u0301 λ \t  ';
	probe.file = await fixture(box.root, phrase + '\r\n');
	probe.readLimit = 1;
	await expect(read(probe.file)).resolves.toEqual(Buffer.from(phrase));
	expect(probe.handle?.fd).toBe(-1);
});

it.each([
	['empty file', ''],
	['empty line', '\r\n'],
	['blank', ' \t\u2003 \n'],
	['embedded LF', 'synthetic\nsecond'],
	['extra line', 'synthetic\n\n'],
	['embedded CR', 'synthetic\rsecond\n'],
	['bare CR', 'synthetic\r'],
	['NUL byte', 'synthetic\0end'],
	['invalid UTF-8', Buffer.from([0x61, 0xc0, 0xaf])],
	['truncated UTF-8', Buffer.from([0xe4, 0xb8, 0x0a])],
	['oversize body', 'é'.repeat(2048) + 'a'],
	['oversize body with LF', 'a'.repeat(4097) + '\n'],
	['oversize file', Buffer.alloc(50_000, 97)],
] as const)('refuses a credential with %s', async (_reason, value) => {
	await using box = await createSandbox();
	const file = await fixture(box.root, value);
	probe.file = file;
	await rejected(file);
	if (probe.handle) {
		expect(probe.handle.fd).toBe(-1);
		expect(probe.afterRead.mock.calls[0]?.[0].every(byte => byte === 0)).toBe(true);
	} else expect([0, 50_000]).toContain(Buffer.byteLength(value));
});

it('rejects malformed spelling, traversal and redirected or special files before opening them', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	const alias = path.join(box.worktree, 'redirect');
	await linkDirectory(box.root, alias);
	for (const candidate of [
		box.worktree,
		path.join(alias, path.basename(file)),
		file + path.sep,
		file + '\0',
		file + '\ud800',
		box.worktree + path.sep + '..' + path.sep + path.basename(file),
	]) {
		probe.file = candidate;
		await rejected(candidate);
	}
	const hard = path.join(box.root, 'other-name');
	await link(file, hard);
	for (const name of [file, hard]) {
		probe.file = name;
		await rejected(name);
	}
	expect(probe.beforeOpen).not.toHaveBeenCalled();
});

it.runIf(!windows)('rejects FIFOs and file symlinks without opening them', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	const linked = path.join(box.root, 'linked');
	await symlink(file, linked);
	const fifo = path.join(box.root, 'pipe');
	await execFileAsync('mkfifo', [fifo]);
	for (const target of [linked, fifo]) {
		probe.file = target;
		probe.beforeOpen.mockRejectedValueOnce(new Error('Unexpected open'));
		await rejected(target);
	}
	expect(probe.beforeOpen).not.toHaveBeenCalled();
});

it.runIf(!windows)('accepts only readable owner-only POSIX modes and the effective owner', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root, 'x');
	await chmod(file, 0o400);
	await expect(read(file)).resolves.toEqual(Buffer.from('x'));
	for (const mode of [0o000, 0o200, 0o640, 0o604, 0o602, 0o700, 0o4600]) {
		await chmod(file, mode);
		await rejected(file);
	}
	await chmod(file, 0o600);
	const uid = (await lstat(file)).uid;
	vi.spyOn(process, 'geteuid').mockReturnValue(uid + 1);
	await rejected(file);
});

it('protects all registered roots and their live aliases but allows a sibling with the same prefix', async () => {
	await using box = await createSandbox();
	const sibling = box.worktree + '-private';
	await mkdir(sibling);
	const file = await fixture(sibling);
	await expect(read(file, [box.worktree, box.library])).resolves.toBeDefined();
	const alias = path.join(box.root, 'archived');
	await linkDirectory(sibling, alias);
	probe.file = file;
	for (const root of [sibling, file, alias]) await rejected(file, [box.worktree, box.library, root]);
	expect(probe.beforeOpen).not.toHaveBeenCalled();
});

it.each(['checkout', 'linked worktree', 'bare repository', 'reserved metadata'])(
	'refuses a credential inside a %s outside all managed roots',
	async kind => {
		await using box = await createSandbox();
		let root = box.worktree;
		if (kind === 'checkout') await initRepository(root, {commit: false});
		if (kind === 'linked worktree') await writeFile(path.join(root, '.git'), 'gitdir: ../missing\n');
		if (kind === 'bare repository') root = await createBareRemote(box.root);
		const dir = path.join(root, kind === 'reserved metadata' ? '.GiT' : 'nested', 'private');
		await mkdir(dir, {recursive: true});
		probe.file = await fixture(dir);
		await rejected(probe.file);
		expect(probe.beforeOpen).not.toHaveBeenCalled();
	},
);

it('rejects replacement between inspection and opening before reading any bytes', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	probe.file = file;
	probe.beforeOpen.mockImplementationOnce(async () => {
		await rename(file, file + '.old');
		await fixture(box.root);
	});
	await rejected(file);
	expect(probe.handle?.fd).toBe(-1);
	expect(probe.afterRead).not.toHaveBeenCalled();
});

it('refuses a new checkout at open before reading credential bytes', async () => {
	await using box = await createSandbox();
	probe.file = await fixture(box.root);
	probe.beforeOpen.mockImplementationOnce(async () => {
		await mkdir(path.join(box.root, '.git'));
	});
	await rejected(probe.file);
	await expect(probe.beforeOpen.mock.results[0]?.value).resolves.toBeUndefined();
	expect(probe.handle?.fd).toBe(-1);
	expect(probe.afterRead).not.toHaveBeenCalled();
});

it.runIf(!windows)('never follows a file symlink substituted at open', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	probe.file = file;
	probe.beforeOpen.mockImplementationOnce(async () => {
		await rename(file, file + '.old');
		await symlink(file + '.old', file);
	});
	await rejected(file);
	await expect(probe.beforeOpen.mock.results[0]?.value).resolves.toBeUndefined();
	expect(probe.handle).toBeUndefined();
	expect(probe.afterRead).not.toHaveBeenCalled();
});

it.each(['replacement', 'growth', 'new hard link', 'Git marker', 'redirected root', 'read failure'])(
	'discards bytes and closes the open file after %s during a read',
	async fault => {
		await using box = await createSandbox();
		const directory = path.join(box.root, 'private');
		await mkdir(directory);
		const file = await fixture(directory);
		probe.file = file;
		probe.afterRead.mockImplementationOnce(async () => {
			if (fault === 'replacement') {
				await rename(file, file + '.old');
				await fixture(directory);
			}
			if (fault === 'growth') await appendFile(file, 'x');
			if (fault === 'new hard link') await link(file, file + '.alias');
			if (fault === 'Git marker') await mkdir(path.join(directory, '.git'));
			if (fault === 'redirected root') await linkDirectory(directory, box.library);
			if (fault === 'read failure') throw new Error('synthetic private failure ' + file);
		});
		await rejected(file, [box.library]);
		expect(probe.afterRead).toHaveBeenCalled();
		if (fault !== 'read failure') await expect(probe.afterRead.mock.results[0]?.value).resolves.toBeUndefined();
		expect(probe.afterRead.mock.calls[0]?.[0].every(byte => byte === 0)).toBe(true);
		expect(probe.handle?.fd).toBe(-1);
	},
);

it.runIf(!windows)('detects a new parent even when the same file is moved back under its original name', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.worktree);
	probe.file = file;
	probe.afterRead.mockImplementationOnce(async () => {
		await rename(box.worktree, box.library);
		await mkdir(box.worktree);
		await rename(path.join(box.library, path.basename(file)), file);
	});
	await rejected(file);
	await expect(probe.afterRead.mock.results[0]?.value).resolves.toBeUndefined();
});

it('accepts the local Administrator alias only for the matching local account', () => {
	const sid = 'S-1-5-21-123-456-789-500';
	const groups = '"Other","Group","S-1-5-32-544","Enabled"\r\n"Local","Group","S-1-5-113","Enabled"\r\n';
	const local = {sid, groups};
	const owner = 'D:PAI(A;;RC;;;OW)';
	const alias = '(A;;FR;;;LA)';
	const check = (account: typeof local, entries: string) => assertWindowsCredentialAcl(owner + entries, account);

	check(local, alias);
	check(local, '(A;;FA;;;LA)(A;;FR;;;SY)(A;;FA;;;BA)');
	check({sid, groups: ''}, '(A;;FR;;;' + sid + ')');
	for (const account of [
		{sid, groups: ''},
		{sid, groups: '"Admin","Group","S-1-5-32-544","Enabled"'},
		{sid, groups: '"S-1-5-113","Group","S-1-5-32-544","Enabled"'},
		{sid, groups: '"Local","Group","S-1-5-1130","Enabled"'},
		{sid: 'S-1-5-21-123-456-789-1001', groups},
		{sid: 'S-1-5-32-500', groups},
	]) {
		expect(() => check(account, alias)).toThrow(RepoLibError);
		expect(() => check(account, '(A;;FR;;;' + account.sid + ')' + alias)).toThrow(RepoLibError);
	}
	expect(() => check(local, alias + '(A;;FR;;;WD)')).toThrow(RepoLibError);
	expect(() => check(local, '(A;;FW;;;LA)')).toThrow(RepoLibError);
	expect(() => assertWindowsCredentialAcl('D:P' + alias, local)).toThrow(RepoLibError);
});

it.runIf(windows)('requires a protected Windows DACL with an owner restriction and no other data readers', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	await protect(file, false);
	await rejected(file);
	await acl(file, '/grant:r', '*S-1-3-4:(RC)', '*S-1-5-18:F', '*S-1-5-32-544:F');
	await expect(read(file)).resolves.toEqual(Buffer.from('synthetic passphrase'));
	await acl(file, '/grant:r', '*S-1-1-0:R');
	await rejected(file);
	await protect(file);
	await acl(file, '/inheritance:e');
	await rejected(file);
});

it.runIf(windows)('rechecks Windows permissions after reading and refuses streams and device paths', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	for (const target of [file + ':stream', path.toNamespacedPath(file), path.join(box.root, 'NUL')])
		await rejected(target);
	probe.file = file;
	probe.afterRead.mockImplementationOnce(() => acl(file, '/grant:r', '*S-1-1-0:R'));
	await rejected(file);
	await expect(probe.afterRead.mock.results[0]?.value).resolves.toBeUndefined();
	expect(probe.handle?.fd).toBe(-1);
	await unlink(file);
});

it.runIf(windows)('rejects a Windows ACL widened at open before reading any bytes', async () => {
	await using box = await createSandbox();
	const file = await fixture(box.root);
	probe.file = file;
	probe.beforeOpen.mockImplementationOnce(() => acl(file, '/grant:r', '*S-1-1-0:R'));
	await rejected(file);
	await expect(probe.beforeOpen.mock.results[0]?.value).resolves.toBeUndefined();
	expect(probe.handle?.fd).toBe(-1);
	expect(probe.afterRead).not.toHaveBeenCalled();
});
