import {createHash} from 'node:crypto';
import {appendFile, mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {downloadVerified, latestRelease, releaseChannel, repository} from '../desktop/releases.js';
import {isNightly, planNightly, stampNightly, verifyUploaded} from '../scripts/nightly.mjs';
import {prepareRelease} from '../scripts/prepare-release.mjs';
import {release as desktopRelease} from './desktop/release.mjs';
import {downloadNotes} from '../scripts/release-assets.mjs';
import {createSandbox, linkDirectory} from './helpers.js';

const sha = 'b'.repeat(40);
const version = '2.3.4';
const targets = {
	'linux-x64': ['linux-x64.deb', 'linux-x64.rpm', 'linux-x64.tar.gz'],
	'linux-arm64': ['linux-arm64.deb', 'linux-arm64.rpm', 'linux-arm64.tar.gz'],
	'win32-x64': ['windows-x64.exe', 'windows-x64.zip'],
	'win32-arm64': ['windows-arm64.exe', 'windows-arm64.zip'],
	'darwin-x64': ['macos-x64.pkg', 'macos-x64.zip'],
	'darwin-arm64': ['macos-arm64.pkg', 'macos-arm64.zip'],
};

it.each(Object.entries(targets))('simulates native installers and portable updates for %s', (target, suffixes) => {
	const [platform, arch] = target.split('-');
	for (const nightly of [false, true]) {
		const {assets, tag_name} = desktopRelease(nightly, undefined, {platform, arch});
		const names = suffixes.map(suffix => 'repo-lib-' + tag_name.slice(1) + '-' + suffix);
		expect(assets.map(asset => asset.name).sort()).toEqual([...names, 'SHA256SUMS'].sort());
		expect(assets[0].name).toMatch(/.(?:zip|tar.gz)$/u);
		expect(assets[1].name).toBe('SHA256SUMS');
	}
});

async function withBuilds(check, buildVersion = version) {
	const {root, worktree: builds, cleanup} = await createSandbox();
	const destination = path.join(root, 'release');
	const files = new Map();
	const lines = [];
	try {
		for (const [target, suffixes] of Object.entries(targets)) {
			const directory = path.join(builds, `repo-lib-${target}-${sha}`);
			await mkdir(directory);
			const checksums = [];
			for (const suffix of suffixes) {
				const name = `repo-lib-${buildVersion}-${suffix}`;
				const bytes = Buffer.from(`test data\0${name}\r\n`);
				files.set(name, bytes);
				await writeFile(path.join(directory, name), bytes);
				const line = `${createHash('sha256').update(bytes).digest('hex')} *${name}`;
				checksums.push(line);
				lines.push(line);
			}
			await writeFile(path.join(directory, 'SHA256SUMS'), checksums.join('\r\n') + '\r\n');
		}
		const mac = path.join(builds, `repo-lib-darwin-arm64-${sha}`);
		const archive = path.join(mac, `repo-lib-${buildVersion}-macos-arm64.zip`);
		const installer = path.join(mac, `repo-lib-${buildVersion}-macos-arm64.pkg`);
		await check({builds, destination, files, lines, mac, archive, installer, root});
	} finally {
		await cleanup();
	}
}

it('promotes only eight installers, six updater archives and one verified checksum file', async () => {
	await withBuilds(async ({builds, destination, files, lines}) => {
		await prepareRelease(builds, destination, sha, version);
		expect((await readdir(destination)).sort()).toEqual(['SHA256SUMS', ...files.keys()].sort());
		for (const [name, bytes] of files) expect(await readFile(path.join(destination, name))).toEqual(bytes);
		expect(await readFile(path.join(destination, 'SHA256SUMS'), 'utf8')).toBe(lines.sort().join('\n') + '\n');
		await expect(prepareRelease(builds, destination, sha, version)).rejects.toMatchObject({code: 'EEXIST'});
	});
});

it.each([
	['missing platform', ({mac}) => rm(mac, {recursive: true})],
	['missing installer', ({installer}) => rm(installer)],
	['empty installer', ({installer}) => writeFile(installer, '')],
	['changed installer', ({installer}) => appendFile(installer, 'changed')],
	['wrong installer architecture', ({installer}) => rename(installer, installer.replace('arm64.pkg', 'x64.pkg'))],
	['unexpected installer format', ({installer}) => rename(installer, installer.replace('.pkg', '.dmg'))],
	['missing archive', ({archive}) => rm(archive)],
	['missing checksum list', ({mac}) => rm(path.join(mac, 'SHA256SUMS'))],
	['empty archive', ({archive}) => writeFile(archive, '')],
	['changed bytes', ({archive}) => appendFile(archive, 'changed')],
	['unlisted file', ({mac}) => writeFile(path.join(mac, '.env'), 'synthetic')],
	[
		'obsolete package archive',
		({builds}) => writeFile(path.join(builds, `repo-lib-linux-x64-${sha}`, `repo-lib-${version}.tgz`), 'obsolete'),
	],
	['unexpected platform', ({builds}) => mkdir(path.join(builds, 'other'))],
	['wrong version', ({archive}) => rename(archive, archive.replace(version, '1.0.0'))],
	['extra checksum path', ({mac}) => appendFile(path.join(mac, 'SHA256SUMS'), 'abc *../../another-file\n')],
	[
		'linked artifact',
		async ({mac, root}) => {
			const other = path.join(root, 'other');
			await rename(mac, other);
			await linkDirectory(other, mac);
		},
	],
])('rejects a %s before creating a release directory', async (_case, change) => {
	await withBuilds(async fixture => {
		await change(fixture);
		await expect(prepareRelease(fixture.builds, fixture.destination, sha, version)).rejects.toThrow(
			/release|checksum/iu,
		);
		await expect(readdir(fixture.destination)).rejects.toMatchObject({code: 'ENOENT'});
	});
});

it('rejects malformed inputs and builds from a different commit', async () => {
	await withBuilds(async ({builds, destination}) => {
		await expect(prepareRelease(builds, destination, '../branch', version)).rejects.toThrow(/commit SHA/u);
		await expect(prepareRelease(builds, destination, sha, '2.3.4/other')).rejects.toThrow(/version/u);
		await expect(prepareRelease(builds, destination, 'a'.repeat(40), version)).rejects.toThrow(/release contents/u);
	});
});

const now = new Date('2026-12-12T09:47:15Z');
const nightly = '2.3.4-nightly-202612120947-gbbbbbbbbbb';
const prior = {
	tag_name: 'v2.3.4-nightly-202612120200-gaaaaaaaaaa',
	prerelease: true,
	draft: false,
	target_commitish: 'a'.repeat(40),
	published_at: '2026-12-12T03:47:15Z',
};

function uploadedAssets(files, build) {
	return [...files].map(([name, bytes]) => ({
		name,
		state: 'uploaded',
		browser_download_url: `${repository}/releases/download/v${build}/${name}`,
		size: bytes.length,
		digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
	}));
}

it.each([version, nightly])('links the correct installer for each system and architecture in %s', build => {
	const notes = downloadNotes(repository, build);
	const links = text => [...text.matchAll(/\]\(([^)]+)\)/gu)].map(match => match[1]);
	const base = `${repository}/releases/download/v${build}`;
	const rows = notes.split('\n').filter(line => line.startsWith('|') && links(line).length);
	expect(rows).toHaveLength(4);
	for (const [system, platform, format] of [
		['Windows', 'windows', 'exe'],
		['macOS', 'macos', 'pkg'],
		['Debian / Ubuntu', 'linux', 'deb'],
		['Fedora', 'linux', 'rpm'],
	]) {
		const row = rows.find(line => line.includes(system));
		expect(links(row)).toEqual(['x64', 'arm64'].map(arch => `${base}/repo-lib-${build}-${platform}-${arch}.${format}`));
	}
	expect(links(notes)).toContain(`${base}/SHA256SUMS`);
	expect(links(notes)).toHaveLength(10);
	expect(notes).not.toMatch(/\.tgz\b/iu);
	expect(links(notes)).toContain(`${repository}/blob/v${build}/README.md#desktop-app`);
});

