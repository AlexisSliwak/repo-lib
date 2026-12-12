import {isUtf8} from 'node:buffer';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {assertSafePath, getPathType} from './filesystem.js';
import {replaceFileAtomic} from './atomic-file.js';
import {RepoLibError} from './errors.js';
import {REMOTE_REPO_FILE} from './path-policy.js';
import {validateRemoteUrl} from './remote-url.js';

export {validateRemoteUrl} from './remote-url.js';

async function assertMarkerFile(root: string, marker: string): Promise<void> {
	await assertSafePath(root, marker);
	const type = await getPathType(marker);
	if (type !== 'missing' && type !== 'file') {
		throw new RepoLibError(`Remote marker must be a regular file: "${marker}".`);
	}
}

export async function readRemoteMarker(
	libraryProjectRoot: string,
): Promise<string | undefined> {
	const marker = path.join(libraryProjectRoot, REMOTE_REPO_FILE);
	try {
		await assertMarkerFile(libraryProjectRoot, marker);
		const bytes = await readFile(marker);
		if (!isUtf8(bytes)) {
			throw new RepoLibError('Remote markers must contain valid UTF-8.');
		}
		const raw = bytes.toString('utf8');
		const withoutFinalNewline = raw.endsWith('\r\n')
			? raw.slice(0, -2)
			: raw.endsWith('\n')
				? raw.slice(0, -1)
				: raw;
		return validateRemoteUrl(withoutFinalNewline);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		if (error instanceof RepoLibError) {
			throw new RepoLibError(`Invalid remote marker at "${marker}": ${error.message}`, 1, {
				cause: error,
			});
		}
		throw error;
	}
}

export async function writeRemoteMarker(
	libraryProjectRoot: string,
	url: string,
	options: {exclusive?: boolean; beforeReplace?: () => Promise<void>} = {},
): Promise<void> {
	const value = validateRemoteUrl(url);
	const marker = path.join(libraryProjectRoot, REMOTE_REPO_FILE);
	await assertMarkerFile(libraryProjectRoot, marker);
	await mkdir(libraryProjectRoot, {recursive: true, mode: 0o700});
	if (options.exclusive) {
		await writeFile(marker, `${value}\n`, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
		return;
	}
	await replaceFileAtomic(marker, async temporary => {
		await writeFile(temporary, `${value}\n`, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
		await options.beforeReplace?.();
	});
}
