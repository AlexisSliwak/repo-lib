import {createHash} from 'node:crypto';
import {appendFile, mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {prepareRelease} from '../scripts/prepare-release.mjs';
import {createSandbox, linkDirectory} from './helpers.js';

const sha = 'b'.repeat(40);
const version = '2.3.4';
const targets = {
	'linux-x64': ['linux-x64.tar.gz', 'cli.tgz'],
	'linux-arm64': ['linux-arm64.tar.gz'],
	'win32-x64': ['windows-x64.zip'],
	'win32-arm64': ['windows-arm64.zip'],
	'darwin-x64': ['macos-x64.zip'],
	'darwin-arm64': ['macos-arm64.zip'],
};

async function withBuilds(check) {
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
				const name = `repo-lib-${version}-${suffix}`;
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
		const archive = path.join(mac, `repo-lib-${version}-macos-arm64.zip`);
		await check({builds, destination, files, lines, mac, archive, root});
	} finally {
		await cleanup();
	}
}

it('promotes exactly six native archives and the CLI with one verified checksum file', async () => {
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
	['missing archive', ({archive}) => rm(archive)],
	['missing checksum list', ({mac}) => rm(path.join(mac, 'SHA256SUMS'))],
	['empty archive', ({archive}) => writeFile(archive, '')],
	['changed bytes', ({archive}) => appendFile(archive, 'changed')],
	['unlisted file', ({mac}) => writeFile(path.join(mac, '.env'), 'synthetic')],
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