it.each([version, nightly])('delivers verified in-app updates alongside installers for %s', async build => {
	await withBuilds(async ({builds, destination, files, root}) => {
		await prepareRelease(builds, destination, sha, build);
		files.set('SHA256SUMS', await readFile(path.join(destination, 'SHA256SUMS')));
		const base = `${repository}/releases/download/v${build}/`;
		const channel = releaseChannel(build);
		const release = {
			...prior,
			tag_name: 'v' + build,
			target_commitish: sha,
			prerelease: channel === 'Nightly',
			assets: uploadedAssets(files, build),
			body: downloadNotes(repository, build) + '\n\n## What’s New\n\n- **Better reviews** and faster checks.',
		};
		const signal = new AbortController().signal;
		for (const [target, suffixes] of Object.entries(targets)) {
			const [platform, arch] = target.split('-');
			const update = await latestRelease(
				channel,
				signal,
				async () => Response.json(release.prerelease ? [release] : release),
				platform,
				arch,
			);
			const suffix = suffixes.find(name => name.endsWith('.zip') || name.endsWith('.tar.gz'));
			const name = `repo-lib-${build}-${suffix}`;
			expect(update.archive.name).toBe(name);
			expect(update.workspaceFormat).toBe('repo-lib-workspaces-1');
			expect(update.vaultFormat).toBe('repo-lib-vaults-1');
			expect(update.projectFormat).toBe('repo-lib-projects-3');
			expect(update.notes).not.toContain('repo-lib-projects');
			expect(update.notes).not.toContain('repo-lib-workspaces');
			expect(update.notes).not.toContain('repo-lib-vaults');
			expect(update.notes).toContain('Better reviews');
			expect(update.notes).not.toContain('releases/download');
			expect(update.installers.map(asset => asset.url)).toEqual(
				suffixes
					.filter(file => /\.(exe|pkg|deb|rpm)$/u.test(file))
					.map(file => base + 'repo-lib-' + build + '-' + file),
			);
			const saved = path.join(root, name);
			await downloadVerified(
				update,
				saved,
				signal,
				() => {},
				async url => new Response(files.get(url.slice(base.length))),
			);
			expect(await readFile(saved)).toEqual(files.get(name));
		}
	}, build);
});

