import {workflowFailure} from '../desktop/workflow-failure.js';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {createSandbox, linkDirectory, type Sandbox} from './helpers.js';
import {
	canUpdate,
	latestRelease,
	needsOlderWorkspace,
	platformAsset,
	releaseChannel,
	repository,
	downloadVerified,
	type Request,
	type Release,
} from '../desktop/releases.js';
import {Updater, type UpdateStatus} from '../desktop/updater.js';
import {
	archiveContents,
	cacheRelease,
	canOpenWorkspace,
	installation,
	installRelease,
	safeInstallParent,
	type InstallReceipt,
} from '../desktop/installer.js';
import {createConfig, protectedWorkspaceRoots, workspaceRegistry, workspaceRoots} from '../src/core/config.js';
import {defaults} from '../desktop/preferences.js';

const stable = '0.2.0',
	nightly = '0.3.0-nightly-202612120922-gdddddddddd';
const projectFormat = 'repo-lib-projects-3';
const vaultCapabilities = {workspaceFormat: 'repo-lib-workspaces-1', vaultFormat: 'repo-lib-vaults-1'} as const;
const vault = {id: 'a'.repeat(32), member: '1'.repeat(32)};
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const sample = 'workspace-free archive';
function fixture(version = stable, platform: NodeJS.Platform = 'linux', arch = 'x64', bytes: string | Buffer = sample) {
	const name = platformAsset(version, platform, arch);
	const manifest = digest(bytes) + ' *' + name + '\n';
	const asset = (name: string, body: string | Buffer) => ({
		name,
		size: Buffer.byteLength(body),
		digest: 'sha256:' + digest(body),
		state: 'uploaded',
		browser_download_url: repository + '/releases/download/v' + version + '/' + name,
	});
	return {
		manifest,
		info: {
			tag_name: 'v' + version,
			target_commitish: 'd'.repeat(40),
			published_at: '2026-12-12T12:00:00Z',
			draft: false,
			prerelease: version.includes('nightly'),
			assets: [asset(name, bytes), asset('SHA256SUMS', manifest)],
		},
	};
}
const valid = async (version: string) => {
	const {info} = fixture(version);
	return latestRelease(
		releaseChannel(version),
		new AbortController().signal,
		async () => Response.json(info.prerelease ? [info] : info),
		'linux',
		'x64',
	);
};
it('uses Latest for stable and filters the release list by published nightly, channel, time and matching commit', async () => {
	const calls: string[] = [];
	const older = fixture(nightly.replace('0922', '0112')).info;
	const get: Request = async (url, options) => {
		expect(options?.credentials).toBe('omit');
		expect(options?.redirect).toBe('manual');
		calls.push(url.toString());
		return Response.json(
			url.toString().endsWith('/latest')
				? fixture().info
				: [
						fixture().info,
						{...older, published_at: '2026-12-12T01:12:00Z'},
						{...older, draft: true},
						{...older, target_commitish: 'a'.repeat(40)},
						{...older, tag_name: 'v0.4.0-beta'},
						{...older, tag_name: 'v' + nightly.replace('1212', '1344')},
						fixture(nightly).info,
					],
		);
	};
	const signal = new AbortController().signal;
	expect((await latestRelease('Stable', signal, get, 'linux', 'x64')).version).toBe(stable);
	expect((await latestRelease('Nightly', signal, get, 'linux', 'x64')).version).toBe(nightly);
	expect(calls).toEqual([
		'https://api.github.com/repos/AlexisSliwak/repo-lib/releases/latest',
		'https://api.github.com/repos/AlexisSliwak/repo-lib/releases?per_page=100&page=1',
	]);
});
it('can look beyond the first page and reports no available builds without changing channels', async () => {
	const get: Request = async url =>
		Response.json(
			String(url).endsWith('=1') ? Array.from({length: 100}, () => fixture().info) : [fixture(nightly).info],
		);
	expect((await latestRelease('Nightly', new AbortController().signal, get, 'linux', 'x64')).version).toBe(nightly);
	await expect(
		latestRelease('Nightly', new AbortController().signal, async () => Response.json([fixture().info])),
	).rejects.toThrow(/No published Nightly/);
});
it.each(['0.3.0', nightly])('reads only the exact workspace marker from the selected %s release', async version => {
	const {info} = fixture(version);
	const marker = '<!-- repo-lib-workspaces-1 -->';
	const vault = '<!-- repo-lib-vaults-1 -->';
	const check = (body: unknown) =>
		latestRelease(
			releaseChannel(version),
			new AbortController().signal,
			async () =>
				Response.json(
					info.prerelease
						? [
								{...info, body},
								{...info, draft: true, body: marker + '\n' + vault},
							]
						: {...info, body},
				),
			'linux',
			'x64',
		);
	const release = await check(`## What’s new\r\n**Faster** updates\r\n${marker}\r\n## Desktop installers\r\nTable`);
	expect(release.workspaceFormat).toBe('repo-lib-workspaces-1');
	expect(release.vaultFormat).toBeUndefined();
	const encrypted = await check(`## What’s new\r\nUpdates\r\n${marker}\r\n${vault}\r\n## Desktop installers\r\nTable`);
	expect(encrypted).toMatchObject(vaultCapabilities);
	expect(encrypted.notes).toBe('Updates');
	expect(encrypted.projectFormat).toBeUndefined();
	expect((await check('<!-- repo-lib-projects-3 -->')).projectFormat).toBe(projectFormat);
	expect((await check('<!-- repo-lib-projects-30 -->')).projectFormat).toBeUndefined();
	for (const malformed of [
		'repo-lib-vaults-1',
		'<!-- repo-lib-vaults-10 -->',
		'<!--repo-lib-vaults-1-->',
		'<!-- repo-lib-vaults-1\u200b -->',
	])
		expect((await check(marker + '\n' + malformed)).vaultFormat).toBeUndefined();
	expect((await check([marker, vault])).vaultFormat).toBeUndefined();
	expect(release.notes).toBe('Faster updates');
	expect((await check('Changes\n<!-- unfinished comment')).notes).toBe('Changes');
	expect((await check(`${marker}\n## Desktop installers\nTable\n## In this nightly\nChanges`)).notes).toBe('Changes');
	for (const body of [
		null,
		[marker],
		'repo-lib-workspaces-1',
		'<!-- repo-lib-workspaces-10 -->',
		'<!--repo-lib-workspaces-1-->',
		'<!-- repo-lib-workspaces-1\u200b -->',
	])
		expect((await check(body)).workspaceFormat).toBeUndefined();
});
it('accepts each native target and rejects missing or mismatched downloads', async () => {
	for (const platform of ['linux', 'win32', 'darwin'] as const) {
		for (const arch of ['x64', 'arm64']) {
			const {info} = fixture(stable, platform, arch);
			const result = await latestRelease(
				'Stable',
				new AbortController().signal,
				async () => Response.json(info),
				platform,
				arch,
			);
			expect(result.archive.name).toMatch(new RegExp(arch + (platform === 'linux' ? '.tar.gz' : '.zip') + '$'));
			expect(result.archive.name).toContain(
				platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux',
			);
		}
	}
	expect(() => platformAsset(stable, 'linux', 'ia32')).toThrow(/device/);
	expect(() => platformAsset(stable, 'freebsd', 'x64')).toThrow(/device/);
	const {info} = fixture();
	const [archive, sums] = info.assets;
	for (const assets of [
		[archive],
		[archive, archive, sums],
		...[
			{state: 'open'},
			{size: 0},
			{size: 1e10},
			{digest: 'bad'},
			{browser_download_url: 'https://github.com/other/other'},
		].map(fields => [{...archive, ...fields}, sums]),
	]) {
		await expect(
			latestRelease(
				'Stable',
				new AbortController().signal,
				async () => Response.json({...info, assets}),
				'linux',
				'x64',
			),
		).rejects.toThrow(/verified download/);
	}
});
it('allows channel changes without downgrading within a channel, and flags pre-profile workspaces', () => {
	expect(canUpdate(nightly, stable)).toBe(true);
	expect(canUpdate(stable, nightly)).toBe(true);
	expect(canUpdate('0.2.10', '0.2.9')).toBe(false);
	expect(canUpdate('0.1.9', stable)).toBe(true);
	expect(canUpdate(nightly, nightly)).toBe(false);
	expect(canUpdate(nightly, nightly.replace('0922', '0923'))).toBe(true);
	expect(canUpdate('0.2.0', 'invalid')).toBe(false);
	expect(needsOlderWorkspace(nightly)).toBe(false);
	expect(needsOlderWorkspace(stable)).toBe(true);
});
it('streams only GitHub release files, verifies both digests, and refuses to replace an existing download', async () => {
	await using box = await createSandbox();
	const result = await valid(stable);
	const location = 'https://release-assets.githubusercontent.com/approved';
	const get: Request = async url =>
		String(url) === location
			? new Response(sample)
			: String(url) === result.archive.url
				? new Response(null, {status: 302, headers: {location}})
				: new Response(fixture().manifest);
	const dest = path.join(box.root, 'file');
	const progress: number[] = [];
	await downloadVerified(result, dest, new AbortController().signal, n => progress.push(n), get);
	expect(await readFile(dest, 'utf8')).toBe(sample);
	expect(progress.at(-1)).toBe(sample.length);
	await expect(downloadVerified(result, dest, new AbortController().signal, () => {}, get)).rejects.toMatchObject({
		code: 'EEXIST',
	});
});
it('fails closed on corrupt manifests, wrong bytes, unexpected redirects, and rate limits', async () => {
	await using box = await createSandbox();
	const result = await valid(stable),
		signal = new AbortController().signal;
	for (const [i, body] of ['truncated', sample + '!', sample.toUpperCase()].entries())
		await expect(
			downloadVerified(
				result,
				path.join(box.root, String(i)),
				signal,
				() => {},
				async url => new Response(url === result.archive.url ? body : fixture().manifest),
			),
		).rejects.toThrow(/checksums/);
	for (const entry of [
		'bad',
		fixture().manifest.repeat(2),
		fixture().manifest.replace(digest(sample), 'a'.repeat(64)),
	]) {
		const metadata = {...result, sums: {...result.sums, digest: digest(entry), size: entry.length}};
		await expect(
			downloadVerified(
				metadata,
				path.join(box.root, 'absent'),
				signal,
				() => {},
				async () => new Response(entry),
			),
		).rejects.toThrow(/checksums/);
	}
	for (const location of [
		'https://evil.example/',
		'http://github.com/test',
		'https://user@github.com/path',
		'https://github.com:99/',
	]) {
		await expect(
			downloadVerified(
				result,
				path.join(box.root, 'absent'),
				signal,
				() => {},
				async () => new Response(null, {status: 302, headers: {location}}),
			),
		).rejects.toThrow(/hosts/);
	}
	await expect(latestRelease('Stable', signal, async () => new Response(null, {status: 429}))).rejects.toThrow(
		/limited/,
	);
});
it('gates archived project support for the entire registry, including inactive workspaces', async () => {
	await using box = await createSandbox();
	const first = await createConfig({
		worktreeRoot: box.worktree,
		libraryRoot: box.library,
		archivedProjects: ['missing'],
	});
	const second = await createConfig({
		worktreeRoot: path.join(box.root, 'other'),
		libraryRoot: path.join(box.root, 'saved'),
	});
	const registry = workspaceRegistry(first);
	registry.workspaces[0]!.archived = true;
	registry.workspaces.push({name: 'Two', archived: false, config: second});
	registry.active = 'Two';
	for (const version of ['0.3.0', nightly]) {
		for (const file of [first, registry]) {
			expect(canOpenWorkspace(file, {version, ...vaultCapabilities})).toBe(false);
			expect(canOpenWorkspace(file, {version, ...vaultCapabilities, projectFormat: 'unknown'})).toBe(false);
			expect(canOpenWorkspace(file, {version, ...vaultCapabilities, projectFormat})).toBe(true);
		}
		expect(canOpenWorkspace(registry, {version, projectFormat})).toBe(false);
	}
});

