import {lstat, readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

export function packagedApp(target, platform) {
	return platform === 'darwin'
		? path.join(target, 'Repo Lib.app', 'Contents', 'Resources', 'app')
		: path.join(target, 'resources', 'app');
}

// Compare the unpacked resources to the fresh, allowlisted stage, including hidden entries.
export async function verifyDesktop(stage, app) {
	async function compare(relative) {
		const source = path.join(stage, relative);
		const target = path.join(app, relative);
		const [before, after] = await Promise.all([lstat(source), lstat(target)]);
		if (before.isDirectory() && after.isDirectory()) {
			const expected = (await readdir(source)).sort();
			const actual = (await readdir(target)).sort();
			if (!isDeepStrictEqual(expected, actual)) {
				throw new Error(`Unexpected desktop package entries in ${relative || 'app'}.`);
			}
			for (const name of expected) await compare(path.join(relative, name));
			return;
		}
		if (!before.isFile() || !after.isFile()) {
			throw new Error(`Unexpected desktop package file type: ${relative || 'app'}.`);
		}
		const [expected, actual] = await Promise.all([readFile(source), readFile(target)]);
		if (expected.equals(actual)) return;
		if (relative === 'package.json') {
			// Electron Packager reformats the manifest and may strip the private flag.
			const manifest = JSON.parse(expected.toString());
			const packed = JSON.parse(actual.toString());
			if (manifest.private === true && !Object.hasOwn(packed, 'private')) delete manifest.private;
			if (isDeepStrictEqual(manifest, packed)) return;
		}
		throw new Error(`Desktop package contents changed: ${relative}.`);
	}
	await compare('');
}
