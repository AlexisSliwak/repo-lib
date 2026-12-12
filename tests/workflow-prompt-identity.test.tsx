import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {cleanup, render} from 'ink-testing-library';
import {afterEach, expect, it} from 'vitest';
import {WorkflowApp} from '../src/ui/workflow-app.js';
import {initWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, git, initRepository} from './helpers.js';

afterEach(() => cleanup());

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
		await new Promise<void>(resolve => setImmediate(resolve));
		instance.stdin.write('\u001B[B');
		await expect.poll(() => instance.lastFrame()).toMatch(/[❯>] Remote B/u);
		instance.stdin.write('\r');
		await expect.poll(() => instance.lastFrame()).toContain('Second project remote');
		await new Promise<void>(resolve => setImmediate(resolve));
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
		await new Promise<void>(resolve => setImmediate(resolve));
		instance.stdin.write('\u001B[B');
		await expect.poll(() => instance?.lastFrame()).toMatch(/[❯>] b/u);
		instance.stdin.write('\r');
		await expect.poll(() => instance?.lastFrame()).toContain('Project 2:');
		await new Promise<void>(resolve => setImmediate(resolve));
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
