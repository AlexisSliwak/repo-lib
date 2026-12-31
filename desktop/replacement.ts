import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, createReadStream} from 'node:fs';
import {access, copyFile, cp, lstat, mkdtemp, readdir, readlink, rename, rm, rmdir, unlink} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual, promisify} from 'node:util';
import {
	activeConfig,
	assertCanonicalConfig,
	ConfigError,
	getConfigPath,
	loadConfigFile,
	protectedWorkspaceRoots,
	type ConfigFile,
} from '../src/core/config.js';
import {assertSafePath, fileState, readCapturedBytes} from '../src/core/filesystem.js';
import {rootsOverlap} from '../src/core/path-policy.js';
import {
	appPaths,
	canOpenWorkspace,
	installation,
	installationStamp,
	installedFormats,
	safeInstallParent,
	type InstallReceipt,
} from './installer.js';
import {
	canUpdate,
	desktopIncompatibility,
	downloadVerified,
	platformAsset,
	UpdateError,
	type Release,
	type Request,
} from './releases.js';

const execute = promisify(execFile);
const files = appPaths(process.platform, process.arch);
const relativeBinary = files.binary.slice(files.base.length + 1);
const relativeManifest = files.manifest.slice(files.base.length + 1);
const mac = process.platform === 'darwin';
const changed = () =>
	new UpdateError('The app or update files changed. Keep using this version and check for updates again.');
const unavailable = () =>
	new UpdateError(
		'Repo Lib cannot replace this installation. Check its location and write permissions, then try again.',
	);

export interface RunningApp {
	executable: string;
	version: string;
	userData: string;
}

export interface UpdatePlan extends RunningApp {
	receipt: InstallReceipt;
	workspace: string;
	customProfile: boolean;
}

export function applicationRoot(executable: string) {
	return mac ? path.resolve(path.dirname(executable), '../..') : path.dirname(executable);
}

export async function readWorkspaceFile() {
	try {
		return await loadConfigFile();
	} catch (error) {
		if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') return null;
		throw error;
	}
}

export async function workspaceSnapshot(config: ConfigFile | null) {
	const roots = [getConfigPath(), ...(config ? await protectedWorkspaceRoots(config) : [])];
	return {
		roots,
		stamp: createHash('sha256')
			.update(JSON.stringify([config, roots]))
			.digest('hex'),
	};
}

// An updater must never retire a directory containing unrelated files, including
// private files tucked inside an unpacked runtime. Never follow junctions.
async function packageInventory(root: string) {
	if (mac) {
		await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', root]);
		return [];
	}
	const index = 'repo-lib-files.json';
	const inventory = path.join(root, index);
	const state = await fileState(inventory, 'source');
	if (!state || state.size > 1024n * 1024n) throw unavailable();
	const expected: unknown = JSON.parse((await readCapturedBytes(inventory, state)).toString());
	const actual: string[] = [],
		uninstall: string[] = [];
	async function visit(directory: string, prefix: string) {
		for (const entry of await readdir(directory, {withFileTypes: true})) {
			const name = prefix + entry.name;
			if ((!entry.isFile() && !entry.isDirectory()) || entry.name.toLowerCase() === '.git') throw unavailable();
			if (name === index) continue;
			if (process.platform === 'win32' && entry.isFile() && /^unins\d{3}\.(?:exe|dat|msg)$/iu.test(name)) {
				uninstall.push(name);
				continue;
			}
			actual.push(name);
			if (entry.isDirectory()) await visit(path.join(directory, entry.name), name + '/');
		}
	}
	await visit(root, '');
	if (!isDeepStrictEqual(actual.sort(), expected))
		throw new UpdateError(
			'The application folder contains added or missing files. Move personal files out of it before updating.',
		);
	return uninstall;
}

