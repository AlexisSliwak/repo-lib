import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {getRemotes, getTrackedFileSet} from '../src/core/git.js';
import {discoverWorkflow, pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository, publishToBareRemote, readText} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it('preserves a nested project library when its Git metadata disappears during approval', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const {project, library} = await createProjectPair(sandbox);
	await writeFile(path.join(sandbox.worktree, 'saved.txt'), 'parent source');
	await git(sandbox.worktree, 'add', 'saved.txt');
	await writeFile(path.join(library, 'saved.txt'), 'child payload');
	await writeFile(path.join(project, 'saved.txt'), 'child edit');
	await registerProjects(sandbox, ['project']);
	const ui = new FakeUi();
	ui.reviewSync = async () => {
		await rename(path.join(project, '.git'), path.join(sandbox.root, 'saved-child-metadata'));
		return true;
	};
	await expect(pushWorkflow(ui, sandbox.options(project))).rejects.toThrow();
	expect(await readText(library, 'saved.txt')).toBe('child payload');
	expect(ui.messagesOf('success')).toEqual([]);
});

it('stops remote pull when the selected repository disappears before fetching', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const remote = await publishToBareRemote(sandbox, sandbox.worktree);
	const {project, library} = await createProjectPair(sandbox);
	await git(project, 'remote', 'add', 'origin', remote);
	await writeFile(path.join(library, 'payload'), 'keep stored');
	await registerProjects(sandbox, ['project']);
	const ui = new FakeUi();
	ui.busy = async (_message, operation) => {
		await rename(path.join(project, '.git'), path.join(sandbox.root, 'saved-child-metadata'));
		return operation();
	};
	await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow();
	await expect(readText(sandbox.worktree, '.git', 'FETCH_HEAD')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(library, 'payload')).toBe('keep stored');
	expect(ui.messagesOf('success')).toEqual([]);
});

it.each(['ordinary', 'linked worktree', 'separate Git directory'])(
	'uses the index of a stable %s and still discovers it from a subdirectory',
	async kind => {
		await using sandbox = await createSandbox();
		const source = path.join(sandbox.root, 'source');
		await initRepository(source);
		const remote = await publishToBareRemote(sandbox, source);
		const project = path.join(sandbox.worktree, 'project');
		if (kind === 'linked worktree') {
			await git(source, 'worktree', 'add', '-b', 'consumer', project);
		} else {
			const layout =
				kind === 'separate Git directory' ? ['--separate-git-dir', path.join(sandbox.root, 'separate.git')] : [];
			await git(sandbox.worktree, 'clone', ...layout, '--branch', 'main', remote, project);
			if (kind === 'ordinary') await git(project, 'config', 'core.worktree', '..');
		}
		const subdirectory = path.join(project, 'deeper');
		await mkdir(subdirectory);
		await writeFile(path.join(subdirectory, 'local.dat'), 'synthetic');
		await mkdir(sandbox.library);
		await registerProjects(sandbox, ['project']);
		expect(await getTrackedFileSet(subdirectory)).toEqual(new Set(['tracked.txt']));
		expect(await getRemotes(subdirectory)).toEqual([{name: 'origin', url: remote}]);
		const ui = new FakeUi({confirm: [true]});
		expect((await discoverWorkflow(ui, sandbox.options(subdirectory))).copied).toEqual(['deeper/local.dat']);
		expect(await readText(sandbox.library, 'project', 'deeper', 'local.dat')).toBe('synthetic');
	},
);
