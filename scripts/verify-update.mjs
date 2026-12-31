// Exercise the actual updater on each native runner without networking,
// launching a second instance or pointing it at a real workspace.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {appendFile, mkdtemp, readFile, readdir, realpath, rm, stat} from 'node:fs/promises';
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
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(archive)) hash.update(chunk);
	const digest = hash.digest('hex');
	const metadata = {
		version,
		channel: releaseChannel(version),
		workspaceFormat,
		vaultFormat,
		projectFormat,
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
		root,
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
	// Modifying only the disposable installation must also block relaunch.
	await appendFile(path.join(resources, 'desktop', 'renderer.js'), '\n');
	await assert.rejects(installed.executable(), /installed files changed/u);
	await assert.rejects(reopened.executable(), /installed files changed/u);
	assert.equal(await direct.executable(), original);
	console.log(`Verified direct and cached installation from ${name}, including recovery after a changed install.`);
} finally {
	await rm(root, {force: true, recursive: true, maxRetries: 5, retryDelay: 100});
}
