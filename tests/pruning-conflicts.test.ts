import {mkdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, publishToBareRemote, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

it.each(['push', 'pull'])(
	'%s preserves library-only descendants when their parent becomes an indexed file',
	async command => {
		await using sandbox = await createSandbox();
		const project = path.join(sandbox.worktree, 'project');
		const library = path.join(sandbox.library, 'project');
		await initRepository(project, {commit: false});
		await mkdir(path.join(library, 'private'), {recursive: true});
		await writeFile(path.join(library, 'private', '.env'), 'only surviving copy');
		await writeFile(path.join(project, 'private'), 'new tracked file');
		await git(project, 'add', 'private');
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(project, 'a-safe'), 'worktree');
		await writeFile(path.join(library, 'a-safe'), 'library');
		const options = sandbox.options(project);
		const ui = new FakeUi({confirm: [true, true]});
		await expect(command === 'push' ? pushWorkflow(ui, options) : pullWorkflow(ui, options)).rejects.toThrow(
			/directory.*tracked|tracked.*directory/u,
		);
		expect(await readText(library, 'private', '.env')).toBe('only surviving copy');
		expect(await readText(project, 'private')).toBe('new tracked file');
		expect(await readText(project, 'a-safe')).toBe('worktree');
		expect(await readText(library, 'a-safe')).toBe('library');
		expect(ui.messagesOf('success')).toEqual([]);
		await expect(stat(path.join(project, 'private', '.env'))).rejects.toBeDefined();
	},
);

it('preserves conflicting library descendants after a successful remote fast-forward', async () => {
	await using sandbox = await createSandbox();
	const primary = path.join(sandbox.root, 'primary');
	await initRepository(primary);
	const remote = await publishToBareRemote(sandbox, primary);
	const project = path.join(sandbox.worktree, 'project');
	await git(sandbox.worktree, 'clone', '--branch', 'main', remote, project);
	const library = path.join(sandbox.library, 'project');
	await mkdir(path.join(library, 'private'), {recursive: true});
	await writeFile(path.join(library, 'private', '.env'), 'only surviving copy');
	await writeFile(path.join(library, 'a-safe'), 'not restored on conflict');
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(primary, 'private'), 'incoming tracked file');
	await git(primary, 'add', 'private');
	await git(primary, 'commit', '-m', 'track private parent');
	await git(primary, 'push');
	const incoming = await git(primary, 'rev-parse', 'HEAD');
	await expect(pullWorkflow(new FakeUi({confirm: [true]}), sandbox.options(project))).rejects.toThrow(
		/directory.*tracked/u,
	);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(incoming);
	expect(await readText(project, 'private')).toBe('incoming tracked file');
	expect(await readText(library, 'private', '.env')).toBe('only surviving copy');
	await expect(stat(path.join(project, 'a-safe'))).rejects.toMatchObject({code: 'ENOENT'});
});
