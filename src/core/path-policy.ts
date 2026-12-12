import path from 'node:path';
import {isUtf8} from 'node:buffer';

export const PROFILE_DIRECTORY = '.repo-lib-profiles';
export const REMOTE_REPO_FILE = 'remote-repo.txt';

/** UTF-8 encoding replaces unpaired UTF-16 surrogates, changing path/URL identity. */
export function isWellFormedUnicode(value: string): boolean {
	// Unicode mode treats valid surrogate pairs as a single non-BMP code point.
	return !/[\uD800-\uDFFF]/u.test(value);
}

/** Compare portable payload identities without changing their displayed spelling. */
export function payloadPathIdentity(value: string): string {
	return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** Preserve UTF-8 byte ordering with one encoding per path, not per comparison. */
export function sortPayloadPaths(paths: readonly string[]): string[] {
	return paths
		.map(value => ({value, bytes: Buffer.from(value)}))
		.sort((first, second) => first.bytes.compare(second.bytes))
		.map(entry => entry.value);
}

/** Reject lossy decoding: distinct native filenames must never share an identity. */
export function assertValidPathBytes(value: Buffer): void {
	if (!isUtf8(value)) {
		throw new Error(
			'A path is not valid UTF-8 and cannot be mapped safely. Rename it with a UTF-8 filename before syncing.',
		);
	}
}

export function decodePathBytes(value: Buffer): string {
	assertValidPathBytes(value);
	return value.toString('utf8');
}

export function isPathInside(parent: string, candidate: string, options: {allowEqual?: boolean} = {}): boolean {
	const comparable = (value: string): string => {
		const normalized = path.resolve(value);
		return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
	};
	const relative = path.relative(comparable(parent), comparable(candidate));
	if (relative === '') return options.allowEqual ?? true;
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function rootsOverlap(first: string, second: string): boolean {
	return isPathInside(first, second) || isPathInside(second, first);
}

export function pathCrossesNestedProject(candidate: string, nestedProjectRoots: readonly string[]): boolean {
	return nestedProjectRoots.some(root => isPathInside(root, candidate));
}

/** Snapshot lexical boundaries once per operation; filesystem checks remain live. */
export function createNestedProjectMatcher(nestedProjectRoots: readonly string[]): (candidate: string) => boolean {
	const roots = new Set(nestedProjectRoots.map(root => payloadPathIdentity(path.resolve(root))));
	return candidate => {
		if (roots.size === 0) return false;
		let cursor = payloadPathIdentity(path.resolve(candidate));
		for (;;) {
			if (roots.has(cursor)) return true;
			const parent = path.dirname(cursor);
			if (parent === cursor) return false;
			cursor = parent;
		}
	};
}

/** The drive prefix is allowed; colons in Windows path components select streams. */
export function hasWindowsStreamPath(value: string): boolean {
	return process.platform === 'win32' && value.slice(path.parse(value).root.length).includes(':');
}

export function isGitMetadataName(name: string): boolean {
	return (process.platform === 'win32' ? name.toLowerCase() : name) === '.git';
}

export function toPortablePath(value: string): string {
	return value.split(path.sep).join('/');
}

export function fromPortablePath(value: string): string {
	return value.split('/').join(path.sep);
}

/** Reserved segments apply to project identities as well as their payload. */
export function isReservedPayloadPath(relativePath: string): boolean {
	const portable = toPortablePath(relativePath);
	const parts = (process.platform === 'win32' ? portable.toLowerCase() : portable).split('/');
	return (
		parts.some(isGitMetadataName) ||
		parts.includes(REMOTE_REPO_FILE) ||
		parts.some(part => part.toLowerCase() === PROFILE_DIRECTORY)
	);
}
