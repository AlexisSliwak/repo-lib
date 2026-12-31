import path from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {RecoveryRequiredError} from '../src/core/errors.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstat, mkdtemp, open, readdir, unlink, rmdir} from 'node:fs/promises';
import {needsProjectArchives, type ConfigFile} from '../src/core/config.js';
import {
	assertOutsideGitAdministration,
	assertSafePath,
	checkedPath,
	fileState,
	hasGitProjectBoundary,
	METADATA_CONCURRENCY,
	readCapturedBytes,
	sameFileState,
	type FileState,
} from '../src/core/filesystem.js';
import {isPathInside} from '../src/core/path-policy.js';
import {record} from './preferences.js';
import {
	downloadVerified,
	needsOlderWorkspace,
	platformAsset,
	UpdateError,
	vaultFormat,
	projectFormat,
	workspaceFormat,
	type Release,
	type Request,
} from './releases.js';

export interface WorkspaceBuild {
	version: string;
	workspaceFormat?: unknown;
	vaultFormat?: unknown;
	projectFormat?: unknown;
}

// A plaintext active pair can still have encrypted siblings. Require explicit
// capabilities for the entire registry, including on same-version Nightlies.
export function canOpenWorkspace(file: ConfigFile | null, build: WorkspaceBuild) {
	if (!file) return true;
	if (needsProjectArchives(file) && build.projectFormat !== projectFormat) return false;
	if ('workspaces' in file) {
		if (needsOlderWorkspace(build.version) || build.workspaceFormat !== workspaceFormat) return false;
		return file.format === workspaceFormat || (file.format === vaultFormat && build.vaultFormat === vaultFormat);
	}
	return !file.vault && (file.schemaVersion === 1 || !needsOlderWorkspace(build.version));
}

const execute = promisify(execFile);
function invalid(): never {
	throw new UpdateError(
		'The archive did not contain the expected Repo Lib application. Discard it and check Releases on GitHub.',
	);
}

