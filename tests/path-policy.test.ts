import {describe, expect, it} from 'vitest';
import {decodePathBytes} from '../src/core/path-policy.js';

describe('lossless path decoding', () => {
	it.each(['', 'plain/file', 'é/日本語', '\uFFFD', 'line\nend '])('preserves valid UTF-8: %j', value => {
		expect(decodePathBytes(Buffer.from(value))).toBe(value);
	});

	it.each([[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]])('rejects invalid UTF-8 bytes: %j', (...bytes) => {
		expect(() => decodePathBytes(Buffer.from(bytes))).toThrow('UTF-8');
	});
});
