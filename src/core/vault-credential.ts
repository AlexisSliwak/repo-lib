import {isUtf8} from 'node:buffer';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import type {BigIntStats} from 'node:fs';
import {lstat, open, opendir, realpath, stat} from 'node:fs/promises';
import {createServer} from 'node:net';
import path from 'node:path';
import {promisify} from 'node:util';
import {RepoLibError} from './errors.js';
import {hasGitProjectBoundary} from './filesystem.js';
import {
	decodePathBytes,
	hasWindowsStreamPath,
	isGitMetadataName,
	isPathInside,
	isWellFormedUnicode,
	payloadPathIdentity,
} from './path-policy.js';
import {nativeStorage} from './vault-context.js';
import {nativeFileStat, readBlock, readFlags, sameFileState} from './vault-io.js';

const maxBytes = 4096;
const windows = process.platform === 'win32';

function invalid(): never {
	throw new RepoLibError(
		'Cannot use REPO_LIB_KEY_FILE. Choose an absolute path to a protected, single-line UTF-8 passphrase file outside all workspaces and Git checkouts.',
	);
}

const execFileAsync = promisify(execFile);
async function windowsTool(tool: 'whoami' | 'icacls', args: string[]) {
	const systemRoot = process.env.SystemRoot;
	if (!systemRoot || !/^[a-z]:\\Windows$/iu.test(systemRoot)) invalid();
	const cwd = path.join(systemRoot, 'System32');
	return execFileAsync(path.join(cwd, tool + '.exe'), args, {
		cwd,
		env: {SystemRoot: systemRoot},
		windowsHide: true,
		shell: false,
		timeout: 5000,
		maxBuffer: 8192,
	});
}

// Unlike lstat, libuv directory entries mark every Windows reparse tag as
// a link. Require the exact long name before entering the next component.
async function checkWindowsEntry(parent: string, name: string) {
	for await (const entry of await opendir(parent)) {
		if (entry.name !== name) continue;
		if (entry.isFile() || entry.isDirectory()) return;
		invalid();
	}
	invalid();
}