// Verify the actual copy that will take the original path. A metadata
// receipt detects later modifications, but cannot establish copy fidelity.
async function contents(root: string, omit: string[] = []) {
	const hash = createHash('sha256');
	async function visit(directory: string) {
		for (const name of (await readdir(directory)).sort()) {
			if (directory === root && omit.includes(name)) continue;
			const file = path.join(directory, name);
			const info = await lstat(file);
			const relative = path.relative(root, file);
			if (info.isDirectory()) {
				hash.update(JSON.stringify([relative, 'directory']));
				await visit(file);
			} else if (info.isFile()) {
				hash.update(JSON.stringify([relative, 'file', info.size]));
				for await (const chunk of createReadStream(file)) hash.update(chunk);
			} else if (mac && info.isSymbolicLink()) {
				hash.update(JSON.stringify([relative, 'link', await readlink(file)]));
			} else throw changed();
		}
	}
	await visit(root);
	return hash.digest('hex');
}

async function checkApp(root: string, version: string) {
	const executable = path.join(root, relativeBinary);
	await assertSafePath(root, executable, {allowMissing: false});
	const manifest = path.join(root, relativeManifest);
	const formats = await installedFormats(root, manifest, version);
	const main = path.join(path.dirname(manifest), 'desktop', 'main.js');
	await assertSafePath(root, main, {allowMissing: false});
	if (!(await fileState(main, 'source'))?.size || !(await fileState(executable, 'source'))?.size) throw changed();
	await access(executable, constants.X_OK);
	return formats;
}

export async function updateTarget(app: RunningApp, roots: string[]) {
	const root = applicationRoot(app.executable);
	if (
		path.join(root, relativeBinary) !== app.executable ||
		path.dirname(root) === root ||
		[app.userData, ...roots].some(other => rootsOverlap(root, other))
	)
		throw unavailable();
	await safeInstallParent(root, roots);
	await checkApp(root, app.version);
	const stamp = await installationStamp(root);
	const uninstall = await packageInventory(root);
	const owner = await packageOwner(root);
	if (!owner) {
		try {
			await access(path.dirname(root), constants.W_OK);
		} catch {
			throw unavailable();
		}
	}
	return {root, stamp, uninstall, owner};
}

type Owner = 'deb' | 'rpm';
type Target = Awaited<ReturnType<typeof updateTarget>>;

async function packageOwner(root: string): Promise<Owner | undefined> {
	if (process.platform !== 'linux' || root !== '/opt/repo-lib') return;
	const binary = path.join(root, relativeBinary);
	try {
		await access('/usr/bin/pkcon', constants.X_OK);
		const options = {timeout: 10000, env: {...process.env, LC_ALL: 'C'}};
		const deb = await execute('/usr/bin/dpkg-query', ['-S', binary], options).catch(() => undefined);
		if (deb?.stdout.trim() === 'repo-lib-desktop: ' + binary) return 'deb';
		const rpm = await execute('/usr/bin/rpm', ['-qf', '--queryformat', '%{NAME}', binary], options);
		if (rpm.stdout.trim() === 'repo-lib-desktop') return 'rpm';
	} catch {
		// System packages must stay under their original package manager.
	}
	throw new UpdateError(
		'This system installation needs PackageKit and a matching Repo Lib package. Check with your system administrator.',
	);
}

function packagePath(receipt: InstallReceipt, owner: Owner) {
	return path.join(
		receipt.directory,
		platformAsset(receipt.version, process.platform, process.arch).replace(/\.tar\.gz$/u, '.' + owner),
	);
}

export async function checkPackage(receipt: InstallReceipt, owner: Owner) {
	const file = packagePath(receipt, owner);
	await assertSafePath(receipt.directory, file, {allowMissing: false});
	const digest = createHash('sha256');
	for await (const chunk of createReadStream(file)) digest.update(chunk);
	if (!receipt.packageDigest || digest.digest('hex') !== receipt.packageDigest) throw changed();
	return file;
}

