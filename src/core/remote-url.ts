import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {RepoLibError} from './errors.js';
import {isWellFormedUnicode} from './path-policy.js';

/** Marker storage and Git discovery must agree on a lossless URL identity. */
export function validateRemoteUrl(url: string): string {
	if (!isWellFormedUnicode(url)) {
		throw new RepoLibError('A remote URL must contain well-formed Unicode.');
	}
	const value = url.trim();
	if (value === '' || url.startsWith('-') || url.includes('\0') || /[\r\n]/u.test(url)) {
		throw new RepoLibError('A remote URL must be one non-empty line.');
	}
	// Whitespace can be part of a local fetch path. Check option syntax against
	// the original argument too: " -repo" is a filename, not a leading option.
	return url;
}

/** New desktop connections accept concrete addresses that can be shown and saved safely. */
export function connectionAddress(input: string): string {
	const value = validateRemoteUrl(input);
	if (/[\p{Cc}\p{Cf}]/u.test(value)) throw new RepoLibError('The repository address contains a control character.');
	if (path.isAbsolute(value)) {
		if (process.platform === 'win32' && !/^(?:[a-z]:[/\\]|[/\\]{2}[^?.\\/])/iu.test(value)) {
			throw new RepoLibError('Choose a local path with a drive letter or a UNC share.');
		}
		return value;
	}
	if (/^(https?|ssh|git|file):\/\//iu.test(value)) {
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			throw new RepoLibError('Enter a valid repository URL.');
		}
		if (url.password || (url.protocol !== 'ssh:' && url.username) || /[?#]/u.test(value)) {
			throw new RepoLibError(
				'Use a repository URL without embedded credentials, query parameters or fragments. Configure authentication with Git.',
			);
		}
		if (url.protocol === 'file:') {
			try {
				fileURLToPath(url);
			} catch {
				throw new RepoLibError('Enter an absolute local file URL supported on this system.');
			}
		} else if (!url.hostname || /[\\\s]/u.test(value)) throw new RepoLibError('Enter a valid repository URL.');
		return value;
	}
	if (
		!value.includes('://') &&
		/^(?:[\w.-]+@)?(?:[\w.-]+|\[[\da-f:]+\]):(?!:)[^\s?#]+$/iu.test(value) &&
		!/^[A-Za-z]:/u.test(value)
	)
		return value;
	throw new RepoLibError('Enter a Git, HTTPS or SSH repository address, or an absolute local repository path.');
}

/** Existing Git configuration may contain credentials. Never send those details to the review window. */
export function displayRemoteAddress(value: string): string {
	if (/[\p{Cc}\p{Cf}]/u.test(value)) return '(address hidden)';
	if (path.isAbsolute(value)) return value;
	if (/^(https?|ssh|git|file):\/\//iu.test(value)) {
		try {
			const url = new URL(value);
			if ((!url.username || url.protocol === 'ssh:') && !url.password && !/[?#]/u.test(value)) return value;
			if (url.protocol !== 'ssh:' || url.password) url.username = '';
			url.password = '';
			url.search = '';
			url.hash = '';
			return url.toString();
		} catch {
			return '(address hidden)';
		}
	}
	return value.includes('://') ||
		value.includes('::') ||
		(/[?#@]/u.test(value) && !/^[\w.-]+@[\w.-]+:[^?#@]+$/u.test(value))
		? '(address hidden)'
		: value;
}
