import {describe, expect, it} from 'vitest';
import path from 'node:path';
import {decodePathBytes, resolvedPath} from '../src/core/path-policy.js';

describe('lossless path decoding', () => {
	it.each(['', 'plain/file', 'é/日本語', '\uFFFD', 'line\nend '])('preserves valid UTF-8: %j', value => {
		expect(decodePathBytes(Buffer.from(value))).toBe(value);
	});

	it.each([[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]])('rejects invalid UTF-8 bytes: %j', (...bytes) => {
		expect(() => decodePathBytes(Buffer.from(bytes))).toThrow('UTF-8');
	});
});

describe('resolved path shortcut', () => {
	const absolute =
		process.platform === 'win32'
			? [
					'C:\\',
					'c:\\Work',
					'C:\\Work\\a.b\\..c\\...\\.env',
					'C:\\Work\\',
					'C:\\Work\\\\a',
					'C:\\Work\\.',
					'C:\\Work\\..',
					'C:\\Work\\.\\a',
					'C:\\Work\\a\\..\\b',
					'C:/Work/a',
					'C:\\Work/a',
					'C:Work',
					'\\Work',
					'\\\\server\\share\\a',
					'\\\\?\\C:\\Work\\a',
					'C:\\Work\\trailing. ',
				]
			: ['/', '/work', '/work/a.b/..c/.../.env', '/work/', '/work//a', '//work', '/work/.', '/work/..', '/work/a/../b'];
	it.each([...absolute, '', '.', '..', 'a', 'a/b', './a', '../a', '.env', 'line\nend', '1:\\a'])(
		'agrees with full resolution for %j',
		value => {
			expect(resolvedPath(value)).toBe(path.resolve(value));
		},
	);
});