export async function bindUpdate(
	candidate: InstallReceipt,
	target: Target,
	release: Release,
	signal: AbortSignal,
	progress: (message: string) => void,
	get: Request = fetch,
): Promise<InstallReceipt> {
	const {directory, version, stamp, workspaceFormat, vaultFormat, projectFormat} = candidate;
	const receipt: InstallReceipt = {
		directory,
		version,
		stamp,
		target: target.stamp,
		...(workspaceFormat && release.workspaceFormat === workspaceFormat && {workspaceFormat}),
		...(vaultFormat &&
			release.vaultFormat === vaultFormat &&
			release.workspaceFormat === workspaceFormat && {vaultFormat}),
		...(projectFormat && release.projectFormat === projectFormat && {projectFormat}),
	};
	if (target.owner) {
		const asset = release.installers.find(item => item.format === target.owner);
		const file = packagePath(receipt, target.owner);
		if (!asset || path.basename(file) !== asset.name)
			throw new UpdateError('This release has no matching system package.');
		await downloadVerified(
			{...release, archive: asset},
			file,
			signal,
			loaded => progress('Downloading the system package · ' + Math.floor((loaded * 100) / asset.size) + '%'),
			get,
		);
		receipt.packageDigest = asset.digest;
		await checkPackage(receipt, target.owner);
	}
	return receipt;
}

export function isStagedUpdate(receipt: InstallReceipt, userData: string) {
	const prefix = 'Repo Lib ' + receipt.version + '-';
	const name = path.basename(receipt.directory);
	return (
		!!receipt.target &&
		path.dirname(receipt.directory) === userData &&
		name.startsWith(prefix) &&
		/^[a-zA-Z0-9]{6}$/u.test(name.slice(prefix.length))
	);
}

async function checkStage(app: RunningApp, receipt: InstallReceipt, roots: string[]) {
	if (
		!isStagedUpdate(receipt, app.userData) ||
		[...roots, applicationRoot(app.executable)].some(root => rootsOverlap(receipt.directory, root))
	)
		throw changed();
	await safeInstallParent(receipt.directory, roots);
	return installation(receipt).executable();
}

// Never recursively delete a path read from preferences. Remove only the
// reverified staged bundle and known package, then require an empty folder.
export async function discardUpdate(app: RunningApp, receipt: InstallReceipt, roots: string[]) {
	await checkStage(app, receipt, roots);
	if (receipt.packageDigest) {
		const owner = await packageOwner(applicationRoot(app.executable));
		if (!owner) throw changed();
		await unlink(await checkPackage(receipt, owner));
	}
	await rm(path.join(receipt.directory, files.base), {recursive: true, maxRetries: 5, retryDelay: 200});
	await rmdir(receipt.directory);
}

export async function checkUpdate(plan: UpdatePlan) {
	const {receipt} = plan;
	const config = await readWorkspaceFile();
	if (config) await assertCanonicalConfig(activeConfig(config));
	const {roots, stamp} = await workspaceSnapshot(config);
	if (
		stamp !== plan.workspace ||
		!canOpenWorkspace(config, receipt) ||
		!canUpdate(plan.version, receipt.version) ||
		desktopIncompatibility(receipt.version)
	)
		throw new UpdateError('The workspace or selected version changed. Check the update again.');
	const target = await updateTarget(plan, roots);
	if (target.stamp !== receipt.target || !!target.owner !== !!receipt.packageDigest) throw changed();
	const worker = await checkStage(plan, receipt, roots);
	if (target.owner) await checkPackage(receipt, target.owner);
	const {updateProtocol} = await installedFormats(
		receipt.directory,
		path.join(receipt.directory, files.manifest),
		receipt.version,
	);
	return {target, worker, roots, supportsReceipt: updateProtocol};
}

export type Start = (recovery: boolean) => Promise<'ready' | 'pending'>;

