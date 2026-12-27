import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {cleanup} from 'ink-testing-library';
import {afterEach, expect, it} from 'vitest';
import {render} from './workflow-terminal.js';
import {WorkflowApp} from '../src/ui/workflow-app.js';
import {loadConfig, saveConfig} from '../src/core/config.js';
import {initWorkflow, workspaceWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, git, initRepository} from './helpers.js';

afterEach(() => cleanup());

it('starts interactive setup on encrypted storage and cancels before creating a workspace', async () => {
	await using box = await createSandbox();
	const instance = render(<WorkflowApp interactive workflow={ui => initWorkflow(ui, box.options(box.root))} />);
	await expect.poll(() => instance.lastFrame(), {timeout: 5000}).toMatch(/[❯>] Create an encrypted library/u);
	await instance.waitUntilRenderFlush();
	instance.stdin.write('\r');
	await expect.poll(() => instance.lastFrame()).toContain('Encrypted library folder');
	instance.stdin.write('\u001b');
	await expect.poll(() => instance.frames.join('\n')).toContain('Cancelled');
	await expect(loadConfig(box)).rejects.toMatchObject({code: 'CONFIG_NOT_FOUND'});
});

it('takes the two typed workspace paths without prepending the first library or current directory', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, box);
	const answers: string[] = [];
	let complete = false;
	const instance = render(
		<WorkflowApp
			interactive
			workflow={async ui => {
				await workspaceWorkflow(
					{
						...ui,
						text: async (...args) => {
							const answer = await ui.text(...args);
							answers.push(answer);
							return answer;
						},
					},
					{action: 'add', name: 'Work'},
					box.options(box.root),
				);
				complete = true;
			}}
		/>,
	);
	const waitFor = async (text: string) => {
		await expect.poll(() => instance.lastFrame(), {timeout: 5000}).toContain(text);
		await instance.waitUntilRenderFlush();
	};
	await waitFor('How should the library be created?');
	for (const selected of [
		/[❯>] Link to an encrypted library/u,
		/[❯>] Recover an encrypted backup/u,
		/[❯>] Create an empty plaintext library/u,
	]) {
		instance.stdin.write('\u001b[B');
		await expect.poll(() => instance.lastFrame()).toMatch(selected);
	}
	instance.stdin.write('\u001b[200~PLAINTEXT  empty\u001b[201~');
	await waitFor('1 of 1');
	expect(instance.lastFrame()).toContain('> Create an empty plaintext library');
	instance.stdin.write('\r');
	for (const [prompt, value] of [
		['Library directory', 'client-files'],
		['Worktree directory', 'client-projects'],
	] as const) {
		await waitFor(prompt);
		expect(instance.lastFrame()).not.toContain('PLAINTEXT');
		instance.stdin.write(value);
		await waitFor(value);
		instance.stdin.write('\r');
	}
	await expect.poll(() => answers.length).toBe(2);
	expect(answers).toEqual(['client-files', 'client-projects']);
	await waitFor('Older versions');
	instance.stdin.write('y');
	await expect.poll(() => complete, {timeout: 5000}).toBe(true);
	expect(await loadConfig(box)).toMatchObject({
		libraryRoot: path.join(box.root, 'client-files'),
		worktreeRoot: path.join(box.root, 'client-projects'),
	});
});

it.each([false, true])(
	'requires a fresh choice for consecutive select prompts (same options: %s)',
	async sameOptions => {
		const answers: string[] = [];
		const options = [
			{label: 'Remote A', value: 'a'},
			{label: 'Remote B', value: 'b'},
		];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.select('First project remote', options));
					answers.push(
						await ui.select(
							'Second project remote',
							sameOptions
								? options
								: [
										{label: 'Remote C', value: 'c'},
										{label: 'Remote D', value: 'd'},
									],
						),
					);
					ui.success('Finished choosing');
				}}
			/>,
		);
		await expect.poll(() => instance.lastFrame()).toContain('First project remote');
		await instance.waitUntilRenderFlush();
		instance.stdin.write('\u001B[B');
		await expect.poll(() => instance.lastFrame()).toMatch(/[❯>] Remote B/u);
		instance.stdin.write('\r');
		await expect.poll(() => instance.lastFrame()).toContain('Second project remote');
		await instance.waitUntilRenderFlush();
		expect(answers).toEqual(['b']);
		expect(instance.lastFrame()).toMatch(sameOptions ? /[❯>] Remote A/u : /[❯>] Remote C/u);
		instance.stdin.write('\r');
		await expect.poll(() => answers).toEqual(['b', sameOptions ? 'a' : 'c']);
	},
);

it('initialization collects separate remote choices for projects sharing the same remote options', async () => {
	const sandbox = await createSandbox();
	let instance: ReturnType<typeof render> | undefined;
	let running: Promise<unknown> | undefined;
	try {
		await mkdir(sandbox.library);
		for (const name of ['first', 'second']) {
			const repository = path.join(sandbox.worktree, name);
			await initRepository(repository);
			await git(repository, 'remote', 'add', 'a', 'https://example.invalid/a');
			await git(repository, 'remote', 'add', 'b', 'https://example.invalid/b');
		}
		let remotePrompts = 0;
		let completed = false;
		instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					running = initWorkflow(
						{
							...ui,
							text: async message => (message === 'Library directory' ? sandbox.library : sandbox.worktree),
							select: async (message, options) =>
								message === 'How should the library be created?'
									? 'existing'
									: ui.select(`Project ${++remotePrompts}: ${message}`, options),
						},
						{configPath: sandbox.configPath, cwd: sandbox.worktree},
					);
					await running;
					completed = true;
				}}
			/>,
		);
		// Repository discovery starts several real Git processes; allow contention
		// from the full suite while remaining below the repository's 20-second limit.
		await expect.poll(() => instance?.lastFrame(), {timeout: 10_000}).toContain('Project 1:');
		await instance.waitUntilRenderFlush();
		instance.stdin.write('\u001B[B');
		await expect.poll(() => instance?.lastFrame()).toMatch(/[❯>] b/u);
		instance.stdin.write('\r');
		await expect.poll(() => instance?.lastFrame()).toContain('Project 2:');
		await instance.waitUntilRenderFlush();
		expect(completed).toBe(false);
		expect(instance.lastFrame()).toMatch(/[❯>] a/u);
		instance.stdin.write('\r');
		await expect.poll(() => completed, {timeout: 5000}).toBe(true);
		expect(await readText(sandbox.library, 'first', 'remote-repo.txt')).toBe('https://example.invalid/b\n');
		expect(await readText(sandbox.library, 'second', 'remote-repo.txt')).toBe('https://example.invalid/a\n');
	} finally {
		// A failed assertion may leave discovery or a prompt in flight. Cancel and
		// drain initialization before deleting the repositories it is still using.
		instance?.stdin.write('\u0003');
		await running?.catch(() => undefined);
		cleanup();
		await sandbox.cleanup();
	}
});
