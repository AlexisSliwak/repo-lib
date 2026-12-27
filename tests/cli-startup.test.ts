import {afterEach, expect, it, vi} from 'vitest';

// Informational/usage paths must work without initializing the terminal stack.
vi.mock('ink', () => {
	throw new Error('Terminal dependencies were loaded');
});
vi.mock('../src/core/workflows.js', () => {
	throw new Error('Workflows were loaded');
});

const originalArguments = process.argv;
const originalExitCode = process.exitCode;
afterEach(() => {
	process.argv = originalArguments;
	process.exitCode = originalExitCode;
	vi.restoreAllMocks();
	vi.resetModules();
});

it.each([
	{args: [], code: 0, pattern: /Usage:/u},
	{args: ['--help'], code: 0, pattern: /Usage:/u},
	{args: ['push', '--help'], code: 0, pattern: /Usage:/u},
	{args: ['help', 'status'], code: 0, pattern: /32 MiB[\s\S]+filenames[\s\S]+profile name/iu},
	{args: ['profile', '-h'], code: 0, pattern: /repo-lib profile switch Shared/u},
	{args: ['help', 'vault'], code: 0, pattern: /private by default[\s\S]+REPO_LIB_KEY_FILE/iu},
	{args: ['vault', 'info', '--fixture-secret'], code: 2, pattern: /Unknown option[\s\S]+repo-lib vault info/u},
	{args: ['help', 'add'], code: 0, pattern: /repo-lib add -- -/u},
	{args: ['help', 'unknown'], code: 2, pattern: /Unknown command/u},
	{args: ['add'], code: 2, pattern: /requires at least one path[\s\S]+repo-lib add \.env/u},
	{args: ['whats-new'], code: 0, pattern: /Repo Lib .*(Stable|Nightly)[\s\S]+profiles/iu},
	{args: ['vault', 'join', '--pick', 'fixture-secret'], code: 2, pattern: /--pick[\s\S]+repo-lib vault join --pick/u},
	{args: ['--check', 'push'], code: 2, pattern: /only.*status/u},
	{args: ['status', '--changed=fixture-secret'], code: 2, pattern: /Unknown option/u},
	{args: ['statsu'], code: 2, pattern: /repo-lib help status/u},
	{args: ['help', 'satus'], code: 2, pattern: /repo-lib help status/u},
	{args: ['STATUS'], code: 2, pattern: /repo-lib help status/u},
	{args: ['pusj'], code: 2, pattern: /repo-lib help push/u},
	{args: ['proffile'], code: 2, pattern: /repo-lib help profile/u},
	{args: ['fixture-secret'], code: 2, pattern: /Unknown command/u},
	{args: ['--version'], code: 0, pattern: /^\d+\.\d+\.\d+/u},
	{args: ['unknown-command'], code: 2, pattern: /Unknown command/u},
	{args: ['--all'], code: 2, pattern: /supported only/u},
	{args: ['--unknown-option'], code: 2, pattern: /Unknown option/u},
])('handles $args without loading interactive dependencies', async ({args, code, pattern}) => {
	process.argv = ['node', 'repo-lib', ...args];
	const output: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation(value => {
		output.push(String(value));
		return true;
	});
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		output.push(String(value));
		return true;
	});
	await import('../src/cli.js');
	expect(process.exitCode).toBe(code);
	expect(output.join('')).toMatch(pattern);
	expect(output.join('')).not.toContain('fixture-secret');
});

it.each([
	'init',
	'workspace',
	'vault',
	'status',
	'list',
	'add',
	'push',
	'pull',
	'profile',
	'export',
	'import',
	'whats-new',
])('shows focused, offline help for %s', async topic => {
	process.argv = ['node', 'repo-lib', topic, '--help'];
	const output: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation(value => {
		output.push(String(value));
		return true;
	});
	await import('../src/cli.js');
	expect(process.exitCode).toBe(0);
	expect(output.join('')).toContain('Usage:\n  repo-lib ' + topic);
	expect(output.join('')).not.toContain('Updates and support:');
});
