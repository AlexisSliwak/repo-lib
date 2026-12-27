import {describe, expect, it} from 'vitest';
import {helpText, parseCliArguments} from '../src/core/cli-args.js';
import {UsageError} from '../src/core/errors.js';

describe('focused status and sharing commands', () => {
	it('accepts filters and checks in either position without consuming escaped paths', () => {
		expect(parseCliArguments(['--changed', 'status', '--json', '--check', '--linked', '--full'])).toEqual({
			name: 'status',
			changed: true,
			linked: true,
			check: true,
			json: true,
			full: true,
		});
		const paths = ['--changed', '--check', '--linked', '--pick'];
		expect(parseCliArguments(['add', '--', ...paths])).toEqual({name: 'add', paths});
		for (const flag of paths.slice(0, 3)) {
			for (const args of [[], ['list'], ['push'], ['vault', 'sync'], ['add', 'file']]) {
				expect(() => parseCliArguments([...args, flag])).toThrow(/only.*status/iu);
			}
		}
		expect(helpText('status')).toMatch(/--changed[\s\S]+--linked[\s\S]+--check[\s\S]+3/u);
	});
	it('asks to pick a single offered file only by explicit request', () => {
		expect(parseCliArguments(['vault', 'join', '--pick'])).toEqual({
			name: 'vault',
			request: {action: 'join', file: ''},
		});
		expect(parseCliArguments(['vault', 'join', '--', '--pick'])).toEqual({
			name: 'vault',
			request: {action: 'join', file: '--pick'},
		});
		for (const args of [[], ['status'], ['vault', 'sync'], ['vault', 'share', 'file'], ['vault', 'join', 'file']]) {
			expect(() => parseCliArguments([...args, '--pick'])).toThrow(UsageError);
		}
		expect(helpText('vault')).toContain('repo-lib vault join --pick');
	});
});
