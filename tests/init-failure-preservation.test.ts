import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {initWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';

const failure = vi.hoisted(() => ({inject: true}));
vi.mock('../src/core/config.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/config.js')>();
	return {
		...actual,
		saveConfig: async (...args: Parameters<typeof actual.saveConfig>) => {
			if (!failure.inject) return actual.saveConfig(...args);
			// Simulate another writer using the published library before config I/O fails.
			await writeFile(path.join(args[0].libraryRoot, 'new-private-file'), 'preserve my data');
			throw new actual.ConfigError('simulated configuration save failure');
		},
	};
});

afterEach(() => {
	failure.inject = true;
});

it.each(['empty', 'existing'].flatMap(mode => [false, true].map(existing => ({mode, existing}))))(
	'preserves the published library after config failure ($mode, pre-existing: $existing)',
	async ({mode, existing}) => {
		await using sandbox = await createSandbox();
		if (existing) await mkdir(sandbox.library);
		if (mode === 'existing') {
			const project = path.join(sandbox.worktree, 'project');
			await initRepository(project, {commit: false});
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		}
		await mkdir(path.dirname(sandbox.configPath));
		const ui = new FakeUi({confirm: [true], text: [sandbox.library, sandbox.worktree]});
		ui.select = async () => {
			await writeFile(sandbox.configPath, 'previous configuration');
			return mode;
		};
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow(
			'simulated configuration save failure',
		);
		expect(await readText(sandbox.library, 'new-private-file')).toBe('preserve my data');
		expect(await readFile(sandbox.configPath, 'utf8')).toBe('previous configuration');
		if (mode === 'existing')
			expect(await readText(sandbox.library, 'project', 'remote-repo.txt')).toBe('https://example.invalid/repo\n');
		expect(
			ui.messages.some(
				item => item.kind === 'warning' && item.message.includes(sandbox.library) && item.message.includes('preserved'),
			),
		).toBe(true);
		expect(ui.messagesOf('success')).toEqual([]);
		expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
	},
);

it.each(['empty', 'existing'])('preserves initialized entries on a real config type failure (%s)', async mode => {
	await using sandbox = await createSandbox();
	failure.inject = false;
	if (mode === 'existing') {
		const project = path.join(sandbox.worktree, 'project');
		await initRepository(project, {commit: false});
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
	}
	const ui = new FakeUi({confirm: [true], text: [sandbox.library, sandbox.worktree]});
	ui.select = async () => {
		await mkdir(sandbox.configPath, {recursive: true});
		await writeFile(path.join(sandbox.configPath, 'sentinel'), 'preserve configuration directory');
		return mode;
	};
	await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow('regular file');
	expect(await readdir(sandbox.library)).toEqual(mode === 'empty' ? [] : ['project']);
	if (mode === 'existing')
		expect(await readText(sandbox.library, 'project', 'remote-repo.txt')).toBe('https://example.invalid/repo\n');
	expect(await readText(sandbox.configPath, 'sentinel')).toBe('preserve configuration directory');
	expect(ui.messages.some(item => item.message.includes('was preserved'))).toBe(true);
});

it.each(['invalid', 'directory'])('does not start setup with an existing %s configuration', async type => {
	await using box = await createSandbox();
	await mkdir(path.dirname(box.configPath), {recursive: true});
	if (type === 'invalid') await writeFile(box.configPath, 'configuration in progress');
	else await mkdir(box.configPath);
	const ui = new FakeUi({confirm: [true], select: ['empty'], text: [box.library, box.worktree]});
	await expect(initWorkflow(ui, box)).rejects.toThrow(/valid JSON|regular file/u);
	expect(ui.messages).toEqual([]);
	await expect(readdir(box.library)).rejects.toMatchObject({code: 'ENOENT'});
});
