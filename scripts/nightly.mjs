import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile, readdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {releaseFiles} from './release-assets.mjs';

const commit = /^[0-9a-f]{40}$/u;
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const cooldown = 6 * 60 * 60 * 1000;
const manifest = new URL('../package.json', import.meta.url);

export function isNightly(version, sha) {
	const parts = /^([\d.]+)-nightly-(\d{12})-g([a-f0-9]{10})$/u.exec(version);
	if (!parts || !stable.test(parts[1]) || !commit.test(sha) || !sha.startsWith(parts[3])) return false;
	const date = parts[2];
	const instant = new Date(
		`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(8, 10)}:${date.slice(10, 12)}:00Z`,
	);
	return Number.isFinite(instant.getTime()) && timestamp(instant) === date;
}

function timestamp(now) {
	return now.toISOString().replace(/\D/gu, '').slice(0, 12);
}

/** Only actual publications start the clock. Drafts and failed runs are retryable. */
export function planNightly(releases, sha, base, now = new Date(), {event, force} = {}) {
	if (!Array.isArray(releases) || !commit.test(sha) || !stable.test(base) || !Number.isFinite(now.getTime()))
		throw new Error('Expected GitHub releases, a full commit SHA, a stable base version and a valid date.');
	let last = -Infinity;
	for (const release of releases) {
		if (release.draft) continue;
		const tag = release.tag_name;
		if (typeof tag !== 'string') throw new Error('Cannot determine release history.');
		const nightly = tag.includes('-nightly-');
		if (!nightly && (release.prerelease || !stable.test(tag.slice(1)) || !tag.startsWith('v'))) continue;
		if (release.target_commitish === sha) return {reason: 'This commit has already been released.'};
		if (!nightly) continue;
		const published = Date.parse(release.published_at);
		if (!Number.isFinite(published)) throw new Error('Cannot determine when the last nightly was published.');
		last = Math.max(last, published);
	}
	const skipInterval = event === 'workflow_dispatch' && force === true;
	if (!skipInterval && now.getTime() - last < cooldown)
		return {reason: `Next nightly eligible at ${new Date(last + cooldown).toISOString()}.`};
	// A single prerelease identifier also fits Electron's native Windows version parser.
	return {version: `${base}-nightly-${timestamp(now)}-g${sha.slice(0, 10)}`};
}

export async function stampNightly(file, sha, version) {
	const pkg = JSON.parse(await readFile(file, 'utf8'));
	if (!isNightly(version, sha) || !stable.test(pkg.version) || !version.startsWith(pkg.version + '-nightly-'))
		throw new Error('Nightly version does not match the package and commit.');
	await writeFile(file, JSON.stringify({...pkg, version}, null, 2) + '\n');
}

// This runs only against the files produced by prepareRelease. Never use
// a name from the GitHub response as a path or run a downloaded executable.
export async function verifyUploaded(release, directory, sha, version, draft) {
	if (
		!isNightly(version, sha) ||
		release.tag_name !== 'v' + version ||
		release.target_commitish !== sha ||
		release.draft !== draft ||
		release.prerelease !== true
	)
		throw new Error('Release identity or publication status changed.');
	const files = [...releaseFiles(version).values()].flat();
	files.push('SHA256SUMS');
	const local = await readdir(directory);
	const assets = new Map(release.assets.map(asset => [asset.name, asset]));
	if (
		local.length !== files.length ||
		files.some(name => !local.includes(name)) ||
		assets.size !== files.length ||
		release.assets.length !== files.length
	)
		throw new Error('Expected every installer, updater archive, CLI package and SHA256SUMS.');
	for (const name of files) {
		const file = path.join(directory, name);
		const asset = assets.get(name);
		const hash = createHash('sha256');
		for await (const data of createReadStream(file)) hash.update(data);
		if (
			!asset ||
			asset.state !== 'uploaded' ||
			!asset.size ||
			asset.size !== (await stat(file)).size ||
			asset.digest !== `sha256:${hash.digest('hex')}`
		)
			throw new Error(`GitHub did not return the verified upload for ${name}.`);
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	const [operation, sha, argument, directory, metadata] = process.argv.slice(2);
	const {version} = JSON.parse(await readFile(manifest, 'utf8'));
	switch (operation) {
		case 'plan': {
			const result = planNightly(JSON.parse(await readFile(argument, 'utf8')), sha, version, new Date(), {
				event: process.env.GITHUB_EVENT_NAME,
				force: process.env.FORCE_NIGHTLY === 'true',
			});
			if (result.version) console.log(result.version);
			else console.error(result.reason);
			break;
		}
		case 'stamp':
			await stampNightly(manifest, sha, argument);
			break;
		case 'draft':
		case 'published':
			await verifyUploaded(
				JSON.parse(await readFile(metadata, 'utf8')),
				directory,
				sha,
				argument,
				operation === 'draft',
			);
			break;
		default:
			throw new Error('Unknown nightly operation.');
	}
}
