import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {link, mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {isNightly} from './nightly.mjs';

const platforms = [
	['linux', 'linux', 'tar.gz'],
	['win32', 'windows', 'zip'],
	['darwin', 'macos', 'zip'],
];

async function assertEntries(directory, names, type) {
	const entries = await readdir(directory, {withFileTypes: true});
	const actual = entries.map(entry => entry.name).sort();
	if (!isDeepStrictEqual(actual, [...names].sort()) || entries.some(entry => !entry[type]())) {
		throw new Error(`Unexpected release contents in ${directory}.`);
	}
}

// Only promote known filenames. Never use an artifact's checksum text as a path.
export async function prepareRelease(builds, destination, sha, version) {
	if (!/^[0-9a-f]{40}$/u.test(sha) || (!/^\d+\.\d+\.\d+$/u.test(version) && !isNightly(version, sha))) {
		throw new Error('Expected a full commit SHA and a stable or matching nightly release version.');
	}
	const artifacts = new Map();
	for (const [platform, label, extension] of platforms) {
		for (const arch of ['x64', 'arm64']) {
			const files = [`repo-lib-${version}-${label}-${arch}.${extension}`];
			if (platform === 'linux' && arch === 'x64') files.push(`repo-lib-${version}-cli.tgz`);
			artifacts.set(`repo-lib-${platform}-${arch}-${sha}`, files);
		}
	}
	await assertEntries(builds, artifacts.keys(), 'isDirectory');
	const verified = new Map();
	for (const [artifact, names] of artifacts) {
		const directory = path.join(builds, artifact);
		await assertEntries(directory, [...names, 'SHA256SUMS'], 'isFile');
		const expected = [];
		for (const name of names) {
			const source = path.join(directory, name);
			const hash = createHash('sha256');
			const stream = createReadStream(source);
			for await (const chunk of stream) hash.update(chunk);
			if (!stream.bytesRead) throw new Error(`Empty release file: ${name}.`);
			const line = `${hash.digest('hex')} *${name}`;
			expected.push(line);
			verified.set(line, {name, source});
		}
		const sums = await readFile(path.join(directory, 'SHA256SUMS'), 'utf8');
		if (!isDeepStrictEqual(sums.trimEnd().split(/\r?\n/u).sort(), expected.sort())) {
			throw new Error(`Checksum mismatch in ${artifact}.`);
		}
	}
	// Both directories are on the same runner volume. No rebuild or recompression.
	await mkdir(destination);
	for (const {source, name} of verified.values()) await link(source, path.join(destination, name));
	await writeFile(path.join(destination, 'SHA256SUMS'), [...verified.keys()].sort().join('\n') + '\n', {flag: 'wx'});
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	const [builds, destination, sha, nightly] = process.argv.slice(2);
	const {version} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
	if (nightly !== undefined && (!isNightly(nightly, sha) || !nightly.startsWith(version + '-nightly-')))
		throw new Error('Unexpected nightly version.');
	await prepareRelease(builds, destination, sha, nightly ?? version);
}
