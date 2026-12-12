import {stripVTControlCharacters} from 'node:util';
import {afterEach, expect, it, vi} from 'vitest';
import type {WorkflowUi} from '../src/core/workflows.js';

const render = vi.hoisted(() => vi.fn(() => ({waitUntilExit: async () => 130})));
vi.mock('ink', () => ({render}));
vi.mock('../src/ui/workflow-app.js', () => ({WorkflowApp: () => null}));
vi.mock('../src/core/workflows.js', async importOriginal => ({
	...(await importOriginal<typeof import('../src/core/workflows.js')>()),
	initWorkflow: async (ui: WorkflowUi) => ui.confirm('Continue?'),
	listWorkflow: async (ui: WorkflowUi) => {
		ui.info('first');
		ui.info('second');
	},
}));

const originalArgs = process.argv;
const originalExitCode = process.exitCode;
const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');

afterEach(() => {
	process.argv = originalArgs;
	process.exitCode = originalExitCode;
	if (stdinTTY) Object.defineProperty(process.stdin, 'isTTY', stdinTTY);
	else Reflect.deleteProperty(process.stdin, 'isTTY');
	if (stdoutTTY) Object.defineProperty(process.stdout, 'isTTY', stdoutTTY);
	else Reflect.deleteProperty(process.stdout, 'isTTY');
	render.mockClear();
	vi.restoreAllMocks();
	vi.resetModules();
});

async function run(command: string, inputTerminal: boolean, outputTerminal: boolean) {
	process.argv = ['node', 'repo-lib', command];
	Object.defineProperty(process.stdin, 'isTTY', {configurable: true, value: inputTerminal});
	Object.defineProperty(process.stdout, 'isTTY', {configurable: true, value: outputTerminal});
	const output: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
		output.push(String(value));
		callback?.(null);
		return true;
	});
	await import('../src/cli.js');
	return output.join('');
}

it.each([
	[true, false],
	[false, true],
	[false, false],
] as const)(
	'rejects prompts visibly when streams are redirected (stdin TTY=%s, stdout TTY=%s)',
	async (inputTerminal, outputTerminal) => {
		const output = await run('init', inputTerminal, outputTerminal);
		expect(output).toContain('× This command requires an interactive terminal for input.');
		expect(process.exitCode).toBe(1);
		expect(render).not.toHaveBeenCalled();
	},
);

it('enables visible Ink prompts when both terminal streams are attached', async () => {
	await run('init', true, true);
	expect(render).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({interactive: true}));
	expect(process.exitCode).toBe(130);
});

it.each([
	[true, true],
	[true, false],
	[false, true],
	[false, false],
] as const)(
	'writes each listing once without allocating an Ink frame (stdin TTY=%s, stdout TTY=%s)',
	async (inputTerminal, outputTerminal) => {
		const output = await run('list', inputTerminal, outputTerminal);
		expect(stripVTControlCharacters(output)).toBe('repo-lib\n• first\n• second\n');
		expect(process.exitCode).toBe(0);
		expect(render).not.toHaveBeenCalled();
	},
);