it('requires list support even for one workspace and protects active, inactive and archived roots', async () => {
	await using box = await createSandbox();
	const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(first);
	expect(canOpenWorkspace(null, {version: stable})).toBe(true);
	expect(canOpenWorkspace(first, {version: stable})).toBe(true);
	const profiles = {...first, schemaVersion: 2 as const, profiles: []};
	expect(canOpenWorkspace(profiles, {version: stable})).toBe(false);
	expect(canOpenWorkspace(registry, {version: stable, workspaceFormat: registry.format})).toBe(false);
	for (const version of ['0.3.0', nightly]) {
		expect(canOpenWorkspace(profiles, {version})).toBe(true);
		expect(canOpenWorkspace(registry, {version})).toBe(false);
		expect(canOpenWorkspace(registry, {version, workspaceFormat: 'unknown'})).toBe(false);
		expect(canOpenWorkspace(registry, {version, workspaceFormat: registry.format})).toBe(true);
	}
	for (const name of ['Other', 'Archived']) {
		const config = await createConfig({
			worktreeRoot: path.join(box.root, name, 'worktree'),
			libraryRoot: path.join(box.root, name, 'library'),
		});
		registry.workspaces.push({name, config, archived: name === 'Archived'});
	}
	for (const {config} of registry.workspaces) {
		for (const root of [config.libraryRoot, config.worktreeRoot]) {
			const inside = path.join(root, 'folder');
			await mkdir(inside, {recursive: true});
			await expect(safeInstallParent(root, workspaceRoots(registry))).rejects.toThrow(/outside/);
			await expect(safeInstallParent(inside, workspaceRoots(registry))).rejects.toThrow(/outside/);
		}
	}
	const archived = registry.workspaces.find(entry => entry.archived)!.config.libraryRoot;
	const moved = path.join(box.root, 'relocated');
	await rename(archived, moved);
	await linkDirectory(moved, archived);
	const protectedRoots = await protectedWorkspaceRoots(registry);
	for (const target of [archived, moved, path.join(moved, 'folder')])
		await expect(safeInstallParent(target, protectedRoots)).rejects.toThrow(/outside/);
});

