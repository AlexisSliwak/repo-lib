import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {listWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, readText} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(['.', 'group/project'])('protects the configured library Git root when listing %s', async name => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox, name);
	await registerProjects(sandbox, [name]);
	await writeFile(path.join(library, 'notes'), 'stored');
	const ui = new FakeUi();
	expect(await listWorkflow(ui, sandbox.options(project))).toEqual(['notes']);
	ui.messages.length = 0;

	await git(sandbox.library, 'init', '-b', 'main');
	await expect(listWorkflow(ui, sandbox.options(project))).rejects.toThrow(/library root contains Git metadata/u);
	expect(ui.messages).toEqual([]);
});

it.each(syncCommands)('%s stops when a Git marker appears at the library root during registration', async command => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await git(project, 'remote', 'add', 'first', 'https://example.invalid/first');
	await git(project, 'remote', 'add', 'second', 'https://example.invalid/second');
	await registerProjects(sandbox, []);
	const originalConfig = await readFile(sandbox.configPath, 'utf8');
	await writeFile(path.join(library, 'tracked.txt'), 'stored');
	const ui = new FakeUi();
	ui.select = async () => {
		await writeFile(path.join(sandbox.library, '.git'), 'gitdir: elsewhere\n');
		return '0';
	};

	await expect(runSync(command, ui, sandbox.options(project), ['tracked.txt'])).rejects.toThrow(
		/library root contains Git metadata/u,
	);
	expect(await readFile(sandbox.configPath, 'utf8')).toBe(originalConfig);
	expect(await readText(library, 'tracked.txt')).toBe('stored');
	await expect(readFile(path.join(library, 'remote-repo.txt'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(ui.messagesOf('success')).toEqual([]);
});