export function appPaths(platform: NodeJS.Platform, arch: string) {
	const mac = platform === 'darwin';
	const base = mac ? 'Repo Lib.app' : `Repo Lib-${platform}-${arch}`;
	const binary = base + '/' + (mac ? 'Contents/MacOS/Repo Lib' : platform === 'win32' ? 'Repo Lib.exe' : 'Repo Lib');
	const manifest = base + '/' + (mac ? 'Contents/Resources' : 'resources') + '/app/package.json';
	return {base, binary, manifest};
}
export function archiveContents(names: string[], platform: NodeJS.Platform, arch: string) {
	const mac = platform === 'darwin';
	const {base, binary, manifest} = appPaths(platform, arch);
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
const changed = () => new UpdateError('The download folder or its contents changed. Check the update again.');

// Include the Electron runtime and every staged resource. Bundle symlinks have
// their own identity and must never lead the walk outside the new installation.
export async function installationStamp(root: string, movable = false) {
	interface StampNode {
		record: string;
		children?: StampNode[];
	}
	let active = 0;
	const waiting: Array<() => void> = [];
	const withSlot = async <T>(operation: () => Promise<T>): Promise<T> => {
		if (active >= METADATA_CONCURRENCY) await new Promise<void>(resolve => waiting.push(resolve));
		active++;
		try {
			return await operation();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
	async function collect(name: string): Promise<StampNode> {
		const {record, childNames} = await withSlot(async () => {
			const file = await lstat(name, {bigint: true});
			const {dev, ino, mode, size, mtimeNs, ctimeNs} = file;
			// Moving a bundle changes the top directory's name and change time only.
			const record = JSON.stringify([
				movable ? path.relative(root, name) : name,
				...[dev, ino, mode, size, mtimeNs, movable && name === root ? 0n : ctimeNs].map(String),
			]);
			return {record, childNames: file.isDirectory() ? (await readdir(name)).sort() : undefined};
		});
		if (!childNames) return {record};
		const children = await Promise.all(childNames.map(child => collect(path.join(name, child))));
		return {record, children};
	}
	const hash = createHash('sha256');
	function digest(node: StampNode) {
		hash.update(node.record);
		if (node.children) for (const child of node.children) digest(child);
	}
	digest(await collect(root));
	return hash.digest('hex');
}

export interface InstallReceipt {
	directory: string;
	version: string;
	stamp: string;
	/** Only an update bound to this running bundle can be applied in place. */
	target?: string;
	packageDigest?: string;
	workspaceFormat?: typeof workspaceFormat;
	vaultFormat?: typeof vaultFormat;
	projectFormat?: typeof projectFormat;
}

export async function installedFormats(directory: string, manifest: string, version: string) {
	const {entry: metadata} = await checkedPath(directory, manifest, {allowMissing: false});
	if (typeof metadata === 'string' || metadata.size > 16384n) invalid();
	const pkg: unknown = JSON.parse((await readCapturedBytes(manifest, metadata)).toString());
	if (!record(pkg) || pkg.name !== 'repo-lib-desktop' || pkg.version !== version || pkg.main !== 'desktop/main.js')
		invalid();
	return {
		updateProtocol: pkg.updateProtocol === 1,
		workspaceFormat: pkg.workspaceFormat === workspaceFormat ? workspaceFormat : undefined,
		vaultFormat: pkg.vaultFormat === vaultFormat ? vaultFormat : undefined,
		projectFormat: pkg.projectFormat === projectFormat ? projectFormat : undefined,
	};
}

export function installation(receipt: InstallReceipt) {
	const {
		directory,
		stamp,
		version,
		workspaceFormat: expectedFormat,
		vaultFormat: expectedVault,
		projectFormat: expectedProjects,
	} = receipt;
	const files = appPaths(process.platform, process.arch);
	const root = path.join(directory, files.base);
	const binary = path.join(directory, files.binary);
	return {
		...receipt,
		item: process.platform === 'darwin' ? root : binary,
		async executable() {
			try {
				await assertSafePath(directory, binary, {allowMissing: false});
				// A saved receipt cannot grant workspace support absent from the app itself.
				const formats = await installedFormats(directory, path.join(directory, files.manifest), version);
				if (expectedFormat && expectedFormat !== formats.workspaceFormat) throw changed();
				if (expectedProjects && expectedProjects !== formats.projectFormat) throw changed();
				if (expectedVault && (!expectedFormat || expectedVault !== formats.vaultFormat)) throw changed();
				if ((await installationStamp(root)) !== stamp) throw changed();
				return binary;
			} catch {
				throw new UpdateError('The installed files changed or are missing. Check the release again before opening it.');
			}
		},
	};
}

async function unpack(directory: string, release: Release, signal: AbortSignal, checkDownload: () => Promise<void>) {
	const {version} = release;
	const archive = release.archive.name;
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
	const before = await fileState(binary, 'source');
	if (!before?.size || (!windows && !(Number(before.mode) & 0o111))) invalid();
	const formats = await installedFormats(directory, manifest, version);
	const main = path.join(path.dirname(manifest), 'desktop/main.js');
	await assertSafePath(directory, main, {allowMissing: false});
	const script = await fileState(main, 'source');
	if (!script?.size) invalid();
	const root = path.join(directory, files.base);
	return installation({
		directory,
		version,
		stamp: await installationStamp(root),
		...(formats.workspaceFormat && {workspaceFormat}),
		...(formats.projectFormat && release.projectFormat === projectFormat && {projectFormat}),
		// A later conversion may require vault support even for an installation
		// originally reviewed in a plaintext workspace.
		...(formats.workspaceFormat &&
			formats.vaultFormat &&
			release.workspaceFormat === workspaceFormat &&
			release.vaultFormat === vaultFormat && {vaultFormat}),
	});
}

export async function safeInstallParent(parent: string, protectedRoots: readonly string[]) {
	if (!path.isAbsolute(parent) || protectedRoots.some(root => isPathInside(root, parent)))
		throw new UpdateError('The update folder must be outside your worktree, library and current application.');
	await assertSafePath(parent, parent, {allowRoot: true, allowMissing: false});
	await assertOutsideGitAdministration(parent, true);
	if (await hasGitProjectBoundary(parent)) throw new UpdateError('The update folder must be outside Git projects.');
	return lstat(parent, {bigint: true});
}

export interface CachedDownload {
	release: Release;
	copy(destination: string, signal: AbortSignal, created: (identity: Identity) => void): Promise<void>;
	discard(): Promise<void>;
}

// Background work stops at a verified archive. Extraction always uses a fresh
// private directory and rechecks the bytes written there.
async function prepareDownload(
	release: Release,
	parent: string,
	protectedRoots: readonly string[],
	signal: AbortSignal,
	progress: (percent: number) => void,
	get: Request,
	cached?: CachedDownload,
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
	const discard = async () => {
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
			);
		}
	};
	try {
		await checkDirectory();
		const created = (identity: Identity) => {
			own = identity;
		};
		if (cached) {
			if (cached.release.archive.digest !== release.archive.digest || cached.release.version !== release.version)
				throw changed();
			await cached.copy(archive, signal, created);
		} else {
			let previous = -1;
			await downloadVerified(
				release,
				archive,
				signal,
				loaded => {
					const percent = Math.floor((loaded * 100) / release.archive.size);
					if (percent !== previous) progress(percent);
					previous = percent;
				},
				get,
				created,
			);
		}
		// The network digest alone cannot establish which bytes tar will read.
		verified = await ownedArchive();
		progress(100);
		const digest = createHash('sha256');
		for await (const chunk of createReadStream(archive, {signal})) digest.update(chunk);
		if (digest.digest('hex') !== release.archive.digest) throw changed();
		await checkDownload();
		return {archive, directory, checkDownload, ownedArchive, discard};
	} catch (error) {
		await discard();
		if (error instanceof UpdateError || signal.aborted) throw error;
		throw new UpdateError(
			'Download stopped. Check your connection, available space and folder permissions, then try again.',
		);
	}
}

export async function cacheRelease(
	release: Release,
	parent: string,
	protectedRoots: readonly string[],
	signal: AbortSignal,
	progress: (percent: number) => void,
	get: Request = fetch,
): Promise<CachedDownload> {
	const stage = await prepareDownload(release, parent, protectedRoots, signal, progress, get);
	return {
		release,
		discard: stage.discard,
		async copy(destination, signal, created) {
			await stage.checkDownload();
			signal.throwIfAborted();
			const file = await open(destination, 'wx', 0o600);
			try {
				created(await file.stat({bigint: true}));
				await file.writeFile(createReadStream(stage.archive, {signal}), {signal});
				await file.sync();
			} finally {
				await file.close();
			}
			await stage.checkDownload();
		},
	};
}

export async function installRelease(
	release: Release,
	parent: string,
	protectedRoots: readonly string[],
	signal: AbortSignal,
	progress: (status: string) => void,
	get: Request = fetch,
	approvedParent?: Identity,
	cached?: CachedDownload,
) {
	if (cached) progress('Copying the verified download…');
	const stage = await prepareDownload(
		release,
		parent,
		protectedRoots,
		signal,
		percent => {
			progress(percent === 100 ? 'Verifying the saved download…' : `Downloading ${release.channel} · ${percent}%`);
		},
		get,
		cached,
		approvedParent,
	);
	try {
		progress('Checksums match. Unpacking the update…');
		const installed = await unpack(stage.directory, release, signal, stage.checkDownload);
		await stage.ownedArchive();
		signal.throwIfAborted();
		await unlink(stage.archive);
		return installed;
	} catch (error) {
		await stage.discard();
		if (error instanceof UpdateError || signal.aborted) throw error;
		throw new UpdateError(
			'Could not unpack the update. Check available space and the system archive tool, then try again.',
		);
	}
}