it('requires both capabilities for a vault registry even with an archived vault and a plaintext active workspace', async () => {
	await using box = await createSandbox();
	const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(first);
	const config = {
		...first,
		worktreeRoot: path.join(box.root, 'other'),
		libraryRoot: path.join(box.root, 'vault'),
		vault,
	};
	const file = {
		...registry,
		format: vaultCapabilities.vaultFormat,
		workspaces: [...registry.workspaces, {name: 'Archived', config, archived: true}],
	};
	expect(canOpenWorkspace(config, {version: nightly})).toBe(false);
	for (const version of ['0.3.0', nightly]) {
		expect(canOpenWorkspace(registry, {version, ...vaultCapabilities})).toBe(true);
		expect(canOpenWorkspace(file, {version, ...vaultCapabilities})).toBe(true);
		expect(canOpenWorkspace(file, {version, workspaceFormat: vaultCapabilities.workspaceFormat})).toBe(false);
		expect(canOpenWorkspace(file, {version, vaultFormat: vaultCapabilities.vaultFormat})).toBe(false);
		expect(canOpenWorkspace(file, {version, workspaceFormat: file.format})).toBe(false);
		expect(canOpenWorkspace(file, {version, ...vaultCapabilities, vaultFormat: ['repo-lib-vaults-1']})).toBe(false);
	}
	expect(canUpdate(nightly, stable)).toBe(true);
	expect(canOpenWorkspace(file, {version: stable, ...vaultCapabilities})).toBe(false);
});

it('protects all managed roots, links and Git projects, and cleans up a failed portable download', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const link = path.join(box.root, 'alias');
	await linkDirectory(box.library, link);
	await mkdir(path.join(box.worktree, '.git'));
	await expect(safeInstallParent(link, [])).rejects.toThrow(/links|junctions/);
	await expect(safeInstallParent(box.worktree, [])).rejects.toThrow(/Git/);
	await expect(safeInstallParent(box.library, [box.library])).rejects.toThrow(/outside/);
	const {info, manifest} = fixture(stable, process.platform, process.arch);
	const control = new AbortController();
	const result = await latestRelease('Stable', control.signal, async () => Response.json(info));
	const files = await readdir(box.root);
	await expect(
		installRelease(
			result,
			box.root,
			[],
			control.signal,
			() => {},
			async url => new Response(url === result.archive.url ? 'broken' : manifest),
		),
	).rejects.toThrow(/checksums/);
	expect(await readdir(box.root)).toEqual(files);
	control.abort();
	await expect(installRelease(result, box.root, [], control.signal, () => {})).rejects.toThrow();
	expect(await readdir(box.root)).toEqual(files);
});
it('refuses a swapped parent and leaves unrelated files alone if a download path is taken', async () => {
	await using box = await createSandbox();
	const {info, manifest} = fixture(stable, process.platform, process.arch);
	const control = new AbortController();
	const release = await latestRelease('Stable', control.signal, async () => Response.json(info));
	await mkdir(box.library);
	const approved = await safeInstallParent(box.library, []);
	await rename(box.library, box.library + '-before');
	await mkdir(box.library);
	const request = vi.fn(async () => new Response(manifest));
	await expect(installRelease(release, box.library, [], control.signal, () => {}, request, approved)).rejects.toThrow(
		/changed/,
	);
	expect(request).not.toHaveBeenCalled();
	let taken = '';
	const get: Request = async () => {
		const [folder] = await readdir(box.library);
		taken = path.join(box.library, folder!, release.archive.name);
		await writeFile(taken, 'unrelated');
		return new Response(manifest);
	};
	await expect(installRelease(release, box.library, [], control.signal, () => {}, get)).rejects.toThrow(
		/unfinished folder/,
	);
	expect(await readFile(taken, 'utf8')).toBe('unrelated');
});

