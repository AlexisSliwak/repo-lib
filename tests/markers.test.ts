import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as filesystem from '../src/core/filesystem.js';
import {
	readRemoteMarker,
	validateRemoteUrl,
	writeRemoteMarker,
} from '../src/core/markers.js';
import {readText, linkDirectory, createSandbox, type Sandbox} from './helpers.js';

describe('remote-repo.txt metadata', () => {
	let sandbox: Sandbox;

	beforeEach(async () => {
		sandbox = await createSandbox();
		await mkdir(sandbox.library, {recursive: true});
	});

	afterEach(async () => {vi.restoreAllMocks(); await sandbox.cleanup();});

	it('rejects invalid UTF-8 instead of retargeting a remote to a replacement character', async () => {
		await writeFile(path.join(sandbox.library, 'remote-repo.txt'), Buffer.from([0xff, 0x0a]));
		await expect(readRemoteMarker(sandbox.library)).rejects.toThrow('UTF-8');
		await writeRemoteMarker(sandbox.library, 'https://example.invalid/\uFFFD');
		expect(await readRemoteMarker(sandbox.library)).toBe('https://example.invalid/\uFFFD');
	});

	it('round-trips one-line URLs and accepts CRLF', async () => {
		await writeRemoteMarker(sandbox.library, 'https://example.test/repo.git');
		expect(await readRemoteMarker(sandbox.library)).toBe(
			'https://example.test/repo.git',
		);
		await writeFile(
			path.join(sandbox.library, 'remote-repo.txt'),
			'ssh://example/repo.git\r\n',
		);
		expect(await readRemoteMarker(sandbox.library)).toBe('ssh://example/repo.git');
		await writeFile(
			path.join(sandbox.library, 'remote-repo.txt'),
			'https://example.test/no-final-newline',
		);
		expect(await readRemoteMarker(sandbox.library)).toBe(
			'https://example.test/no-final-newline',
		);
	});

	it('preserves significant spaces in local fetch URLs', async () => {
		const url = '/synthetic/local repository ';
		expect(validateRemoteUrl(url)).toBe(url);
		await writeRemoteMarker(sandbox.library, url);
		expect(await readRemoteMarker(sandbox.library)).toBe(url);
	});

	it.each(['\uD800', '\uDC00'])('rejects an unpaired surrogate before marker publication (%j)', async invalid => {
		const original = 'https://example.invalid/\uFFFD/\u{1F30D}';
		await writeRemoteMarker(sandbox.library, original);
		expect(() => validateRemoteUrl(`https://example.invalid/${invalid}`)).toThrow(/Unicode/u);
		await expect(writeRemoteMarker(sandbox.library, `https://example.invalid/${invalid}`)).rejects.toThrow(/Unicode/u);
		expect(await readRemoteMarker(sandbox.library)).toBe(original);
	});

	it('returns undefined for a missing marker and rejects malformed values', async () => {
		expect(await readRemoteMarker(sandbox.library)).toBeUndefined();
		expect(() => validateRemoteUrl('')).toThrow('non-empty');
		expect(() => validateRemoteUrl('one\ntwo')).toThrow('one non-empty line');
		expect(() => validateRemoteUrl('one\0two')).toThrow('one non-empty line');
		expect(() => validateRemoteUrl('--upload-pack=malicious')).toThrow(
			'one non-empty line',
		);
		await writeFile(path.join(sandbox.library, 'remote-repo.txt'), '\n');
		await expect(readRemoteMarker(sandbox.library)).rejects.toThrow('Invalid remote marker');
	});

	it('creates an exclusive marker but preserves an existing marker on collision', async () => {
		await writeRemoteMarker(sandbox.library, 'https://example.invalid/original', {exclusive: true});
		await expect(writeRemoteMarker(sandbox.library, 'https://example.invalid/other', {exclusive: true})).rejects.toMatchObject({code: 'EEXIST'});
		expect(await readRemoteMarker(sandbox.library)).toBe('https://example.invalid/original');
	});

	it('rejects marker junctions without writing into their targets', async () => {
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await writeFile(path.join(outside, 'sentinel'), 'keep');
		await linkDirectory(outside, path.join(sandbox.library, 'remote-repo.txt'));
		await expect(readRemoteMarker(sandbox.library)).rejects.toThrow(/link|junction/u);
		await expect(writeRemoteMarker(sandbox.library, 'https://example.invalid/repo')).rejects.toThrow(/link|junction/u);
		expect(await readText(outside, 'sentinel')).toBe('keep');
	});

	it.each(['read', 'write'])('rejects special marker files before %s I/O', async operation => {
		// A POSIX FIFO is a special file: readFile would wait indefinitely for a writer.
		vi.spyOn(filesystem, 'getPathType').mockResolvedValue('special');
		await expect(operation === 'read' ? readRemoteMarker(sandbox.library) : writeRemoteMarker(sandbox.library, 'https://example.invalid/repo.git')).rejects.toThrow('regular file');
	});

	it('rejects extra marker lines instead of trimming away corruption', async () => {
		await writeFile(path.join(sandbox.library, 'remote-repo.txt'), 'https://example.invalid/repo.git\n\n');
		await expect(readRemoteMarker(sandbox.library)).rejects.toThrow('one non-empty line');
	});

});
