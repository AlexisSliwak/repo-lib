import {mkdir, readFile, readdir, rename, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {initWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';

const mutation = vi.hoisted(() => ({beforeWrite: undefined as ((filename: string) => Promise<void>) | undefined}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
			await mutation.beforeWrite?.(String(args[0]));
			return actual.writeFile(...args);
		},
	};
});
afterEach(() => {
	mutation.beforeWrite = undefined;
});

it.each(['nonempty', 'replaced'])(
	'preserves an existing destination that becomes %s during registration',
	async change => {
		await using sandbox = await createSandbox();
		await mkdir(sandbox.library);
		await initRepository(path.join(sandbox.worktree, 'project'), {commit: false});
		const ui = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]});
		ui.confirm = async message => {
			if (message.startsWith('Create your local library')) return true;
			if (change === 'replaced') {
				await rename(sandbox.library, path.join(sandbox.root, 'original-library'));
				await mkdir(sandbox.library);
			}
			await writeFile(path.join(sandbox.library, 'sentinel'), 'external data');
			return true;
		};
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow(
			change === 'nonempty' ? 'must be empty' : 'changed during initialization',
		);
		expect(await readText(sandbox.library, 'sentinel')).toBe('external data');
		expect(await readdir(sandbox.library)).toEqual(['sentinel']);
		await expect(stat(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
	},
);

it.each([
	'write failure',
	'partial write',
	'concurrent marker',
	'concurrent directory',
	'cancellation',
	'final cancellation',
])('preserves completed entries and concurrent data after %s', async failure => {
	const sandbox = await createSandbox();
	try {
		await mkdir(sandbox.library);
		for (const name of ['a', 'b']) {
			const project = path.join(sandbox.worktree, name);
			await initRepository(project, {commit: false});
			await git(project, 'remote', 'add', 'origin', `https://example.invalid/${name}`);
		}
		const controller = new AbortController();
		const ui = new FakeUi({
			confirm: [true],
			select: ['existing'],
			text: [sandbox.library, sandbox.worktree],
			signal: controller.signal,
		});
		const first = path.join(sandbox.library, 'a', 'remote-repo.txt');
		const second = path.join(sandbox.library, 'b', 'remote-repo.txt');
		mutation.beforeWrite = async filename => {
			if (failure === 'cancellation' && filename === first) {
				controller.abort(new CancelledError());
			} else if (failure === 'concurrent directory' && filename === first) {
				mutation.beforeWrite = undefined;
				await mkdir(path.dirname(second));
				await writeFile(path.join(path.dirname(second), 'sentinel'), 'external data');
			} else if (filename === second) {
				mutation.beforeWrite = undefined;
				if (failure === 'final cancellation') controller.abort(new CancelledError());
				else if (failure === 'concurrent marker') await writeFile(second, 'external marker');
				else if (failure === 'partial write') {
					await writeFile(second, 'https://example.invalid/');
					throw new Error('simulated disk-full after partial write');
				} else throw new Error('simulated publication failure');
			}
		};
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow();
		expect(await readFile(first, 'utf8')).toBe('https://example.invalid/a\n');
		if (failure === 'concurrent marker') expect(await readFile(second, 'utf8')).toBe('external marker');
		else if (failure === 'partial write') expect(await readFile(second, 'utf8')).toBe('https://example.invalid/');
		else if (failure === 'final cancellation')
			expect(await readFile(second, 'utf8')).toBe('https://example.invalid/b\n');
		else await expect(stat(second)).rejects.toMatchObject({code: 'ENOENT'});
		if (failure === 'concurrent directory')
			expect(await readFile(path.join(path.dirname(second), 'sentinel'), 'utf8')).toBe('external data');
		await expect(stat(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		expect(
			ui.messages.some(
				message => message.kind === 'warning' && message.message.includes('completed entries were preserved'),
			),
		).toBe(true);
		expect(ui.messagesOf('success')).toEqual([]);
		expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
	} finally {
		mutation.beforeWrite = undefined;
		await sandbox.cleanup();
	}
});