it('identifies an unfinished install after cancellation and only cleans up its own archive', async () => {
	await using box = await createSandbox();
	const {info, manifest} = fixture(stable, process.platform, process.arch);
	const control = new AbortController();
	const release = await latestRelease('Stable', control.signal, async () => Response.json(info));
	await mkdir(box.library);
	let folder = '';
	const get: Request = async url => {
		if (url === release.sums.url) return new Response(manifest);
		folder = path.join(box.library, (await readdir(box.library))[0]!);
		await writeFile(path.join(folder, 'extra'), 'preserve');
		control.abort();
		return new Response(sample);
	};
	const result = installRelease(release, box.library, [], control.signal, () => {}, get);
	await expect(result.catch(error => workflowFailure(error, control.signal))).resolves.toMatchObject({
		status: 'cancelled',
		reason: 'partial output',
		message: expect.stringContaining('unfinished folder'),
	});
	await expect(result).rejects.toThrow(folder);
	expect(await readdir(folder)).toEqual(['extra']);
});
it('keeps a verified download separate and rechecks its identity before copying and removing it', async () => {
	await using box = await createSandbox();
	const {info, manifest} = fixture(stable, process.platform, process.arch);
	const signal = new AbortController().signal;
	const release = await latestRelease('Stable', signal, async () => Response.json(info));
	await mkdir(box.library);
	const progress: number[] = [];
	const result = await cacheRelease(
		release,
		box.library,
		[],
		signal,
		n => progress.push(n),
		async url => new Response(url === release.sums.url ? manifest : sample),
	);
	expect(progress.at(-1)).toEqual(100);
	const [folder] = await readdir(box.library);
	const location = path.join(box.library, folder!, release.archive.name);
	expect(await readFile(location, 'utf8')).toBe(sample);
	const copy = path.join(box.root, 'copy');
	await result.copy(copy, signal, () => {});
	expect(await readFile(copy, 'utf8')).toBe(sample);
	await expect(result.copy(copy, signal, () => {})).rejects.toMatchObject({code: 'EEXIST'});
	await rename(location, location + '-original');
	await writeFile(location, 'unrelated');
	const get = vi.fn(async () => new Response('unused'));
	await expect(installRelease(release, box.root, [], signal, () => {}, get, undefined, result)).rejects.toThrow(
		/changed/,
	);
	expect(get).not.toHaveBeenCalled();
	await expect(result.discard()).rejects.toThrow(/unfinished folder/);
	expect(await readFile(location, 'utf8')).toBe('unrelated');
});

it('cancels and removes only its own partial download after writing bytes', async () => {
	await using box = await createSandbox();
	const controller = new AbortController();
	const {info, manifest} = fixture(stable, process.platform, process.arch);
	const release = await latestRelease('Stable', controller.signal, async () => Response.json(info));
	await expect(cacheRelease(release, box.root, [box.root], controller.signal, () => {})).rejects.toThrow(/outside/);
	const before = await readdir(box.root);
	await expect(
		cacheRelease(
			release,
			box.root,
			[],
			controller.signal,
			() => controller.abort(),
			async url => new Response(url === release.archive.url ? sample : manifest),
		),
	).rejects.toThrow();
	expect(controller.signal.aborted).toBe(true);
	expect(await readdir(box.root)).toEqual(before);
});

// The native packaging jobs exercise real signed bundles and Windows archives.
// A disposable Linux archive lets us vary the manifest independently of the feed.
async function installFixture(box: Sandbox, capabilities: Record<string, unknown>, body: string) {
	const version = '0.3.0';
	const base = 'Repo Lib-linux-' + process.arch;
	const resources = path.join(box.worktree, base, 'resources', 'app');
	await mkdir(path.join(resources, 'desktop'), {recursive: true});
	await writeFile(path.join(box.worktree, base, 'Repo Lib'), 'fixture only', {mode: 0o700});
	await writeFile(path.join(resources, 'desktop', 'main.js'), '// test');
	await writeFile(
		path.join(resources, 'package.json'),
		JSON.stringify({name: 'repo-lib-desktop', version, main: 'desktop/main.js', ...capabilities}),
	);
	const bytes = execFileSync('/usr/bin/tar', ['-czf', '-', '-C', box.worktree, base]);
	const {info, manifest} = fixture(version, process.platform, process.arch, bytes);
	const signal = new AbortController().signal;
	const release = await latestRelease('Stable', signal, async () => Response.json({...info, body}));
	const installed = await installRelease(
		release,
		box.root,
		[],
		signal,
		() => {},
		async url => new Response(url === release.archive.url ? bytes : manifest),
	);
	return {installed, base, version};
}

