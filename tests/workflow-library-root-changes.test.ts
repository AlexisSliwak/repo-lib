import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(syncCommands.flatMap(command => ['project', 'ancestor'].map(boundary => ({command, boundary}))))(
	'$command preserves a library $boundary that becomes a Git repository during remote selection',
	async ({command, boundary}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'group/project');
		await git(project, 'remote', 'add', 'first', 'https://example.invalid/first');
		await git(project, 'remote', 'add', 'second', 'https://example.invalid/second');
		await registerProjects(sandbox, ['group/project']);
		await writeFile(path.join(project, 'payload'), 'incoming worktree payload');
		await writeFile(path.join(library, 'payload'), 'protected library repository source');
		const ui = new FakeUi({confirm: [true]});
		ui.select = async () => {
			const repository = boundary === 'project' ? library : path.dirname(library);
			await initRepository(repository);
			await git(repository, 'add', path.relative(repository, path.join(library, 'payload')));
			return '0';
		};
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['payload']);
		const failure: unknown = await operation.catch(error => error);
		expect(await readText(library, 'payload')).toBe('protected library repository source');
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/nested Git/u);
		await expect(readFile(path.join(library, 'remote-repo.txt'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(ui.messagesOf('success')).toEqual([]);
	},
);

it.each(syncCommands.flatMap(command => ['project', 'ancestor'].map(boundary => ({command, boundary}))))(
	'$command preserves both copies when its library $boundary becomes a repository during overwrite approval',
	async ({command, boundary}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'group/project');
		await registerProjects(sandbox, ['group/project']);
		await writeFile(path.join(project, 'payload'), 'worktree payload');
		await writeFile(path.join(library, 'payload'), 'protected library source');
		const ui = new FakeUi();
		let created = false;
		ui.confirm = async message => {
			if (message.startsWith('Overwrite')) {
				const repository = boundary === 'project' ? library : path.dirname(library);
				await initRepository(repository);
				await git(repository, 'add', path.relative(repository, path.join(library, 'payload')));
				created = true;
			}
			return true;
		};
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['payload']);
		const failure: unknown = await operation.catch(error => error);
		expect(created).toBe(true);
		expect(await readText(library, 'payload')).toBe('protected library source');
		expect(await readText(project, 'payload')).toBe('worktree payload');
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/nested Git/u);
		expect(ui.messagesOf('success')).toEqual([]);
	},
);

it.each(['project', 'ancestor'])(
	'does not prune a library %s repository created during local-only push confirmation',
	async boundary => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'group/project');
		await registerProjects(sandbox, ['group/project']);
		await writeFile(path.join(library, 'tracked.txt'), 'protected source');
		const ui = new FakeUi();
		ui.confirm = async () => {
			const repository = boundary === 'project' ? library : path.dirname(library);
			await git(repository, 'init', '-b', 'main');
			await git(repository, 'add', path.relative(repository, path.join(library, 'tracked.txt')));
			return true;
		};
		const failure: unknown = await pushWorkflow(ui, false, sandbox.options(project)).catch(error => error);
		expect(await readText(library, 'tracked.txt')).toBe('protected source');
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/nested Git/u);
		expect(ui.messagesOf('success')).toEqual([]);
	},
);
