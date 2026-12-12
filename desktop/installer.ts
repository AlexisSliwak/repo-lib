import path from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {RecoveryRequiredError} from '../src/core/errors.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstat, mkdtemp, readdir, readFile, unlink, rmdir} from 'node:fs/promises';
import {
	assertOutsideGitAdministration,
	assertSafePath,
	fileState,
	hasGitProjectBoundary,
	sameFileState,
	type FileState,
} from '../src/core/filesystem.js';
import {isPathInside} from '../src/core/path-policy.js';
import {downloadVerified, platformAsset, UpdateError, type Release, type Request} from './releases.js';

const execute = promisify(execFile);
function invalid(): never {
	throw new UpdateError(
		'The archive did not contain the expected Repo Lib application. Discard it and check Releases on GitHub.',
	);
}

export function archiveContents(names: string[], platform: NodeJS.Platform, arch: string) {
	const mac = platform === 'darwin';
	const base = mac ? 'Repo Lib.app' : `Repo Lib-${platform}-${arch}`;
	const binary = base + '/' + (mac ? 'Contents/MacOS/Repo Lib' : platform === 'win32' ? 'Repo Lib.exe' : 'Repo Lib');
	const manifest = base + '/' + (mac ? 'Contents/Resources' : 'resources') + '/app/package.json';
	if (!names.includes(binary) || !names.includes(manifest)) invalid();
	for (const name of names) {
		const parts = name.replace(/\/$/u, '').split('/');
		if (
			!parts[0] ||
			(parts[0] !== base && !(mac && parts[0] === '__MACOSX')) ||
			parts.some(
				part => !part || part === '.' || part === '..' || /[\\:\p{Cc}]/u.test(part) || part.toLowerCase() === '.git',
			)
		)
			invalid();
	}
	return {base, binary, manifest};
}

interface Identity {
	dev: bigint;
	ino: bigint;
}
function sameIdentity(expected: Identity, current: Identity) {
	return expected.dev === current.dev && expected.ino === current.ino;
}
const changed = () =>
	new UpdateError('The download folder or its contents changed. Choose a different folder and try again.');

// Include the Electron runtime and every staged resource. Bundle symlinks have
// their own identity and must never lead the walk outside the new installation.
async function installedFiles(root: string) {
	const files = new Map<string, FileState>();
	async function visit(name: string) {
		const value = await lstat(name, {bigint: true});
		files.set(name, value);
		if (value.isDirectory()) {
			for (const child of await readdir(name)) await visit(path.join(name, child));
		}
	}
	await visit(root);
	return files;
}

async function unpack(
	directory: string,
	archive: string,
	version: string,
	signal: AbortSignal,
	checkDownload: () => Promise<void>,
) {
	const windows = process.platform === 'win32',
		mac = process.platform === 'darwin';
	const tar = windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
	const options = {
		cwd: directory,
		windowsHide: true,
		signal,
		maxBuffer: 8 * 1024 * 1024,
		timeout: 180000,
		env: {...process.env, TAR_OPTIONS: undefined, TAPE: undefined, GZIP: undefined},
	};
	// List only after verifying the archive. Extract into an exclusive directory,
	// never into an existing install. macOS bundles also need their resource forks.
	const listing = await execute(tar, ['-tf', archive], options);
	const files = archiveContents(listing.stdout.split(/\r?\n/u).filter(Boolean), process.platform, process.arch);
	await checkDownload();
	if (mac) {
		await execute('/usr/bin/ditto', ['-x', '-k', archive, '.'], options);
		await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', files.base], options);
	} else {
		await execute(tar, ['-x', '--no-same-owner', '-f', archive], options);
	}
	const binary = path.join(directory, files.binary),
		manifest = path.join(directory, files.manifest);
	await assertSafePath(directory, binary, {allowMissing: false});
	await assertSafePath(directory, manifest, {allowMissing: false});
	const before = await fileState(binary, 'source');
	const metadata = await fileState(manifest, 'source');
	if (!before || !before.size || !metadata || metadata.size > 16384n || (!windows && !(Number(before.mode) & 0o111)))
		invalid();
	const pkg = JSON.parse(await readFile(manifest, 'utf8'));
	if (pkg?.name !== 'repo-lib-desktop' || pkg.version !== version || pkg.main !== 'desktop/main.js') invalid();
	const main = path.join(path.dirname(manifest), 'desktop/main.js');
	await assertSafePath(directory, main, {allowMissing: false});
	const script = await fileState(main, 'source');
	if (!script?.size) invalid();
	const root = path.join(directory, files.base);
	const approved = await installedFiles(root);
	return {
		directory,
		version,
		item: mac ? root : binary,
		async executable() {
			try {
				await assertSafePath(directory, binary, {allowMissing: false});
				const current = await installedFiles(root);
				if (
					approved.size !== current.size ||
					[...approved].some(([file, state]) => !sameFileState(state, current.get(file) ?? null))
				)
					throw changed();
				return binary;
			} catch {
				throw new UpdateError('The installed files changed or are missing. Check the release again before opening it.');
			}
		},
	};
}

