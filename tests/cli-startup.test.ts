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
	{args: ['whats-new'], code: 0, pattern: /Repo Lib .*(Stable|Nightly)[\s\S]+profiles/iu},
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
});
