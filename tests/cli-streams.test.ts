import {stripVTControlCharacters} from 'node:util';
import {afterEach, expect, it, vi} from 'vitest';
import type {WorkflowUi} from '../src/core/workflows.js';

const render = vi.hoisted(() => vi.fn(() => ({waitUntilExit: async () => 130})));
vi.mock('ink', () => ({render}));
vi.mock('../src/ui/workflow-app.js', () => ({WorkflowApp: () => null}));
vi.mock('../src/core/workflows.js', async importOriginal => ({
	...(await importOriginal<typeof import('../src/core/workflows.js')>()),
	initWorkflow: async (ui: WorkflowUi) => ui.confirm('Continue?'),
	vaultWorkflow: async (ui: WorkflowUi) => ui.success('Vault verified'),
	workspaceWorkflow: async (ui: WorkflowUi) => ui.success('Workspace updated'),
	inspectProjectWorkflow: async () => ({rows: [], profile: {current: 'Shared', overrides: []}}),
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

async function run(command: string, inputTerminal: boolean, outputTerminal: boolean, ...args: string[]) {
	process.argv = ['node', 'repo-lib', command, ...args];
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
	['create', 'Work'],
	['encrypt'],
	['link'],
	['backup'],
	['recover'],
	['share', '.env'],
	['join', '.env'],
	['join', '--pick'],
	['sync'],
	['sync', '.env'],
	['detach', '.env'],
])('keeps interactive review available for vault %s', async (...args) => {
	await run('vault', true, true, ...args);
	expect(render).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({interactive: true}));
	expect(process.exitCode).toBe(130);
});

it('uses plain JSON with no prompt or color even on an interactive terminal', async () => {
	const output = await run('status', true, true, '--json');
	expect(JSON.parse(output)).toMatchObject({profile: 'Shared', files: []});
	expect(render).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(0);
});

it('runs read-only vault verification directly even on a terminal', async () => {
	expect(await run('vault', true, true, 'verify')).toContain('Vault verified');
	expect(render).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(0);
});

it('prints the active workspace list directly on a terminal', async () => {
	expect(await run('workspace', true, true)).toContain('Workspace updated');
	expect(render).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(0);
});

it.each(['switch', 'archive', 'unarchive'])('runs workspace %s without starting the prompt UI', async action => {
	const output = await run('workspace', true, true, action, 'Office');
	expect(stripVTControlCharacters(output)).toContain('Workspace updated');
	expect(render).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(0);
});

it.each([
	['add', 'Office'],
	['rename', 'Default', 'Office'],
])('keeps approval available for workspace %s', async (...args) => {
	await run('workspace', true, true, ...args);
	expect(render).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({interactive: true}));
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