it('gates new nightlies on actual publication time and changed commits regardless of history ordering', () => {
	const plan = (releases, date = now) => planNightly(releases, sha, version, date);
	expect(plan([])).toEqual({version: nightly});
	expect(plan([prior])).toEqual({version: nightly});
	expect(plan([prior], new Date(now.getTime() - 1)).reason).toMatch(/eligible/);
	expect(plan([{...prior, target_commitish: sha}]).reason).toMatch(/already/);
	expect(plan([{...prior, tag_name: 'v2.3.4', prerelease: false, target_commitish: sha}]).reason).toMatch(/already/);
	const recent = {...prior, published_at: now.toISOString()};
	expect(plan([prior, recent]).reason).toMatch(/eligible/);
	expect(plan([recent, prior]).reason).toMatch(/eligible/);
	expect(
		plan([prior, {...recent, draft: true, target_commitish: sha}, {...recent, tag_name: 'v2.3.4', prerelease: false}]),
	).toEqual({version: nightly});
	expect(() => plan([{...prior, published_at: null}])).toThrow(/published/);
	expect(() => planNightly([], sha, '2.3.4-rc')).toThrow(/version/);
	expect(() => planNightly([], 'main', version)).toThrow(/commit/);
});

it('skips only the nightly interval for an explicitly forced manual run', () => {
	const recent = {...prior, published_at: now.toISOString()};
	const manual = {event: 'workflow_dispatch', force: true};
	const plan = (releases, request = manual) => planNightly(releases, sha, version, now, request);
	expect(plan([recent])).toEqual({version: nightly});
	// The publication recheck sees its own draft. A completed release must stop a retry.
	const current = {...recent, target_commitish: sha, tag_name: 'v' + nightly};
	expect(plan([recent, {...current, draft: true}])).toEqual({version: nightly});
	expect(plan([recent, current]).reason).toMatch(/already/);
	expect(plan([{...current, tag_name: 'v2.3.4', prerelease: false}]).reason).toMatch(/already/);
	expect(() => plan([{...recent, published_at: null}])).toThrow(/published/);
	expect(() => planNightly([], 'main', version, now, manual)).toThrow(/commit/);
	expect(() => planNightly([], sha, nightly, now, manual)).toThrow(/version/);
	for (const request of [
		{event: 'workflow_dispatch'},
		{...manual, force: false},
		{...manual, force: 'false'},
		{...manual, force: 'true'},
		{event: 'schedule', force: true},
		{event: 'push', force: true},
		{force: true},
	])
		expect(plan([recent], request).reason).toMatch(/eligible/);
	// A forced publication starts the normal interval again for scheduled builds.
	const next = 'c'.repeat(40);
	expect(planNightly([current], next, version, now).reason).toContain('2026-12-12T15:47:15.000Z');
	expect(planNightly([current], next, version, new Date('2026-12-12T15:47:15Z')).version).toBe(
		'2.3.4-nightly-202612121547-gcccccccccc',
	);
});

