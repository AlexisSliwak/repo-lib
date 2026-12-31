import path from 'node:path';
import {isUtf8} from 'node:buffer';

export const PROFILE_DIRECTORY = '.repo-lib-profiles';
export const REMOTE_REPO_FILE = 'remote-repo.txt';
export const VAULT_DIRECTORY = '.repo-lib-vault';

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

/** Both inputs are resolved absolute paths with the caller's case policy. */
export function containsPath(parent: string, candidate: string, allowEqual = true) {
	return parent === candidate
		? allowEqual
		: candidate.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/** Skip path.resolve for the ordinary case of an already normalized absolute
 * path. Anything with a redundant separator, a dot segment or an unusual root
 * still goes through it. */
const needsResolving = path.sep === '/' ? /^[^/]|\/(?:\.{0,2}(?:\/|$))/u : /^(?![A-Za-z]:\\)|\/|\\(?:\.{0,2}(?:\\|$))/u;
export function resolvedPath(value: string): string {
	return needsResolving.test(value) || !value ? path.resolve(value) : value;
}

export function isPathInside(parent: string, candidate: string, options: {allowEqual?: boolean} = {}): boolean {
	return containsPath(
		payloadPathIdentity(resolvedPath(parent)),
		payloadPathIdentity(resolvedPath(candidate)),
		options.allowEqual,
	);
}

export function rootsOverlap(first: string, second: string): boolean {
	const a = payloadPathIdentity(path.resolve(first)),
		b = payloadPathIdentity(path.resolve(second));
	return containsPath(a, b) || containsPath(b, a);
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
	if (process.platform !== 'win32') return false;
	const colon = value.indexOf(':');
	if (colon === -1) return false;
	if (colon === 1) {
		const drive = value.charCodeAt(0);
		if ((drive >= 65 && drive <= 90) || (drive >= 97 && drive <= 122)) {
			return value.indexOf(':', 2) !== -1;
		}
	}
	return value.slice(path.parse(value).root.length).includes(':');
}

export function isGitMetadataName(name: string): boolean {
	return name.toLowerCase() === '.git';
}

export function toPortablePath(value: string): string {
	return path.sep === '/' ? value : value.replaceAll(path.sep, '/');
}

export function fromPortablePath(value: string): string {
	return path.sep === '/' ? value : value.replaceAll('/', path.sep);
}

export function isReservedSegment(segment: string) {
	// The checkout and its mirror can be on volumes with different case rules.
	const name = segment.toLowerCase();
	return name === '.git' || name === REMOTE_REPO_FILE || name === PROFILE_DIRECTORY || name === VAULT_DIRECTORY;
}

/** Reserved segments apply to project identities as well as their payload. */
export function isReservedPayloadPath(relativePath: string): boolean {
	const length = relativePath.length;
	const backslash = path.sep === '\\';
	let start = 0;
	for (let i = 0; i <= length; i++) {
		if (i === length || relativePath.charCodeAt(i) === 47 || (backslash && relativePath.charCodeAt(i) === 92)) {
			const segmentLength = i - start;
			if (
				segmentLength === 4 ||
				segmentLength === REMOTE_REPO_FILE.length ||
				segmentLength === PROFILE_DIRECTORY.length ||
				segmentLength === VAULT_DIRECTORY.length
			) {
				const first = relativePath.charCodeAt(start);
				if ((first === 46 || first === 114 || first === 82) && isReservedSegment(relativePath.slice(start, i))) {
					return true;
				}
			}
			start = i + 1;
		}
	}
	return false;
}