it.runIf(process.platform === 'linux').each([
	{format: 'repo-lib-workspaces-1', advertised: false, supported: true},
	{format: undefined, advertised: true, supported: false},
	{format: 'repo-lib-workspaces-2', advertised: true, supported: false},
	{format: ['repo-lib-workspaces-1'], advertised: true, supported: false},
])(
	'verifies workspace support in the installed manifest and reopened receipt ($format)',
	async ({format, advertised, supported}) => {
		await using box = await createSandbox();
		const body = advertised ? '<!-- repo-lib-workspaces-1 -->' : '';
		const {installed, base, version} = await installFixture(box, {workspaceFormat: format}, body);
		const {directory, stamp} = installed;
		const receipt = {
			directory,
			stamp,
			version,
			...(installed.workspaceFormat && {workspaceFormat: installed.workspaceFormat}),
		};
		const reopened = installation(receipt);
		expect(installed.workspaceFormat).toBe(supported ? 'repo-lib-workspaces-1' : undefined);
		expect(reopened.workspaceFormat).toBe(installed.workspaceFormat);
		await expect(reopened.executable()).resolves.toBe(await installed.executable());
		if (!supported) {
			const saved: InstallReceipt = {...receipt, workspaceFormat: 'repo-lib-workspaces-1'};
			const overstated = installation(saved);
			delete saved.workspaceFormat;
			await expect(overstated.executable()).rejects.toThrow(/installed files changed/);
		}
		await writeFile(path.join(directory, base, 'resources', 'app', 'package.json'), '{}');
		await expect(reopened.executable()).rejects.toThrow(/installed files changed/);
	},
);

it.runIf(process.platform === 'linux').each([
	{workspace: true, vault: 'repo-lib-vaults-1', advertised: true, supported: true},
	{workspace: true, vault: 'repo-lib-vaults-1', advertised: false, supported: false},
	{workspace: true, vault: undefined, advertised: true, supported: false},
	{workspace: true, vault: ['repo-lib-vaults-1'], advertised: true, supported: false},
	{workspace: true, vault: 'repo-lib-vaults-2', advertised: true, supported: false},
	{workspace: false, vault: 'repo-lib-vaults-1', advertised: true, supported: false},
])(
	'checks the vault capability in both release and app before a deferred restart ($workspace, $vault, $advertised)',
	async ({workspace, vault, advertised, supported}) => {
		await using box = await createSandbox();
		const app = {
			...(workspace && {workspaceFormat: vaultCapabilities.workspaceFormat}),
			vaultFormat: vault,
		};
		const body = '<!-- repo-lib-workspaces-1 -->' + (advertised ? '\n<!-- repo-lib-vaults-1 -->' : '');
		const {installed} = await installFixture(box, app, body);
		expect(installed.vaultFormat).toBe(supported ? vaultCapabilities.vaultFormat : undefined);
		const reopened = installation(installed);
		await expect(reopened.executable()).resolves.toBe(await installed.executable());
		if (!workspace || vault !== vaultCapabilities.vaultFormat) {
			const claimed = installation({...installed, ...vaultCapabilities});
			await expect(claimed.executable()).rejects.toThrow(/installed files changed/);
		}
	},
);

it.runIf(process.platform === 'linux').each([
	{advertised: true, included: true},
	{advertised: true, included: false},
	{advertised: false, included: true},
])('checks archive support before postponed restart ($advertised, $included)', async ({advertised, included}) => {
	await using box = await createSandbox();
	const {installed} = await installFixture(
		box,
		included ? {projectFormat} : {},
		advertised ? '<!-- repo-lib-projects-3 -->' : '',
	);
	expect(installed.projectFormat).toBe(advertised && included ? projectFormat : undefined);
	await expect(installation(installed).executable()).resolves.toBe(await installed.executable());
	if (!included)
		await expect(installation({...installed, projectFormat}).executable()).rejects.toThrow(/installed files changed/);
});

it('cancels a manual background transfer even when its request resolves after cancellation', async () => {
	const release = await valid(nightly);
	const discard = vi.fn(async () => {});
	const updater = new Updater(
		stable,
		() => {},
		async () => release,
		async () => ({release, discard, copy: async () => {}}),
	);
	updater.configure({...defaults(), channel: 'Nightly'});
	await updater.check();
	updater.startDownload();
	updater.cancelDownload();
	await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
	expect(updater.cached).toBeUndefined();
	expect(updater.status.download?.phase).toBe('cancelled');
	updater.startDownload();
	await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
	await updater.dispose();
	expect(discard).toHaveBeenCalledTimes(2);
});

