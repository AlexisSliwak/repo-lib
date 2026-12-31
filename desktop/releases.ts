import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import {record, type Channel} from './preferences.js';

export const repository = 'https://github.com/AlexisSliwak/repo-lib';
export const workspaceFormat = 'repo-lib-workspaces-1';
export const vaultFormat = 'repo-lib-vaults-1';
export const projectFormat = 'repo-lib-projects-3';
const api = 'https://api.github.com/repos/AlexisSliwak/repo-lib/releases';
const releaseHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const nightlyVersion = /^([\d.]+)-nightly-(\d{12})-g([a-f0-9]{10})$/u;

export class UpdateError extends Error {}
interface Asset {
	name: string;
	url: string;
	size: number;
	digest: string;
}
export interface Release {
	version: string;
	channel: Channel;
	workspaceFormat?: typeof workspaceFormat;
	vaultFormat?: typeof vaultFormat;
	projectFormat?: typeof projectFormat;
	/** Workspace compatibility at check time. Explicit actions recheck the live configuration. */
	blocked?: boolean;
	archive: Asset;
	sums: Asset;
	notes: string;
	installers: (Asset & {format: 'exe' | 'pkg' | 'deb' | 'rpm'})[];
}
export type Request = typeof fetch;

export function releaseChannel(version: string): Channel {
	return nightlyVersion.test(version) ? 'Nightly' : 'Stable';
}

function versionParts(version: string) {
	const match = nightlyVersion.exec(version);
	const base = match?.[1] ?? version;
	if (!stableVersion.test(base) || base.length > 32) return;
	const parts = base.split('.').map(Number);
	if (!parts.every(Number.isSafeInteger)) return;
	if (match) {
		const t = match[2]!;
		const date = new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10)}:00Z`);
		if (!Number.isFinite(date.getTime()) || date.toISOString().replace(/\D/gu, '').slice(0, 12) !== t) return;
		parts.push(Number(t));
	}
	return parts;
}

export function isReleaseVersion(value: unknown): value is string {
	return typeof value === 'string' && !!versionParts(value);
}
export function canUpdate(running: string, version: string) {
	const from = versionParts(running),
		to = versionParts(version);
	if (!from || !to) return false;
	// Deliberate channel switches may install an older stable release.
	if (from.length !== to.length) return true;
	for (const [i, value] of to.entries()) if (value !== from[i]) return value > from[i]!;
	return false;
}

// These published Nightlies replace the shared desktop file on launch,
// dropping drafts, update choices and layout. Earlier builds never wrote it.
const incompatibleNightlies = new Set([
	'0.3.0-nightly-202612121159-ged0a61581a',
	'0.3.0-nightly-202612121828-gd3cc17a5b5',
	'0.3.0-nightly-202612210251-g83340edb20',
	'0.3.0-nightly-202612210950-g8bd6eff32e',
]);
export function desktopIncompatibility(version: string) {
	return incompatibleNightlies.has(version)
		? 'This Nightly can erase unfinished drafts, layout and update choices on launch. Keep using this copy or choose a newer Nightly.'
		: undefined;
}

export function needsOlderWorkspace(version: string) {
	const parts = versionParts(version);
	return !!parts && parts[0] === 0 && parts[1]! < 3;
}

export function platformAsset(version: string, platform: NodeJS.Platform, architecture: string) {
	const system =
		platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : undefined;
	if (!system || (architecture !== 'arm64' && architecture !== 'x64'))
		throw new UpdateError('No portable build matches this device. Check the supported platforms on GitHub.');
	return `repo-lib-${version}-${system}-${architecture}.${platform === 'linux' ? 'tar.gz' : 'zip'}`;
}
function checkedAsset(assets: unknown[], version: string, name: string, max: number): Asset {
	const matches = assets.filter(a => record(a) && a.name === name);
	const asset = matches[0];
	const url = `${repository}/releases/download/v${version}/${name}`;
	if (
		matches.length !== 1 ||
		!record(asset) ||
		asset.state !== 'uploaded' ||
		asset.browser_download_url !== url ||
		typeof asset.size !== 'number' ||
		!Number.isSafeInteger(asset.size) ||
		asset.size <= 0 ||
		asset.size > max ||
		typeof asset.digest !== 'string' ||
		!/^sha256:[a-f0-9]{64}$/u.test(asset.digest)
	)
		throw new UpdateError(
			'This build is missing a verified download. Try again later or inspect the release on GitHub.',
		);
	return {name, url, size: asset.size, digest: asset.digest.slice(7)};
}

// Release bodies are untrusted. Keep only bounded text, with the generated
// download table removed. Action URLs always come from checkedAsset.
function releaseNotes(body: unknown) {
	if (typeof body !== 'string') return '';
	const text = body
		.slice(0, 64000)
		.replace(/\r\n?/gu, '\n')
		.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
	const changes = text.split(/^## (?:In this nightly|What[’']s new)\s*$/imu)[1];
	return (changes ?? text)
		.replace(/^## Desktop installers$[\s\S]*?(?=^## |(?![\s\S]))/gmu, '')
		.replace(/[\p{Cf}\p{Cc}]/gu, ch => (ch === '\n' ? ch : ' '))
		.replace(/\[([^\]\n]{1,200})\]\([^)\n]{1,2048}\)/gu, '$1')
		.replace(/\*\*|`/gu, '')
		.replace(/^#+ +/gmu, '')
		.trim()
		.slice(0, 16000);
}

