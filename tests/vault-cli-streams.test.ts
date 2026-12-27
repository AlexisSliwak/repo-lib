import {EventEmitter} from 'node:events';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {saveConfig} from '../src/core/config.js';
import type {VaultRequest} from '../src/core/requests.js';
import {prepareVault, VaultSession} from '../src/core/vault-session.js';
import type {WorkflowOptions, WorkflowUi} from '../src/core/workflows.js';
import {createSandbox, initRepository} from './helpers.js';

vi.mock('ink', () => {
	throw new Error('Listings and redirected commands must not load Ink');
});

const answers: string[] = [];
const requests: VaultRequest[] = [];
let projectOptions: WorkflowOptions | undefined;
vi.mock('../src/core/workflows.js', importOriginal => ({
	inspectProjectWorkflow: async (ui: WorkflowUi) => {
		if (projectOptions) {
			const workflows = await importOriginal<typeof import('../src/core/workflows.js')>();
			return workflows.inspectProjectWorkflow(ui, projectOptions);
		}
		answers.push(await ui.secret!('Unlock vault'));
		return {rows: [], profile: {current: 'Shared', overrides: []}};
	},
	listWorkflow: async (ui: WorkflowUi) => {
		answers.push(await ui.secret!('Unlock vault'));
		ui.info('saved-file');
	},
	vaultWorkflow: async (ui: WorkflowUi, request: VaultRequest) => {
		requests.push(request);
		answers.push(await ui.secret!('Unlock vault'));
		ui.success('Vault ready');
	},
}));

class Terminal extends EventEmitter {
	isTTY = true;
	isRaw = false;
	readable = true;
	readableFlowing = false;
	setRawMode = vi.fn((enabled: boolean) => {
		this.isRaw = enabled;
	});
	resume = vi.fn(() => {
		this.readableFlowing = true;
	});
	pause() {
		this.readableFlowing = false;
	}
}

const originalArgs = process.argv;
const originalCode = process.exitCode;
const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const stderrTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
afterEach(() => {
	process.argv = originalArgs;
	process.exitCode = originalCode;
	Object.defineProperty(process, 'stdin', originalStdin);
	if (stdoutTTY) Object.defineProperty(process.stdout, 'isTTY', stdoutTTY);
	else Reflect.deleteProperty(process.stdout, 'isTTY');
	if (stderrTTY) Object.defineProperty(process.stderr, 'isTTY', stderrTTY);
	else Reflect.deleteProperty(process.stderr, 'isTTY');
	answers.length = 0;
	requests.length = 0;
	projectOptions = undefined;
	vi.restoreAllMocks();
	vi.resetModules();
});

function terminal({input = true, output = true, error = true} = {}) {
	const stdin = new Terminal();
	stdin.isTTY = input;
	Object.defineProperty(process, 'stdin', {configurable: true, value: stdin});
	Object.defineProperty(process.stdout, 'isTTY', {configurable: true, value: output});
	Object.defineProperty(process.stderr, 'isTTY', {configurable: true, value: error});
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
		stdout.push(String(value));
		callback?.(null);
		return true;
	});
	const prompted = new Promise<void>(resolve => {
		vi.spyOn(process.stderr, 'write').mockImplementation(value => {
			stderr.push(String(value));
			if (String(value).includes('input hidden')) resolve();
			return true;
		});
	});
	return {
		stdin,
		stdout,
		stderr,
		async run(...args: string[]) {
			process.argv = ['node', 'repo-lib', ...args];
			await import('../src/cli.js');
			return process.exitCode;
		},
		async waitForPrompt() {
			await prompted;
			expect(stderr.join('')).toMatch(/Unlock .*hidden/u);
			expect(stdin.isRaw).toBe(true);
		},
	};
}

it('keeps the vault open through a real Git comparison without including credentials or contents in JSON', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'project');
	await initRepository(project);
	const passphrase = '  synthetic-secret-e\u0301  ';
	const payload = 'synthetic-private-contents';
	await writeFile(path.join(project, '.env'), payload);
	const options = {...box.options(project), env: {}};
	const access = {secret: async () => passphrase};
	{
		using credentials = await prepareVault(access, [box.worktree, box.library], options);
		using session = await VaultSession.create(access, box.library, credentials);
		await session.begin();
		session.enroll(box.worktree);
		const saved = path.join(box.library, 'project');
		session.tree.mkdir(saved, true);
		async function* contents() {
			yield Buffer.from(payload);
		}
		await session.tree.write(path.join(saved, '.env'), contents(), true);
		const linked = path.join(saved, 'common');
		await session.tree.write(linked, contents(), true);
		session.tree.share('share', 'project', linked);
		session.tree.rememberMatch(linked, 'a'.repeat(64));
		await writeFile(path.join(project, 'common'), 'a different private checkout');
		await session.commit();
		await saveConfig(
			{worktreeRoot: box.worktree, libraryRoot: box.library, projects: ['project'], vault: session.binding},
			options,
			null,
		);
	}
	const before = await readFile(box.configPath);
	projectOptions = options;
	const {stdin, stdout, stderr, run, waitForPrompt} = terminal();
	const result = run('status', '--json');
	await Promise.race([waitForPrompt(), result]);
	stdin.emit('data', passphrase + '\r');
	expect(await result, stderr.join('')).toBe(0);
	expect(JSON.parse(stdout.join(''))).toMatchObject({
		files: [
			{file: '.env', condition: 'same', scope: 'shared', linked: false},
			{file: 'common', condition: 'different', scope: 'shared', linked: true, linkChange: 'conflict'},
		],
	});
	expect([...stdout, ...stderr].join('')).not.toMatch(
		/synthetic-secret|synthetic-private-contents|private checkout|[a-f0-9]{64}/u,
	);
	expect(await readFile(box.configPath)).toEqual(before);
});

