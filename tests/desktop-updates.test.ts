import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {createSandbox, linkDirectory} from './helpers.js';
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
import {archiveContents, cacheRelease, installRelease, safeInstallParent} from '../desktop/installer.js';
import {defaults} from '../desktop/preferences.js';

const stable = '0.2.0',
	nightly = '0.3.0-nightly-202612120922-gdddddddddd';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const sample = 'workspace-free archive';
function fixture(version = stable, platform: NodeJS.Platform = 'linux', arch = 'x64') {
	const name = platformAsset(version, platform, arch);
	const manifest = digest(sample) + ' *' + name + '\n';
	const asset = (name: string, body: string) => ({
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
			assets: [asset(name, sample), asset('SHA256SUMS', manifest)],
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
	await expect(result).rejects.toMatchObject({exitCode: 130, message: expect.stringContaining('unfinished folder')});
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
		updater.installed(nightly);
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
		updater.installed(nightly);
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