function candidate(item: unknown, channel: Channel) {
	if (
		!record(item) ||
		item.draft !== false ||
		item.prerelease !== (channel === 'Nightly') ||
		typeof item.tag_name !== 'string' ||
		!item.tag_name.startsWith('v') ||
		typeof item.published_at !== 'string' ||
		!Number.isFinite(Date.parse(item.published_at))
	)
		return;
	const version = item.tag_name.slice(1);
	if (!versionParts(version) || releaseChannel(version) !== channel) return;
	if (
		channel === 'Nightly' &&
		(typeof item.target_commitish !== 'string' ||
			!/^[a-f0-9]{40}$/u.test(item.target_commitish) ||
			!version.endsWith('-g' + item.target_commitish.slice(0, 10)))
	)
		return;
	return {version, published: Date.parse(item.published_at), assets: item.assets, body: item.body};
}

async function request(url: string, signal: AbortSignal, get: Request, download = false) {
	for (let i = 0; i <= 4; i++) {
		signal.throwIfAborted();
		const response = await get(url, {
			signal,
			redirect: 'manual',
			credentials: 'omit',
			headers: {
				'User-Agent': 'Repo-Lib-Desktop',
				Accept: download ? 'application/octet-stream' : 'application/vnd.github+json',
			},
		});
		if (response.status === 200 && response.body) return response;
		await response.body?.cancel();
		if (response.status === 429 || response.status === 403)
			throw new UpdateError('GitHub limited this request. Check again later or open Releases in your browser.');
		const location = response.headers.get('location');
		if (!download || ![301, 302, 303, 307, 308].includes(response.status) || !location)
			throw new UpdateError('GitHub could not provide this release. Check your connection and try again.');
		const next = new URL(location, url);
		if (next.protocol !== 'https:' || !releaseHosts.has(next.hostname) || next.username || next.password || next.port)
			break;
		url = next.href;
	}
	throw new UpdateError('The download left the expected GitHub hosts. Stop and check the release on GitHub.');
}

async function readLimited(response: Response, limit: number) {
	const data: Buffer[] = [];
	let length = 0;
	const reader = response.body!.getReader();
	try {
		for (;;) {
			const {done, value} = await reader.read();
			if (done) break;
			length += value.length;
			if (length > limit) throw new UpdateError('GitHub returned too much data. Try again later.');
			data.push(Buffer.from(value));
		}
	} finally {
		await reader.cancel();
	}
	return Buffer.concat(data);
}

