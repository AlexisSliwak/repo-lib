import {describe, expect, it} from 'vitest';
import {HELP_TEXT, helpText, parseCliArguments} from '../src/core/cli-args.js';
import {CancelledError, errorMessage, UsageError} from '../src/core/errors.js';

describe('CLI argument parsing', () => {
	it('shows help with no command or --help', () => {
		expect(parseCliArguments([])).toEqual({name: 'help'});
		expect(parseCliArguments(['--help'])).toEqual({name: 'help'});
		expect(HELP_TEXT).toContain('repo-lib push [--all]');
	});

	it.each(['import', 'export'])('requires an interactive workspace %s without arguments or flags', name => {
		expect(HELP_TEXT).toContain('repo-lib ' + name);
		expect(parseCliArguments([name])).toEqual({name});
		expect(() => parseCliArguments([name, 'somewhere'])).toThrow(/positional/);
		expect(() => parseCliArguments([name, '--all'])).toThrow(/only/);
	});
	it('parses version before the empty-command help fallback', () => {
		expect(parseCliArguments(['--version'])).toEqual({name: 'version'});
		expect(parseCliArguments(['-v'])).toEqual({name: 'version'});
	});

	it('parses every supported command', () => {
		expect(parseCliArguments(['init'])).toEqual({name: 'init'});
		expect(parseCliArguments(['pull'])).toEqual({name: 'pull'});
		expect(parseCliArguments(['list'])).toEqual({name: 'list'});
		expect(parseCliArguments(['push'])).toEqual({name: 'push', all: false});
		expect(parseCliArguments(['push', '--all'])).toEqual({name: 'push', all: true});
		expect(parseCliArguments(['add', '.env', 'secrets'])).toEqual({
			name: 'add',
			paths: ['.env', 'secrets'],
		});
	});

	it('checks saved files locally and accepts explicit full and JSON output options', () => {
		expect(HELP_TEXT).toContain('repo-lib status [--full] [--json]');
		expect(parseCliArguments(['status'])).toEqual({name: 'status', full: false, json: false});
		expect(parseCliArguments(['status', '--json', '--full'])).toEqual({name: 'status', full: true, json: true});
		expect(parseCliArguments(['--full', 'status'])).toEqual({name: 'status', full: true, json: false});
		expect(parseCliArguments(['add', '--', '--json', '--full'])).toEqual({
			name: 'add',
			paths: ['--json', '--full'],
		});
		expect(() => parseCliArguments(['status', 'extra'])).toThrow(/positional/u);
		expect(() => parseCliArguments(['status', '--all'])).toThrow(/only/u);
		for (const flag of ['--json', '--full']) {
			for (const prefix of [[], ['push'], ['list'], ['profile', 'create', 'Demo'], ['add', 'file']]) {
				expect(() => parseCliArguments([...prefix, flag])).toThrow(/only.*status/u);
			}
		}
	});

	it('supports help before or after the command and rejects unknown help topics', () => {
		expect(parseCliArguments(['help'])).toEqual({name: 'help'});
		for (const args of [
			['help', 'push'],
			['push', '--help'],
			['-h', 'push'],
		]) {
			expect(parseCliArguments(args)).toEqual({name: 'help', topic: 'push'});
		}
		expect(parseCliArguments(['profile', 'rename', '--help'])).toEqual({name: 'help', topic: 'profile'});
		for (const topic of ['bad', 'constructor', '__proto__']) {
			expect(() => parseCliArguments(['help', topic])).toThrow(/Unknown command/u);
		}
		expect(() => parseCliArguments(['help', 'push', 'pull'])).toThrow(/one command/u);
	});

	it('accepts repeatable project paths on local reports and a text summary on status', () => {
		const paths = ['config', 'local files/.env', '-file'];
		const query = ['--path', './config/', '--path=local files/.env', '--path=-file'];
		expect(parseCliArguments(['list', ...query])).toEqual({name: 'list', paths});
		expect(parseCliArguments([...query, 'status', '--summary', '--changed', '--linked', '--full', '--check'])).toEqual({
			name: 'status',
			paths,
			full: true,
			json: false,
			summary: true,
			changed: true,
			linked: true,
			check: true,
		});
		expect(parseCliArguments(['list', '--path=.', '--path', 'dir\\file'])).toMatchObject({
			paths: ['.', process.platform === 'win32' ? 'dir/file' : 'dir\\file'],
		});
		expect(parseCliArguments(['add', '--', '--path', '--summary'])).toEqual({
			name: 'add',
			paths: ['--path', '--summary'],
		});
		expect(helpText('status')).toContain('[--json | --summary]');
		for (const topic of ['status', 'list']) {
			expect(helpText(topic)).toContain('--path <path>');
			expect(helpText(topic)).toContain('--path=-file');
		}
	});

	it('rejects ambiguous output and invalid report filters without repeating private input', () => {
		expect(() => parseCliArguments(['status', '--summary', '--json'])).toThrow(/--summary.*--json/u);
		for (const prefix of [[], ['push'], ['workspace'], ['add', 'file'], ['vault', 'sync']]) {
			expect(() => parseCliArguments([...prefix, '--path', 'file'])).toThrow(/only.*status.*list/u);
			expect(() => parseCliArguments([...prefix, '--summary'])).toThrow(/only.*status/u);
		}
		expect(() => parseCliArguments(['list', '--summary'])).toThrow(/only.*status/u);
		for (const name of ['list', 'status']) {
			expect(() => parseCliArguments([name, 'file'])).toThrow(/positional.*--path/u);
			expect(() => parseCliArguments([name, '--path', '-file'])).toThrow(/--path=-file/u);
			expect(() => parseCliArguments([name, '--path'])).toThrow(UsageError);
			for (const value of [
				'',
				'/private',
				'C:\\private',
				'\\\\server\\private',
				'../private',
				'private/../file',
				'private/.GiT/config',
				'private/REMOTE-REPO.TXT',
				'.Repo-Lib-Profiles/private',
				'.repo-lib-vault/private',
				'private\0',
				'private\uD800',
			]) {
				const parse = () => parseCliArguments([name, '--path', 'valid', '--path', value]);
				expect(parse).toThrow(UsageError);
				expect(parse).not.toThrow(/private/u);
			}
		}
	});

	it('parses named workspace commands separately from project and profile names', () => {
		const parse = (...args: string[]) => parseCliArguments(['workspace', ...args]);
		expect(parse()).toEqual({name: 'workspace', request: {action: 'list'}});
		expect(parse('list')).toEqual(parse());
		expect(parse('add', 'Client A')).toEqual({name: 'workspace', request: {action: 'add', name: 'Client A'}});
		for (const action of ['switch', 'archive', 'unarchive'])
			expect(parse(action, 'Work')).toEqual({name: 'workspace', request: {action, target: 'Work'}});
		expect(parse('rename', 'Default', 'Personal')).toEqual({
			name: 'workspace',
			request: {action: 'rename', target: 'Default', name: 'Personal'},
		});
		for (const args of [
			['add'],
			['switch', ' '],
			['list', 'extra'],
			['rename', 'A'],
			['rename', 'A', 'B', 'C'],
			['archive'],
			['delete', 'A'],
			['--all'],
		])
			expect(() => parse(...args)).toThrow();
		expect(HELP_TEXT).toContain('repo-lib workspace switch <name>');
	});

	it('rejects unknown, misplaced, and missing arguments', () => {
		expect(() => parseCliArguments(['wat'])).toThrow('Unknown command');
		expect(() => parseCliArguments(['pull', 'extra'])).toThrow('does not accept');
		expect(() => parseCliArguments(['add'])).toThrow('requires at least');
		expect(() => parseCliArguments(['list', '--all'])).toThrow('supported only');
		expect(() => parseCliArguments(['--wat'])).toThrow();
	});

	it('normalizes error and cancellation messages', () => {
		expect(errorMessage(new Error('broken'))).toBe('broken');
		expect(errorMessage('plain failure')).toBe('plain failure');
		expect(new CancelledError().exitCode).toBe(130);
	});
});
