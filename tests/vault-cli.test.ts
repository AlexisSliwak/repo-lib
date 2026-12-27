import {describe, expect, it} from 'vitest';
import {helpText, parseCliArguments} from '../src/core/cli-args.js';
import {UsageError} from '../src/core/errors.js';

describe('vault commands', () => {
	const parse = (...args: string[]) => parseCliArguments(['vault', ...args]);

	it.each(['create', 'link'])('accepts an optional workspace name for %s', action => {
		expect(parse(action)).toEqual({name: 'vault', request: {action}});
		expect(parse(action, 'Client work')).toEqual({name: 'vault', request: {action, name: 'Client work'}});
		expect(() => parse(action, ' ')).toThrow(UsageError);
		expect(() => parse(action, 'Work', 'extra')).toThrow(UsageError);
	});

	it.each(['encrypt', 'info', 'verify', 'backup', 'recover'])('accepts no additional input for %s', action => {
		expect(parse(action)).toEqual({name: 'vault', request: {action}});
		expect(() => parse(action, 'extra')).toThrow(UsageError);
	});

	it.each(['share', 'join', 'detach'])('requires one exact project-relative file for %s', action => {
		for (const file of ['local/.env', 'file with spaces ', '-leading-dash']) {
			expect(parse(action, '--', file)).toEqual({name: 'vault', request: {action, file}});
		}
		expect(() => parse(action)).toThrow(UsageError);
		expect(() => parse(action, ' ')).toThrow(UsageError);
		expect(() => parse(action, 'file', 'extra')).toThrow(UsageError);
	});

	it('accepts a project-wide linked sync or one exact path and rejects extra input', () => {
		expect(parse('sync')).toEqual({name: 'vault', request: {action: 'sync', file: ''}});
		for (const file of ['local/.env', 'space here ', '-leading-dash'])
			expect(parse('sync', '--', file)).toEqual({name: 'vault', request: {action: 'sync', file}});
		for (const args of [[' '], ['a', 'b'], ['--all']]) expect(() => parse('sync', ...args)).toThrow(UsageError);
		expect(helpText('vault')).toContain('repo-lib vault sync [file]');
	});

	it('rejects missing or unknown actions, misplaced flags and command-line secrets without repeating input', () => {
		for (const args of [[], ['open'], ['info', '--all'], ['create', '--json'], ['link', '--full']]) {
			expect(() => parse(...args)).toThrow(UsageError);
		}
		for (const args of [
			['--passphrase', 'fixture-secret'],
			['--key=fixture-secret'],
			['--fixture-secret'],
			['fixture-secret'],
		]) {
			expect(() => parse('info', ...args)).toThrow(UsageError);
			expect(() => parse('info', ...args)).not.toThrow(/fixture-secret/u);
		}
	});

	it('explains private files, explicit sharing, separate encrypted backups and key file paths offline', () => {
		expect(parseCliArguments(['help', 'vault'])).toEqual({name: 'help', topic: 'vault'});
		expect(parse('create', '-h')).toEqual({name: 'help', topic: 'vault'});
		expect(helpText()).toContain('repo-lib vault');
		expect(helpText('init')).toMatch(/encrypted/iu);
		const help = helpText('vault');
		for (const action of [
			'create',
			'encrypt',
			'link',
			'info',
			'verify',
			'backup',
			'recover',
			'share',
			'join',
			'detach',
		])
			expect(help).toContain('repo-lib vault ' + action);
		expect(help).toMatch(/private by default/iu);
		expect(help).toMatch(/REPO_LIB_KEY_FILE.*path/iu);
		expect(help).toMatch(/without restoring|no checkout files/iu);
	});
});