it('stamps only a valid matching workspace version without modifying other metadata', async () => {
	const box = await createSandbox();
	try {
		const file = path.join(box.root, 'package.json');
		const pkg = {version, name: 'fixture', private: true};
		await writeFile(file, JSON.stringify(pkg));
		for (const invalid of [
			version,
			nightly.replace('1212', '0230'),
			nightly.replace('0947', '2400'),
			nightly.replace('2.3.4', '2.3.5'),
			nightly.replace('gb', 'gc'),
			nightly + '/evil',
		]) {
			await expect(stampNightly(file, sha, invalid)).rejects.toThrow(/version/);
			expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(pkg);
		}
		expect(isNightly(nightly, sha)).toBe(true);
		await stampNightly(file, sha, nightly);
		expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({...pkg, version: nightly});
		await expect(stampNightly(file, sha, nightly)).rejects.toThrow(/version/);
	} finally {
		await box.cleanup();
	}
});

it('validates a complete nightly draft and publication with exact remote digests, sizes, identity and asset set', async () => {
	await withBuilds(async ({builds, destination, files}) => {
		await expect(prepareRelease(builds, destination, sha, version)).rejects.toThrow(/contents/);
		await expect(prepareRelease(builds, destination, sha, nightly.replace('gb', 'gc'))).rejects.toThrow(/version/);
		await prepareRelease(builds, destination, sha, nightly);
		files.set('SHA256SUMS', await readFile(path.join(destination, 'SHA256SUMS')));
		const assets = uploadedAssets(files, nightly);
		const draft = {...prior, target_commitish: sha, tag_name: 'v' + nightly, draft: true, assets};
		const check = (overrides = {}, expectedDraft = true) =>
			verifyUploaded({...draft, ...overrides}, destination, sha, nightly, expectedDraft);
		await check();
		await check({draft: false}, false);
		for (const changed of [
			{draft: false},
			{prerelease: false},
			{target_commitish: 'main'},
			{tag_name: 'v2.3.4'},
			{assets: assets.slice(1)},
			{assets: [...assets, assets[0]]},
		])
			await expect(check(changed)).rejects.toThrow();
		for (const changed of [
			{name: 'other'},
			{state: 'starter'},
			{digest: undefined},
			{digest: 'sha256:bad'},
			{size: 0},
			{size: 7},
		])
			await expect(check({assets: [...assets.slice(1), {...assets[0], ...changed}]})).rejects.toThrow(
				/verified upload/,
			);
		// A matching upload count and hashes cannot legitimize a substituted installer.
		const swapped = assets.find(asset => asset.name.endsWith('.exe'));
		await rename(path.join(destination, swapped.name), path.join(destination, 'other.exe'));
		swapped.name = 'other.exe';
		await expect(check()).rejects.toThrow(/installer/);
	}, nightly);
});