export async function safeInstallParent(parent: string, protectedRoots: readonly string[]) {
	if (!path.isAbsolute(parent) || protectedRoots.some(root => isPathInside(root, parent)))
		throw new UpdateError('Choose a folder outside your worktree, library and current application.');
	await assertSafePath(parent, parent, {allowRoot: true, allowMissing: false});
	await assertOutsideGitAdministration(parent, true);
	if (await hasGitProjectBoundary(parent)) throw new UpdateError('Choose a folder outside Git projects.');
	return lstat(parent, {bigint: true});
}

export async function installRelease(
	release: Release,
	parent: string,
	protectedRoots: readonly string[],
	signal: AbortSignal,
	progress: (status: string) => void,
	get: Request = fetch,
	approvedParent?: Identity,
) {
	if (
		release.archive.name !== platformAsset(release.version, process.platform, process.arch) ||
		!/^[a-z0-9.-]+$/u.test(release.version)
	)
		invalid();
	const parentState = await safeInstallParent(parent, protectedRoots);
	if (approvedParent && !sameIdentity(approvedParent, parentState)) throw changed();
	signal.throwIfAborted();
	const directory = await mkdtemp(path.join(parent, 'Repo Lib ' + release.version + '-'));
	const original = await lstat(directory, {bigint: true});
	const archive = path.join(directory, release.archive.name);
	let own: Identity | undefined;
	let verified: FileState | undefined;
	const checkDirectory = async () => {
		const now = await safeInstallParent(directory, protectedRoots);
		if (!sameIdentity(original, now)) throw changed();
	};
	const ownedArchive = async () => {
		await checkDirectory();
		const state = await fileState(archive, 'source');
		if (!state || !own || !sameIdentity(own, state) || (verified && !sameFileState(verified, state))) throw changed();
		return state;
	};
	const checkDownload = async () => {
		await ownedArchive();
		if ((await readdir(directory)).length !== 1) throw changed();
		signal.throwIfAborted();
	};
	let extracting = false;
	try {
		await checkDirectory();
		let previous = -1;
		await downloadVerified(
			release,
			archive,
			signal,
			loaded => {
				const percent = Math.floor((loaded * 100) / release.archive.size);
				if (percent !== previous) progress(`Downloading ${release.channel} · ${percent}%`);
				previous = percent;
			},
			get,
			identity => {
				own = identity;
			},
		);
		// The network digest alone cannot establish which bytes tar will read.
		verified = await ownedArchive();
		progress('Verifying the saved download…');
		const digest = createHash('sha256');
		for await (const chunk of createReadStream(archive, {signal})) digest.update(chunk);
		if (digest.digest('hex') !== release.archive.digest) throw changed();
		await checkDownload();
		progress('Checksums match. Unpacking the portable app…');
		extracting = true;
		const installed = await unpack(directory, release.archive.name, release.version, signal, checkDownload);
		await ownedArchive();
		signal.throwIfAborted();
		await unlink(archive);
		return installed;
	} catch (error) {
		// Never remove a substituted file or recursively delete a partial install.
		try {
			await checkDirectory();
			if (own) {
				await ownedArchive();
				await unlink(archive);
			}
			await rmdir(directory);
		} catch {
			throw new RecoveryRequiredError(
				`Installation stopped. Your running app is unchanged. Inspect the unfinished folder before removing it:\n${directory}`,
				signal.aborted ? 130 : 1,
				{cause: error},
			);
		}
		if (error instanceof UpdateError || signal.aborted) throw error;
		throw new UpdateError(
			extracting
				? 'Could not unpack the build. Check that the system archive tool is available and try another folder.'
				: 'Download stopped. Check your connection, available space and folder permissions, then try again.',
		);
	}
}