// Windows can keep old DLLs open briefly after the main process exits.
async function move(from: string, to: string) {
	for (let attempt = 0; ; attempt++) {
		try {
			await lstat(to);
			throw changed();
		} catch (error) {
			if (!isErrorCode(error, 'ENOENT')) throw error;
		}
		try {
			await rename(from, to);
			return;
		} catch (error) {
			if (attempt >= 30 || !isErrorCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error;
			await delay(200);
		}
	}
}

function isErrorCode(error: unknown, ...codes: string[]) {
	return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

async function sameBundle(root: string, stamp: string) {
	await assertSafePath(root, root, {allowRoot: true, allowMissing: false});
	if ((await installationStamp(root, true)) !== stamp) throw changed();
}

async function launchChecked(plan: UpdatePlan, start: Start) {
	const root = applicationRoot(plan.executable);
	const formats = await checkApp(root, plan.receipt.version);
	const config = await readWorkspaceFile();
	if (
		!canOpenWorkspace(config, {version: plan.receipt.version, ...formats}) ||
		(await workspaceSnapshot(config)).stamp !== plan.workspace
	)
		throw changed();
	return start(false);
}

async function systemUpdate(plan: UpdatePlan, owner: Owner, start: Start) {
	const {target} = await checkUpdate(plan);
	if (target.owner !== owner) throw changed();
	const file = await checkPackage(plan.receipt, owner);
	// PackageKit owns the transaction and the authorization prompt. The
	// Electron worker never runs as root or overwrites /opt itself.
	await execute('/usr/bin/pkcon', ['-y', '--allow-downgrade', 'install-local', file], {maxBuffer: 1024 * 1024});
	return launchChecked(plan, start);
}

// Complete the potentially slow copy and permission checks while the old app is
// still open. Only the two same-volume renames need a closed application.
export async function prepareReplacement(plan: UpdatePlan) {
	const {target, roots} = await checkUpdate(plan);
	const {root, owner} = target;
	const before = await installationStamp(root, true);
	const recover = async (start: Start) => {
		await sameBundle(root, before);
		await checkApp(root, plan.version);
		await start(true);
	};
	if (owner)
		return {
			recover,
			cancel: async () => {},
			apply: (start: Start) => systemUpdate(plan, owner, start),
		};

	const source = path.join(plan.receipt.directory, files.base);
	const scratch = await mkdtemp(path.join(path.dirname(root), '.repo-lib-update-'));
	const identity = await lstat(scratch, {bigint: true});
	const next = path.join(scratch, files.base);
	const previous = path.join(scratch, 'previous');
	const checkScratch = async () => {
		if (roots.some(root => rootsOverlap(root, scratch))) throw changed();
		const state = await safeInstallParent(scratch, roots);
		if (state.dev !== identity.dev || state.ino !== identity.ino) throw changed();
	};
	let after: string | undefined;
	const cancel = async () => {
		await checkScratch();
		if (after) await sameBundle(next, after);
		await rm(next, {recursive: true, force: true, maxRetries: 5});
		await rmdir(scratch);
	};
	try {
		await checkScratch();
		if (mac) {
			await execute('/usr/bin/ditto', [source, next]);
			await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', next]);
		} else {
			await cp(source, next, {recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true});
			// The per-user Inno uninstaller is installation-specific. Its
			// registration and shortcut already address the original path.
			for (const file of target.uninstall)
				await copyFile(path.join(root, file), path.join(next, file), constants.COPYFILE_EXCL);
		}
		await checkApp(next, plan.receipt.version);
		const copied = await installationStamp(next, true);
		after = copied;
		const [expected, actual] = await Promise.all([contents(source), contents(next, target.uninstall)]);
		if (actual !== expected) throw changed();
		await checkUpdate(plan);
		return {
			recover,
			cancel,
			async apply(start: Start) {
				await checkUpdate(plan);
				await checkScratch();
				await sameBundle(next, copied);
				await sameBundle(root, before);
				await move(root, previous);
				let activated = false;
				let result: Awaited<ReturnType<Start>>;
				try {
					await move(next, root);
					activated = true;
					await sameBundle(previous, before);
					await sameBundle(root, copied);
					result = await launchChecked(plan, start);
				} catch (error) {
					await checkScratch();
					await sameBundle(previous, before);
					if (activated) {
						await sameBundle(root, copied);
						await move(root, next);
					}
					await move(previous, root);
					await sameBundle(root, before);
					throw error;
				}
				// Never roll back underneath a running process. A build without a
				// startup acknowledgement keeps the recovery copy.
				if (result === 'ready') {
					try {
						await checkScratch();
						await sameBundle(previous, before);
						await rm(previous, {recursive: true, maxRetries: 5});
						await rmdir(scratch);
					} catch {
						// Leave an unconfirmed backup alone after a successful launch.
					}
				}
				return result;
			},
		};
	} catch (error) {
		await cancel().catch(() => {});
		throw error;
	}
}
