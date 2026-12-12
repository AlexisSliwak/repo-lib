import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {collectSelectedFiles, walkRegularFiles} from '../src/core/filesystem.js';
import {discoverGitRepositories} from '../src/core/git.js';
import {addWorkflow, initWorkflow, listWorkflow, pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const scan = vi.hoisted(() => ({
	stopAt: '',
	visited: [] as string[],
	controller: undefined as AbortController | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			if (scan.controller !== undefined) scan.visited.push(String(args[0]));
			const result = await actual.readdir(...args);
			if (String(args[0]) === scan.stopAt) scan.controller?.abort(new CancelledError());
			return result;
		},
	};
});

afterEach(() => {
	scan.stopAt = '';
	scan.visited = [];
	scan.controller = undefined;
});

it.each(['discovery', 'walk', 'selection'])('does no directory reads when %s starts cancelled', async kind => {
	const sandbox = await createSandbox();
	try {
		scan.controller = new AbortController();
		scan.controller.abort(new CancelledError());
		const signal = scan.controller.signal;
		await expect(
			kind === 'discovery'
				? discoverGitRepositories(sandbox.worktree, signal)
				: kind === 'walk'
					? walkRegularFiles(sandbox.worktree, {}, signal)
					: collectSelectedFiles(sandbox.worktree, [], [], signal),
		).rejects.toBeInstanceOf(CancelledError);
		expect(scan.visited).toEqual([]);
	} finally {
		scan.controller = undefined;
		await sandbox.cleanup();
	}
});

it.each(['before start', 'after directory input'])(
	'initialization cancelled %s creates no directories or configuration',
	async timing => {
		await using sandbox = await createSandbox();
		const worktree = path.join(sandbox.root, 'new-worktree');
		const controller = new AbortController();
		const ui = new FakeUi({select: ['empty'], text: [sandbox.library, worktree], signal: controller.signal});
		if (timing === 'before start') controller.abort(new CancelledError());
		else {
			const answer = ui.text.bind(ui);
			ui.text = async (message, placeholder) => {
				const value = await answer(message, placeholder);
				if (message === 'Worktree directory') controller.abort(new CancelledError());
				return value;
			};
		}
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toBeInstanceOf(CancelledError);
		expect(await readdir(sandbox.root)).toEqual(['worktree']);
		if (timing === 'before start') expect(ui.messages).toEqual([]);
	},
);

it.each(['init', 'add', 'push', 'pull', 'list'])(
	'%s stops scanning immediately after cancellation during a directory read',
	async command => {
		const sandbox = await createSandbox();
		try {
			const project = path.join(sandbox.worktree, 'project');
			const stored = path.join(sandbox.library, 'project');
			await initRepository(project, {commit: false});
			await mkdir(path.join(project, 'child'));
			await writeFile(path.join(project, 'child', 'payload'), 'worktree');
			if (command !== 'init') {
				await mkdir(path.join(stored, 'child'), {recursive: true});
				await writeFile(path.join(stored, 'child', 'payload'), 'library');
				await registerProjects(sandbox, ['project']);
			}
			scan.controller = new AbortController();
			scan.stopAt = command === 'init' ? sandbox.worktree : command === 'add' ? project : stored;
			const ui = new FakeUi({
				select: ['existing'],
				text: [sandbox.library, sandbox.worktree],
				confirm: [true, true],
				signal: scan.controller.signal,
			});
			const options = sandbox.options(project);
			const operation =
				command === 'init'
					? initWorkflow(ui, options)
					: command === 'add'
						? addWorkflow(ui, ['.'], options)
						: command === 'push'
							? pushWorkflow(ui, false, options)
							: command === 'pull'
								? pullWorkflow(ui, options)
								: listWorkflow(ui, options);
			await expect(operation).rejects.toBeInstanceOf(CancelledError);
			expect(scan.visited).toEqual([scan.stopAt]);
			expect(ui.messagesOf('success')).toEqual([]);
			expect(await readText(project, 'child', 'payload')).toBe('worktree');
			if (command !== 'init') expect(await readText(stored, 'child', 'payload')).toBe('library');
			else await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
			scan.controller = undefined;
			expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
		} finally {
			scan.controller = undefined;
			await sandbox.cleanup();
		}
	},
);
