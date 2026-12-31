import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {discoverWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const state = vi.hoisted(() => ({afterCopy: undefined as (() => Promise<void>) | undefined, copies: 0}));
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		copyFileAtomic: async (...args: Parameters<typeof actual.copyFileAtomic>) => {
			await actual.copyFileAtomic(...args);
			state.copies++;
			await state.afterCopy?.();
		},
	};
});
afterEach(() => {
	state.afterCopy = undefined;
	state.copies = 0;
});

it.each(syncCommands)('%s stops before the next copy when the mapped library becomes a Git project', async command => {
	const sandbox = await createSandbox();
	try {
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		for (const file of ['a-first', 'b-second']) {
			await writeFile(path.join(project, file), 'worktree');
			await writeFile(path.join(library, file), 'library');
		}
		state.afterCopy = async () => {
			state.afterCopy = undefined;
			await git(library, 'init', '-b', 'main');
			await git(library, 'add', 'b-second');
		};
		const ui = new FakeUi({confirm: [true, true]});
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['a-first', 'b-second']);
		await expect(operation).rejects.toThrow(/nested Git/u);
		expect(state.copies).toBe(1);
		expect(await readText(command === 'pull' ? project : library, 'a-first')).toBe(
			command === 'pull' ? 'library' : 'worktree',
		);
		expect(await readText(project, 'b-second')).toBe('worktree');
		expect(await readText(library, 'b-second')).toBe('library');
		expect(ui.messagesOf('success')).toEqual([]);
	} finally {
		state.afterCopy = undefined;
		await sandbox.cleanup();
	}
});

it('discovery rejects a mapped library Git boundary created during new-file approval', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, 'payload'), 'new payload');
	const ui = new FakeUi();
	ui.reviewSync = async plan => {
		expect(plan.create).toEqual(['payload']);
		await git(library, 'init', '-b', 'main');
		return true;
	};
	await expect(discoverWorkflow(ui, sandbox.options(project))).rejects.toThrow(/nested Git/u);
	expect(state.copies).toBe(0);
	await expect(readFile(path.join(library, 'payload'))).rejects.toMatchObject({code: 'ENOENT'});
});