/** Only the app constructs requests. No workspace, OS username or Git credentials are attached. */
export async function latestRelease(
	channel: Channel,
	signal: AbortSignal,
	get: Request = fetch,
	platform = process.platform,
	arch: string = process.arch,
): Promise<Release> {
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
	for (let page = 1; page <= 10; page++) {
		const url = channel === 'Stable' ? api + '/latest' : api + '?per_page=100&page=' + page;
		const response = await request(url, timeout, get);
		const json: unknown = JSON.parse((await readLimited(response, 8 * 1024 * 1024)).toString());
		const releases = channel === 'Stable' ? [json] : json;
		if (!Array.isArray(releases)) break;
		const selected = releases
			.map(r => candidate(r, channel))
			.filter(r => r !== undefined)
			.sort((a, b) => b.published - a.published)[0];
		if (selected) {
			const {version, assets, body} = selected;
			if (!Array.isArray(assets)) break;
			const archive = checkedAsset(assets, version, platformAsset(version, platform, arch), 512 * 1024 * 1024);
			const sums = checkedAsset(assets, version, 'SHA256SUMS', 64 * 1024);
			const formats =
				platform === 'linux'
					? (['deb', 'rpm'] as const)
					: platform === 'darwin'
						? (['pkg'] as const)
						: (['exe'] as const);
			const installers: Release['installers'] = [];
			for (const format of formats) {
				const name = archive.name.replace(/\.(?:zip|tar\.gz)$/u, '.' + format);
				// Historical releases only had portable archives.
				if (assets.some(asset => record(asset) && asset.name === name))
					installers.push({...checkedAsset(assets, version, name, 512 * 1024 * 1024), format});
			}
			return {
				version,
				channel,
				archive,
				sums,
				installers,
				notes: releaseNotes(body),
				...(typeof body === 'string' && body.includes(`<!-- ${workspaceFormat} -->`) && {workspaceFormat}),
				...(typeof body === 'string' && body.includes(`<!-- ${vaultFormat} -->`) && {vaultFormat}),
				...(typeof body === 'string' && body.includes(`<!-- ${projectFormat} -->`) && {projectFormat}),
			};
		}
		if (channel === 'Stable' || releases.length < 100) break;
	}
	throw new UpdateError(`No published ${channel} build was found. Check Releases on GitHub or choose another channel.`);
}

function corrupt(): never {
	throw new UpdateError(
		'The download did not match the release checksums. Nothing was installed. Check again before retrying.',
	);
}

export async function downloadVerified(
	release: Release,
	destination: string,
	signal: AbortSignal,
	progress: (loaded: number) => void,
	get: Request = fetch,
	created?: (identity: {dev: bigint; ino: bigint}) => void,
) {
	const {sums, archive} = release;
	const timeout = AbortSignal.any([signal, AbortSignal.timeout(15 * 60 * 1000)]);
	const manifest = await readLimited(await request(sums.url, timeout, get, true), sums.size);
	if (manifest.length !== sums.size || createHash('sha256').update(manifest).digest('hex') !== sums.digest) corrupt();
	const matching = manifest
		.toString()
		.split(/\r?\n/u)
		.filter(line => line.slice(66) === archive.name);
	if (matching.length !== 1 || matching[0] !== archive.digest + ' *' + archive.name) corrupt();
	timeout.throwIfAborted();
	const file = await open(destination, 'wx', 0o600);
	try {
		created?.(await file.stat({bigint: true}));
		const download = await request(archive.url, timeout, get, true);
		const reader = download.body!.getReader();
		const hash = createHash('sha256');
		let length = 0;
		try {
			for (;;) {
				timeout.throwIfAborted();
				const {done, value} = await reader.read();
				if (done) break;
				length += value.byteLength;
				if (length > archive.size) corrupt();
				hash.update(value);
				await file.writeFile(value);
				progress(length);
			}
		} finally {
			await reader.cancel();
		}
		if (length !== archive.size || hash.digest('hex') !== archive.digest) corrupt();
		await file.sync();
		timeout.throwIfAborted();
	} finally {
		await file.close();
	}
}