// icacls /save emits UTF-16LE SDDL. Use a single-use local pipe so even the
// basename and ACL stay off disk. Reject incomplete, excessive or mixed output.
async function windowsDescriptor(file: string) {
	const pipe = '\\\\.\\pipe\\repo-lib-' + randomUUID();
	const bytes = Buffer.alloc(8192);
	let used = 0;
	let connected = false;
	let complete = false;
	let failed = false;
	const server = createServer(socket => {
		socket.on('error', () => {
			failed = true;
		});
		if (connected) {
			failed = true;
			socket.destroy();
			return;
		}
		connected = true;
		const timer = setTimeout(() => socket.destroy(), 5000);
		socket.on('close', () => clearTimeout(timer));
		socket.on('data', (chunk: Buffer) => {
			if (used + chunk.length > bytes.length) {
				failed = true;
				socket.destroy();
				return;
			}
			used += chunk.copy(bytes, used);
		});
		socket.on('end', () => {
			complete = true;
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.on('error', error => {
				failed = true;
				reject(error);
			});
			server.listen(pipe, resolve);
		});
		await windowsTool('icacls', [file, '/save', pipe, '/L', '/Q']);
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
	if (failed || !complete || used % 2 !== 0) invalid();
	const lines = bytes.toString('utf16le', 0, used).split('\r\n');
	if (lines.length !== 3 || lines[0] !== path.basename(file) || !lines[1] || lines[2] !== '') invalid();
	return lines[1];
}

const administratorSid = /^S-1-5-21-\d+-\d+-\d+-500$/u;

async function windowsUser() {
	const {stdout} = await windowsTool('whoami', ['/user', '/fo', 'csv', '/nh']);
	const sid = /^"[^"\r\n]+","(S-1-\d+(?:-\d+)+)"\r?\n?$/u.exec(stdout)?.[1];
	if (!sid) invalid();
	const groups = administratorSid.test(sid)
		? (await windowsTool('whoami', ['/groups', '/fo', 'csv', '/nh'])).stdout
		: '';
	return {sid, groups};
}

type WindowsAccount = {sid: string; groups: string};

export function assertWindowsCredentialAcl(dacl: string, {sid, groups}: WindowsAccount) {
	const entries = dacl.match(/\([^()]+\)/gu);
	const owner = '(A;;RC;;;OW)';
	const user = ['(A;;FA;;;' + sid + ')', '(A;;FR;;;' + sid + ')'];
	// icacls spells the built-in local Administrator LA. A domain Administrator
	// also has RID 500, so require the local-account SID in the token's SID column.
	if (administratorSid.test(sid) && /^"[^"\r\n]*","[^"\r\n]*","S-1-5-113","[^"\r\n]*"$/mu.test(groups))
		user.push('(A;;FA;;;LA)', '(A;;FR;;;LA)');
	// /save omits ownership. OWNER RIGHTS with READ_CONTROL only removes
	// implicit owner WRITE_DAC. All data access must be explicitly granted.
	if (
		!entries ||
		!['D:P', 'D:PAI'].some(flags => flags + entries.join('') === dacl) ||
		!entries.includes(owner) ||
		!entries.some(entry => user.includes(entry)) ||
		entries.some(entry => entry !== owner && !user.includes(entry) && !/^\(A;;F[AR];;;(?:SY|BA)\)$/u.test(entry))
	)
		invalid();
}

function identity(entry: BigIntStats) {
	return String(entry.dev) + '/' + String(entry.ino);
}

function checkFile(entry: BigIntStats, expected?: BigIntStats) {
	if (
		!entry.isFile() ||
		entry.isSymbolicLink() ||
		entry.nlink !== 1n ||
		entry.size < 1n ||
		entry.size > BigInt(maxBytes + 2) ||
		(expected && !sameFileState(entry, expected))
	)
		invalid();
	if (!windows) {
		const mode = entry.mode & 0o7777n;
		if (!process.geteuid || entry.uid !== BigInt(process.geteuid()) || (mode !== 0o400n && mode !== 0o600n)) invalid();
	}
}

async function inspect(file: string, roots: readonly string[], account: WindowsAccount | undefined) {
	const managed = new Set<string>();
	for (const root of roots) {
		if (!path.isAbsolute(root) || !isWellFormedUnicode(root) || isPathInside(root, file)) invalid();
		try {
			// Compare native directory identities too, including links to managed
			// roots, case aliases and alternate mount paths.
			managed.add(identity(await stat(root, {bigint: true})));
		} catch (error) {
			if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
			continue;
		}
		if (windows) {
			// A junction and its resolved directory can report different device IDs.
			// Recheck both on every pass, including after reading the credential.
			const resolved = decodePathBytes(await realpath(root, {encoding: 'buffer'}));
			if (isPathInside(resolved, file)) invalid();
			if (resolved !== root) managed.add(identity(await lstat(resolved, {bigint: true})));
		}
	}
	const drive = path.parse(file).root;
	const parts = file.slice(drive.length).split(path.sep);
	const parents: string[] = [];
	let cursor = drive;
	for (const part of parts) {
		const directory = await lstat(cursor, {bigint: true});
		const id = identity(directory);
		if (
			!directory.isDirectory() ||
			directory.isSymbolicLink() ||
			managed.has(id) ||
			(await hasGitProjectBoundary(cursor))
		)
			invalid();
		parents.push(id);
		if (windows) await checkWindowsEntry(cursor, part);
		cursor = path.join(cursor, part);
	}
	const entry = await lstat(file, {bigint: true});
	checkFile(entry);
	const canonical = decodePathBytes(await realpath(file, {encoding: 'buffer'}));
	if (managed.has(identity(entry)) || payloadPathIdentity(canonical) !== payloadPathIdentity(file)) invalid();
	if (account) assertWindowsCredentialAcl(await windowsDescriptor(file), account);
	return {entry: await nativeFileStat(file, entry), parents};
}

function credentialPath(input: string) {
	if (!path.isAbsolute(input) || input.includes('\0') || !isWellFormedUnicode(input)) invalid();
	const file = path.resolve(input);
	const parts = (windows ? input.replaceAll('/', '\\') : input).split(path.sep);
	if (parts.some(part => part === '..' || isGitMetadataName(part)) || !parts.at(-1) || parts.at(-1) === '.') invalid();
	if (
		windows &&
		(!/^[a-z]:[\\/]/iu.test(input) ||
			hasWindowsStreamPath(file) ||
			parts
				.slice(1)
				.some(part =>
					/[<>:"|?*\p{Cc}]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(part),
				))
	)
		invalid();
	return file;
}

// Enrolled worktrees in other configuration files are only known after
// authentication. Recheck placement without opening the key file again.
export function assertCredentialOutside(roots: readonly string[], env: NodeJS.ProcessEnv = process.env) {
	const input = env.REPO_LIB_KEY_FILE;
	if (input === undefined) return;
	const file = credentialPath(input);
	if (roots.some(root => isPathInside(root, file))) invalid();
}

// Match the prompt's Unicode whitespace rule without retaining the entire
// passphrase in an immutable string. The input has already passed isUtf8.
function hasText(body: Buffer) {
	for (let start = 0; start < body.length;) {
		let end = start + 1;
		while (end < body.length && (body[end]! & 0xc0) === 0x80) end++;
		if (/\S/u.test(body.toString('utf8', start, end))) return true;
		start = end;
	}
	return false;
}

/** The caller owns the returned bytes and must erase them after key derivation. */
export async function readVaultCredential(
	roots: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer | undefined> {
	const input = env.REPO_LIB_KEY_FILE;
	if (input === undefined) return;
	let bytes: Buffer | undefined;
	try {
		const file = credentialPath(input);
		const account = windows ? await windowsUser() : undefined;
		const inspectPath = () => nativeStorage(() => inspect(file, roots, account));
		const before = await inspectPath();
		await using handle = await open(file, readFlags);
		const recheck = async () => {
			const current = await inspectPath();
			if (!sameFileState(before.entry, current.entry) || before.parents.some((id, i) => id !== current.parents[i]))
				invalid();
			checkFile(await nativeFileStat(file), before.entry);
			checkFile(await handle.stat({bigint: true}), before.entry);
		};
		await recheck();
		// Read exactly the observed size and probe EOF, even across short reads.
		bytes = Buffer.alloc(Number(before.entry.size) + 1);
		let count = await readBlock(handle, bytes);
		if (count !== bytes.length - 1) invalid();
		await recheck();
		if (bytes[count - 1] === 10) {
			count--;
			if (bytes[count - 1] === 13) count--;
		}
		const body = bytes.subarray(0, count);
		if (
			count > maxBytes ||
			!isUtf8(body) ||
			body.includes(0) ||
			body.includes(10) ||
			body.includes(13) ||
			!hasText(body)
		)
			invalid();
		return body;
	} catch {
		bytes?.fill(0);
		invalid();
	}
}
