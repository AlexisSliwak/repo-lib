// Exercise the actual updater on each native runner without networking,
// launching a second instance or pointing it at a real workspace.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {appendFile, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {cacheRelease, installation, installRelease} from '../desktop-out/app/desktop/installer.js';
import {
	platformAsset,
	releaseChannel,
	vaultFormat,
	workspaceFormat,
	projectFormat,
} from '../desktop-out/app/desktop/releases.js';
import {
	applicationRoot,
	bindUpdate,
	checkPackage,
	prepareReplacement,
	updateTarget,
	workspaceSnapshot,
} from '../desktop-out/app/desktop/replacement.js';
import {releaseFiles} from './release-assets.mjs';
import {output} from './stage-desktop.mjs';
import {verifyDesktop} from './verify-desktop.mjs';

const [archive, version] = process.argv.slice(2);
const name = platformAsset(version, process.platform, process.arch);
if (path.basename(archive) !== name) throw new Error('Updater verification needs the native portable archive.');
// Check the native job's actual downloads and multi-file checksum list before upload.
const directory = path.dirname(archive);
const files = releaseFiles(version).get(`${process.platform}-${process.arch}`);
assert.deepEqual((await readdir(directory)).sort(), [...files, 'SHA256SUMS'].sort());
const manifest = await readFile(path.join(directory, 'SHA256SUMS'));
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'repo-lib-updater-')));
try {
	process.env.REPO_LIB_CONFIG = path.join(root, 'config.json');
	const profile = await mkdtemp(path.join(root, 'profile-'));
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(archive)) hash.update(chunk);
	const digest = hash.digest('hex');
	const metadata = {
		version,
		channel: releaseChannel(version),
		workspaceFormat,
		vaultFormat,
		projectFormat,
		installers: [],
		archive: {name, url: 'archive', size: (await stat(archive)).size, digest},
		sums: {
			url: 'sums',
			name: 'SHA256SUMS',
			size: manifest.length,
			digest: createHash('sha256').update(manifest).digest('hex'),
		},
	};
	const get = async url => {
		if (url === 'sums') return new Response(manifest);
		if (url !== 'archive') throw new Error('Unexpected update request.');
		return new Response(Readable.toWeb(createReadStream(archive)));
	};
	const direct = await installRelease(metadata, root, [], AbortSignal.timeout(180000), () => {}, get);
	const original = await direct.executable();
	const cached = await cacheRelease(metadata, root, [], AbortSignal.timeout(180000), () => {}, get);
	const installed = await installRelease(
		metadata,
		profile,
		[],
		AbortSignal.timeout(180000),
		() => {},
		async () => {
			throw new Error('Using a verified cached update must work offline.');
		},
		undefined,
		cached,
	);
	await cached.discard();
	const reopened = installation(JSON.parse(JSON.stringify(installed)));
	for (const copy of [direct, installed, reopened]) {
		assert.equal(copy.workspaceFormat, workspaceFormat);
		assert.equal(copy.vaultFormat, vaultFormat);
		assert.equal(copy.projectFormat, projectFormat);
	}
	const binary = await installed.executable();
	assert.notEqual(original, binary);
	assert.equal(await reopened.executable(), binary);
	const resources =
		process.platform === 'darwin'
			? path.join(path.dirname(binary), '..', 'Resources', 'app')
			: path.join(path.dirname(binary), 'resources', 'app');
	await verifyDesktop(path.join(output, 'app'), resources);
	// Use a different source version at the original shortcut path. The real
	// update payload stays intact. Re-seal only this disposable Mac fixture.
	const running = {executable: original, userData: profile, version: '0.0.0'};
	const current = applicationRoot(original);
	const manifestPath = path.join(
		current,
		process.platform === 'darwin' ? 'Contents/Resources' : 'resources',
		'app',
		'package.json',
	);
	const originalPackage = JSON.parse(await readFile(manifestPath, 'utf8'));
	const baseline = JSON.stringify({...originalPackage, version: running.version});
	await writeFile(manifestPath, baseline);
	if (process.platform === 'darwin')
		execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', current]);
	if (process.platform === 'win32') await writeFile(path.join(current, 'unins000.dat'), 'per-user installation record');
	// Check both real system packages without requiring privileges or changing
	// the runner. Only the native package manager can install these in /opt.
	if (process.platform === 'linux') {
		const target = await updateTarget(running, (await workspaceSnapshot(null)).roots);
		for (const format of ['deb', 'rpm']) {
			const packageName = name.replace(/\.tar\.gz$/u, '.' + format);
			const file = path.join(directory, packageName);
			const hash = createHash('sha256');
			for await (const chunk of createReadStream(file)) hash.update(chunk);
			const asset = {name: packageName, format, size: (await stat(file)).size, digest: hash.digest('hex'), url: format};
			const receipt = await bindUpdate(
				reopened,
				{...target, owner: format},
				{...metadata, installers: [asset]},
				AbortSignal.timeout(180000),
				() => {},
				async url => (url === format ? new Response(Readable.toWeb(createReadStream(file))) : get(url)),
			);
			const verified = await checkPackage(receipt, format);
			await appendFile(verified, 'changed');
			await assert.rejects(checkPackage(receipt, format), /files changed/u);
			await rm(verified);
		}
	}
	const prepare = async () => {
		const {roots, stamp} = await workspaceSnapshot(null);
		const target = await updateTarget(running, roots);
		const receipt = await bindUpdate(reopened, target, metadata, AbortSignal.timeout(180000), () => {});
		return prepareReplacement({...running, receipt, workspace: stamp, customProfile: true});
	};
	const interrupted = await prepare();
	await assert.rejects(
		interrupted.apply(async () => {
			assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).version, version);
			throw new Error('Simulated launch failure');
		}),
		/Simulated launch failure/u,
	);
	await interrupted.cancel();
	assert.equal(await readFile(manifestPath, 'utf8'), baseline);
	const verified = await prepare();
	const result = await verified.apply(async () => {
		const installedVersion = execFileSync(original, ['-p', 'require("./package.json").version'], {
			cwd: path.dirname(manifestPath),
			env: {...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: undefined},
			windowsHide: true,
			encoding: 'utf8',
			timeout: 30000,
		});
		assert.equal(installedVersion.trim(), version);
		if (process.platform === 'win32')
			assert.equal(await readFile(path.join(current, 'unins000.dat'), 'utf8'), 'per-user installation record');
		return 'ready';
	});
	assert.equal(result, 'ready');
	await verifyDesktop(path.join(output, 'app'), path.dirname(manifestPath));
	assert.deepEqual(
		(await readdir(direct.directory)).filter(name => name.startsWith('.repo-lib-update-')),
		[],
	);
	// Modifying only the disposable installation must also block relaunch.
	await appendFile(path.join(resources, 'desktop', 'renderer.js'), '\n');
	await assert.rejects(installed.executable(), /installed files changed/u);
	await assert.rejects(reopened.executable(), /installed files changed/u);
	await assert.rejects(direct.executable(), /installed files changed/u);
	console.log(
		`Verified direct and cached installation from ${name}, including same-path launch, rollback and rejection of changed files.`,
	);
} finally {
	await rm(root, {force: true, recursive: true, maxRetries: 5, retryDelay: 100});
}