it('rejects archive traversal, foreign roots and missing launchers before extraction', () => {
	const names = ['Repo Lib.app/Contents/MacOS/Repo Lib', 'Repo Lib.app/Contents/Resources/app/package.json'];
	expect(archiveContents(names, 'darwin', 'arm64').binary).toBe(names[0]);
	for (const unsafe of [
		'/abs',
		'Repo Lib.app/../bad',
		'Repo Lib.app/./bad',
		'Repo Lib.app/..\\bad',
		'Repo Lib.app/.git/file',
		'Other.app/file',
	])
		expect(() => archiveContents([...names, unsafe], 'darwin', 'arm64')).toThrow();
	expect(() => archiveContents(names.slice(1), 'darwin', 'arm64')).toThrow();
});
it('cancels a stale request when switching, never reuses an old offer and recovers from an offline check', async () => {
	let resolve!: (release: Release) => void;
	const promise = new Promise<Release>(done => {
		resolve = done;
	});
	const statuses: UpdateStatus[] = [];
	const next = await valid(nightly);
	let offline = true;
	const updater = new Updater(
		stable,
		event => statuses.push(event),
		async channel => {
			if (channel === 'Stable') return promise;
			if (offline) throw new Error('https://user:secret@example.test/');
			return next;
		},
	);
	updater.configure(defaults());
	const first = updater.check();
	updater.configure({...defaults(), channel: 'Nightly'});
	await updater.check();
	expect(updater.status.phase).toBe('error');
	expect(updater.status.message).not.toContain('secret');
	offline = false;
	await updater.check();
	expect(updater.available).toBe(next);
	resolve(await valid(stable));
	await first;
	expect(updater.available).toBe(next);
	updater.configure(defaults());
	expect(() => updater.available).toThrow(/Check/);
	expect(statuses.at(-1)?.phase).toBe('idle');
	updater.dispose();
});
it('keeps manual checks, scheduled checks and notifications independent and stops its timer', async () => {
	const release = await valid(nightly);
	vi.useFakeTimers();
	try {
		const source = vi.fn(async () => release);
		const updater = new Updater(stable, () => {}, source);
		const settings = {...defaults(), channel: 'Nightly' as const, notifications: false};
		updater.configure(settings);
		await vi.advanceTimersByTimeAsync(24 * 3600000);
		expect(source).not.toHaveBeenCalled();
		await updater.check();
		expect(updater.status).toMatchObject({phase: 'available', notify: false});
		updater.configure({...settings, automaticChecks: true});
		await vi.advanceTimersByTimeAsync(0);
		expect(source).toHaveBeenCalledTimes(2);
		expect(updater.status.notify).toBe(false);
		updater.configure({...settings, automaticChecks: true, notifications: true});
		await vi.advanceTimersByTimeAsync(6 * 3600000);
		expect(updater.status.notify).toBe(true);
		updater.dismiss();
		expect(updater.status.notify).toBe(false);
		updater.configure(settings);
		await vi.advanceTimersByTimeAsync(12 * 3600000);
		expect(source).toHaveBeenCalledTimes(3);
		updater.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it('does not remind again for a dismissed release and accepts a new release without reopening Settings', async () => {
	const release = await valid(nightly);
	let offered = release;
	const updater = new Updater(
		stable,
		() => {},
		async () => offered,
	);
	const options = {...defaults(), channel: 'Nightly' as const, automaticChecks: true};
	updater.configure(options);
	try {
		await vi.waitFor(() => expect(updater.status.notify).toBe(true));
		updater.dismiss();
		await updater.check(true);
		expect(updater.status.notify).toBe(false);
		offered = await valid(nightly.replace('0922', '0930'));
		await updater.check(true);
		expect(updater.status.notify).toBe(true);
	} finally {
		updater.dispose();
	}
});

it('keeps blocked offers visible without automatic work and uses the live workspace for a later manual download', async () => {
	await using box = await createSandbox();
	const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(first);
	let config: typeof registry | typeof first = registry;
	const build = {...(await valid(nightly)), notes: 'Portable update'};
	const source = vi.fn(async () => ({...build, blocked: !canOpenWorkspace(config, build)}));
	const download = vi.fn(async (release: Release) => {
		if (!canOpenWorkspace(config, release)) throw new Error('Incompatible workspace');
		return {release, discard: async () => {}, copy: async () => {}};
	});
	const updater = new Updater(stable, () => {}, source, download);
	const settings = {...defaults(), channel: 'Nightly' as const, automaticChecks: true, automaticDownloads: true};
	try {
		updater.configure(settings);
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		expect(updater.status).toMatchObject({version: nightly, notes: build.notes, notify: false, legacy: false});
		expect(updater.status.incompatible).toBeUndefined();
		expect(updater.status.workspaceFormat).toBeUndefined();
		updater.configure({...settings, automaticDownloads: false});
		updater.configure(settings);
		expect(download).not.toHaveBeenCalled();
		config = first;
		updater.startDownload();
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		expect(source).toHaveBeenCalledOnce();
		expect(download).toHaveBeenCalledOnce();
	} finally {
		await updater.dispose();
	}
});

function heldDownload() {
	const discard = vi.fn(async () => {});
	let finish!: () => void;
	const pending = new Promise<void>(resolve => {
		finish = resolve;
	});
	const download = vi.fn(async (release: Release, _signal: AbortSignal, progress: (percent: number) => void) => {
		progress(21);
		await pending;
		progress(99);
		return {release, discard, copy: async () => {}};
	});
	return {download, discard, finish};
}

it('updates live compatibility without fetching, cancels only automatic work and respects dismissal', async () => {
	await using box = await createSandbox();
	const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(first);
	const build = await valid(nightly);
	const source = vi.fn(async () => ({...build, blocked: true}));
	const {download, discard, finish} = heldDownload();
	const updater = new Updater(stable, () => {}, source, download);
	try {
		updater.configure({...defaults(), channel: 'Nightly', automaticChecks: true, automaticDownloads: true});
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		updater.workspaceChanged(registry);
		expect(updater.status.notify).toBe(false);
		expect(download).not.toHaveBeenCalled();
		updater.workspaceChanged(first);
		expect(updater.status.notify).toBe(true);
		expect(download).toHaveBeenCalledOnce();
		const original = updater.available;
		updater.workspaceChanged(first);
		expect(updater.available).toBe(original);
		updater.workspaceChanged(registry);
		expect(download.mock.calls[0]![1].aborted).toBe(true);
		expect(updater.status.notify).toBe(false);
		expect(updater.status.download).toBeUndefined();
		finish();
		await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
		updater.workspaceChanged(null);
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		updater.dismiss();
		updater.workspaceChanged(registry);
		updater.workspaceChanged(first);
		expect(updater.status.notify).toBe(false);
		expect(download).toHaveBeenCalledTimes(2);
		expect(source).toHaveBeenCalledOnce();
	} finally {
		finish();
		await updater.dispose();
	}
});

it('stops an automatic download when a linked workspace requires vault support and retries on a supported offer', async () => {
	await using box = await createSandbox();
	const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(first);
	const file = workspaceRegistry({...first, vault});
	let build: Release = {...(await valid(nightly)), workspaceFormat: vaultCapabilities.workspaceFormat};
	const source = vi.fn(async () => ({...build, blocked: !canOpenWorkspace(file, build)}));
	const {download, discard, finish} = heldDownload();
	const updater = new Updater(stable, () => {}, source, download);
	try {
		updater.configure({...defaults(), channel: 'Nightly', automaticChecks: true, automaticDownloads: true});
		updater.workspaceChanged(registry);
		await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
		updater.workspaceChanged(file);
		expect(download.mock.calls[0]![1].aborted).toBe(true);
		expect(updater.status.notify).toBe(false);
		expect(updater.status.download).toBeUndefined();
		finish();
		await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
		build = {...build, ...vaultCapabilities};
		await updater.check(true);
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		expect(updater.status).toMatchObject({...vaultCapabilities, notify: true});
	} finally {
		finish();
		await updater.dispose();
	}
});

it('rechecks the postponed build independently of the current offer when vault support becomes necessary', async () => {
	await using box = await createSandbox();
	const config = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(config);
	const encrypted = workspaceRegistry({...config, vault});
	const latest = {...(await valid(nightly)), ...vaultCapabilities};
	const send = vi.fn();
	const updater = new Updater(stable, send, async () => latest);
	try {
		updater.configure({...defaults(), channel: 'Nightly'});
		const version = nightly.replace('0922', '0915');
		updater.installed({version, workspaceFormat: vaultCapabilities.workspaceFormat});
		updater.workspaceChanged(encrypted);
		expect(send).toHaveBeenLastCalledWith(expect.objectContaining({installed: version, installedBlocked: true}));
		await updater.check();
		expect(updater.status).toMatchObject({...vaultCapabilities, installed: version, installedBlocked: true});
		updater.workspaceChanged(registry);
		expect(updater.status.installedBlocked).toBeUndefined();
		updater.installed({version, ...vaultCapabilities});
		updater.workspaceChanged(encrypted);
		expect(updater.status.installedBlocked).toBeUndefined();
		expect(updater.status.installed).toBe(version);
		updater.installed();
		expect(updater.status.installed).toBeUndefined();
	} finally {
		await updater.dispose();
	}
});

it.each(['single', 'registry'])(
	'uses the %s configuration selected during a pending release check',
	async selection => {
		await using box = await createSandbox();
		const first = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
		const registry = workspaceRegistry(first);
		const build = await valid(nightly);
		const compatible = selection === 'single';
		// The request had checked the opposite configuration before the switch.
		const source = vi.fn(async () => ({...build, blocked: compatible}));
		const download = vi.fn(async (release: Release) => ({release, discard: async () => {}, copy: async () => {}}));
		const updater = new Updater(stable, () => {}, source, download);
		try {
			updater.configure({...defaults(), channel: 'Nightly', automaticChecks: true, automaticDownloads: true});
			expect(updater.status.phase).toBe('checking');
			updater.workspaceChanged(compatible ? first : registry);
			await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
			expect(updater.status.notify).toBe(compatible);
			expect(download).toHaveBeenCalledTimes(compatible ? 1 : 0);
			expect(source).toHaveBeenCalledOnce();
			expect(JSON.stringify(updater.status)).not.toContain(box.root);
		} finally {
			await updater.dispose();
		}
	},
);

it('preserves manual work and explicit cancellation across workspace changes and rechecks', async () => {
	await using box = await createSandbox();
	const registry = workspaceRegistry(await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library}));
	const build = await valid(nightly);
	const {download, finish} = heldDownload();
	const updater = new Updater(
		stable,
		() => {},
		async () => build,
		download,
	);
	try {
		const settings = {...defaults(), channel: 'Nightly' as const, automaticChecks: true};
		updater.configure(settings);
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		updater.startDownload();
		updater.workspaceChanged(registry);
		expect(download.mock.calls[0]![1].aborted).toBe(false);
		expect(updater.status.download?.phase).toBe('downloading');
		updater.workspaceChanged(null);
		updater.configure({...settings, automaticDownloads: true});
		updater.cancelDownload();
		updater.workspaceChanged(registry);
		updater.workspaceChanged(null);
		await updater.check();
		expect(updater.status.download?.phase).toBe('cancelled');
		expect(download).toHaveBeenCalledOnce();
	} finally {
		finish();
		await updater.dispose();
	}
});

it('cancels an automatic transfer if a recheck removes list support and discards late bytes', async () => {
	const build = await valid(nightly);
	let offer: Release = {...build, workspaceFormat: 'repo-lib-workspaces-1'};
	const {download, discard, finish} = heldDownload();
	const updater = new Updater(
		stable,
		() => {},
		async () => offer,
		download,
	);
	try {
		updater.configure({...defaults(), channel: 'Nightly', automaticChecks: true, automaticDownloads: true});
		await vi.waitFor(() => expect(updater.status.download).toMatchObject({percent: 21}));
		expect(updater.status).toMatchObject({workspaceFormat: 'repo-lib-workspaces-1', notify: true});
		offer = {...build, blocked: true};
		await updater.check();
		expect(download.mock.calls[0]![1].aborted).toBe(true);
		finish();
		await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
		expect(updater.status.workspaceFormat).toBeUndefined();
		expect(updater.status.download).toBeUndefined();
		expect(updater.cached).toBeUndefined();
		expect(download).toHaveBeenCalledOnce();
	} finally {
		finish();
		await updater.dispose();
	}
});

it('keeps a failed automatic offer for a manual recheck and reuses the verified retry until switching channels', async () => {
	const build = await valid(nightly);
	const discard = vi.fn(async () => {});
	const download = vi.fn(async () => ({release: build, discard, copy: async () => {}}));
	download.mockRejectedValueOnce(new Error('private path'));
	const updater = new Updater(
		stable,
		() => {},
		async () => build,
		download,
	);
	try {
		updater.configure({
			...defaults(),
			channel: 'Nightly',
			automaticChecks: true,
			automaticDownloads: true,
			notifications: false,
		});
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('error'));
		expect(updater.status.notify).toBe(false);
		expect(JSON.stringify(updater.status)).not.toContain('private path');
		expect(updater.available).toBe(build);
		await updater.check();
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		await updater.check(true);
		expect(download).toHaveBeenCalledTimes(2);
		expect(updater.cached?.release).toBe(build);
		updater.configure(defaults());
		await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
		expect(updater.cached).toBeUndefined();
	} finally {
		await updater.dispose();
	}
});