it.each([['status', '--json'], ['list'], ['vault', 'info'], ['vault', 'verify']])(
	'unlocks %s with no echo, preserves split Unicode and restores the terminal',
	async (...args) => {
		const {stdin, stdout, stderr, run, waitForPrompt} = terminal();
		const result = run(...args);
		await waitForPrompt();
		const value = '  synthetic-secret-e\u0301🗝';
		const bytes = Buffer.from(value);
		stdin.emit('data', bytes.subarray(0, -1));
		stdin.emit('data', bytes.subarray(-1));
		stdin.emit('data', '🚀\u007f  \r');
		expect(await result).toBe(0);
		expect(answers).toEqual([value + '  ']);
		expect(stdin.isRaw).toBe(false);
		expect(stdin.readableFlowing).toBe(false);
		expect(stdin.listenerCount('data')).toBe(0);
		expect([...stdout, ...stderr].join('')).not.toContain('synthetic-secret');
		expect(stdout.join('')).not.toContain('Unlock vault');
		if (args[0] === 'status') expect(JSON.parse(stdout.join(''))).toMatchObject({profile: 'Shared', files: []});
		else if (args[0] === 'list') expect(stdout.join('')).toContain('saved-file');
		else expect(requests).toEqual([{action: args[1]}]);
	},
);

it.each([{input: false}, {output: false}, {error: false}])(
	'refuses a hidden prompt with redirected streams (%j) without reading or printing a prompt',
	async streams => {
		const {stdin, stdout, stderr, run} = terminal(streams);
		expect(await run('status', '--json')).toBe(1);
		expect(stdout.join('')).toBe('');
		expect(stderr.join('')).toContain('REPO_LIB_KEY_FILE');
		expect(stderr.join('')).not.toContain('Unlock vault');
		expect(stdin.setRawMode).not.toHaveBeenCalled();
		expect(stdin.resume).not.toHaveBeenCalled();
		expect(answers).toEqual([]);
	},
);

it.each(['\u0003', '\u0004', '\u001b', 'SIGINT', 'end', 'close', 'error', 'invalid bytes'])(
	'discards unfinished input and restores echo after %j',
	async event => {
		const {stdin, stdout, stderr, run, waitForPrompt} = terminal();
		const result = run('status', '--json');
		await waitForPrompt();
		stdin.emit('data', 'synthetic-secret');
		if (event === 'SIGINT') process.emit('SIGINT', 'SIGINT');
		else if (event === 'invalid bytes') stdin.emit('data', Buffer.from([0xff]));
		else if (event === 'error') stdin.emit('error', new Error('synthetic-secret'));
		else if (event === 'end' || event === 'close') stdin.emit(event);
		else stdin.emit('data', event);
		const cancelled = event === 'SIGINT' || event.length === 1;
		expect(await result).toBe(cancelled ? 130 : 1);
		expect(stdout.join('')).toBe('');
		expect(stderr.join('')).not.toContain('synthetic-secret');
		expect(answers).toEqual([]);
		expect(stdin.isRaw).toBe(false);
		expect(stdin.readableFlowing).toBe(false);
		for (const name of ['data', 'end', 'close', 'error']) expect(stdin.listenerCount(name)).toBe(0);
	},
);

it('fails closed if the terminal cannot disable echo', async () => {
	const {stdin, stdout, stderr, run} = terminal();
	stdin.setRawMode.mockImplementation(() => {});
	expect(await run('status', '--json')).toBe(1);
	expect(stdout.join('')).toBe('');
	expect(stderr.join('')).not.toContain('Unlock vault');
	expect(stdin.resume).not.toHaveBeenCalled();
});

it('preserves a terminal that was already in raw mode and flowing', async () => {
	const {stdin, run, waitForPrompt} = terminal();
	stdin.isRaw = true;
	stdin.readableFlowing = true;
	const result = run('list');
	await waitForPrompt();
	stdin.emit('data', '  exact input  \r\n');
	expect(await result).toBe(0);
	expect(answers).toEqual(['  exact input  ']);
	expect(stdin.isRaw).toBe(true);
	expect(stdin.readableFlowing).toBe(true);
});

it('stops reading and restores echo if command output fails at the prompt', async () => {
	const {stdin, stdout, stderr, run, waitForPrompt} = terminal();
	const result = run('status', '--json');
	await waitForPrompt();
	stdin.emit('data', 'synthetic-secret');
	process.stdout.emit('error', new Error('broken pipe'));
	expect(await result).toBe(1);
	expect(stdout.join('')).toBe('');
	expect(stderr.join('')).toContain('broken pipe');
	expect(stderr.join('')).not.toContain('synthetic-secret');
	expect(stdin.isRaw).toBe(false);
	expect(stdin.listenerCount('data')).toBe(0);
	expect(answers).toEqual([]);
});

it('dispatches the exact sharing request and refuses piped passphrases', async () => {
	const {stdin, stdout, run} = terminal({input: false});
	expect(await run('vault', 'share', 'config/.env')).toBe(1);
	expect(requests).toEqual([{action: 'share', file: 'config/.env'}]);
	expect(stdout.join('')).toContain('REPO_LIB_KEY_FILE');
	expect(stdin.resume).not.toHaveBeenCalled();
});