it('keeps manual checks and cancellation available during a download and can discard a verified copy for a fresh retry', async () => {
	const build = await valid(nightly);
	let offline = false;
	const source = vi.fn(async () => {
		if (offline) throw new Error('offline');
		return build;
	});
	const discard = vi.fn(async () => {});
	let finish!: () => void;
	const pending = new Promise<void>(resolve => {
		finish = resolve;
	});
	const download = vi.fn(async () => {
		await pending;
		return {release: build, discard, copy: async () => {}};
	});
	const updater = new Updater(stable, () => {}, source, download);
	try {
		updater.configure({...defaults(), channel: 'Nightly'});
		await updater.check();
		updater.startDownload();
		offline = true;
		const checking = updater.check();
		expect(updater.status.download?.phase).toBe('downloading');
		await checking;
		expect(source).toHaveBeenCalledTimes(2);
		expect(updater.status.message).toMatch(/connection/);
		expect(updater.status.download?.phase).toBe('downloading');
		finish();
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		updater.discardDownload();
		expect(updater.cached).toBeUndefined();
		expect(discard).toHaveBeenCalledOnce();
		updater.startDownload();
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		expect(download).toHaveBeenCalledTimes(2);
		updater.installed({version: nightly});
		updater.installed();
		expect(updater.status.installed).toBeUndefined();
		expect(updater.available).toBe(build);
	} finally {
		finish();
		await updater.dispose();
	}
});

it.each([
	'0.3.0-nightly-202612121159-ged0a61581a',
	'0.3.0-nightly-202612121828-gd3cc17a5b5',
	'0.3.0-nightly-202612210251-g83340edb20',
	'0.3.0-nightly-202612210950-g8bd6eff32e',
])('protects desktop data from the old settings writer in %s', async version => {
	const build = {...(await valid(nightly)), version};
	const download = vi.fn(async () => {
		throw new Error('Unexpected download');
	});
	const updater = new Updater(
		'0.3.0',
		() => {},
		async () => build,
		download,
	);
	try {
		updater.configure({...defaults(), channel: 'Nightly', automaticChecks: true, automaticDownloads: true});
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		expect(updater.status).toMatchObject({version, notify: false});
		expect(updater.status.incompatible).toMatch(/erase.*draft/);
		expect(() => updater.startDownload()).toThrow(/newer Nightly/);
		expect(download).not.toHaveBeenCalled();
	} finally {
		await updater.dispose();
	}
});

it('keeps a verified manual download usable offline when automatic checks are switched off mid-refresh', async () => {
	const build = await valid(nightly);
	const discard = vi.fn(async () => {});
	let refresh: AbortSignal | undefined;
	let finish!: () => void;
	const delayed = new Promise<void>(resolve => {
		finish = resolve;
	});
	const settings = {...defaults(), channel: 'Nightly' as const};
	let initial = true;
	const updater = new Updater(
		stable,
		() => {},
		async (_channel, signal) => {
			if (!initial) {
				refresh = signal;
				await delayed;
			}
			initial = false;
			return build;
		},
		async () => ({release: build, discard, copy: async () => {}}),
	);
	try {
		updater.configure({...settings, automaticChecks: true});
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		updater.startDownload();
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		const check = updater.check(true);
		expect(updater.status.refreshing).toBe(true);
		updater.configure(settings);
		expect(refresh?.aborted).toBe(true);
		finish();
		await check;
		expect(updater.status).toMatchObject({
			phase: 'available',
			version: nightly,
			notify: false,
			download: {phase: 'ready'},
		});
		expect(updater.status.refreshing).toBeFalsy();
		expect(updater.available).toBe(build);
		expect(updater.cached?.release).toBe(build);
		expect(discard).not.toHaveBeenCalled();
	} finally {
		finish();
		await updater.dispose();
	}
});

it('invalidates late automatic downloads on opt-out and offers restart only for the installed channel', async () => {
	const build = await valid(nightly);
	const stopped: AbortSignal[] = [];
	const discard = vi.fn(async () => {});
	let finish!: () => void;
	const pending = new Promise<void>(resolve => {
		finish = resolve;
	});
	const download = vi.fn(async (release: Release, signal: AbortSignal, progress: (percent: number) => void) => {
		stopped.push(signal);
		progress(10);
		await pending;
		return {release, discard, copy: async () => {}};
	});
	const updater = new Updater(
		stable,
		() => {},
		async () => build,
		download,
	);
	const settings = {...defaults(), channel: 'Nightly' as const, notifications: false};
	try {
		updater.configure({...settings, automaticDownloads: true});
		await updater.check();
		expect(download).not.toHaveBeenCalled();
		updater.configure({...settings, automaticChecks: true});
		await vi.waitFor(() => expect(updater.status.phase).toBe('available'));
		expect(download).not.toHaveBeenCalled();
		updater.configure({...settings, automaticChecks: true, automaticDownloads: true});
		await vi.waitFor(() => expect(updater.status.download).toMatchObject({phase: 'downloading', percent: 10}));
		expect(updater.status.notify).toBe(false);
		updater.configure({...settings, automaticChecks: true});
		expect(stopped[0]?.aborted).toBe(true);
		finish();
		await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
		expect(updater.cached).toBeUndefined();
		updater.configure({...settings, automaticChecks: true, automaticDownloads: true});
		await vi.waitFor(() => expect(updater.status.download?.phase).toBe('ready'));
		await updater.check(true);
		expect(download).toHaveBeenCalledTimes(2);
		expect(updater.cached?.release).toBe(build);
		updater.installed({version: nightly});
		expect(updater.status.installed).toBe(nightly);
		expect(updater.cached).toBeUndefined();
		await updater.check(true);
		expect(download).toHaveBeenCalledTimes(2);
		updater.configure(defaults());
		expect(updater.status.installed).toBeUndefined();
		updater.configure(settings);
		expect(updater.status.installed).toBe(nightly);
	} finally {
		finish();
		await updater.dispose();
	}
});
