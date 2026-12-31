import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {pullWorkflow} from '../src/core/workflows.js';
import {readText, publishToBareRemote, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(syncCommands.flatMap(command => ['payload', 'gitlink', 'unrelated'].map(staged => ({command, staged}))))(
	'$command rechecks index eligibility after approval when $staged is staged',
	async ({command, staged}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		if (command !== 'pull') await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await registerProjects(sandbox, ['project']);
		const payload = staged === 'gitlink' ? 'nested/payload' : 'payload';
		for (const name of ['a-first', payload]) {
			await mkdir(path.dirname(path.join(project, name)), {recursive: true});
			await mkdir(path.dirname(path.join(library, name)), {recursive: true});
			await writeFile(path.join(project, name), 'worktree');
			await writeFile(path.join(library, name), 'library');
		}
		await writeFile(path.join(project, 'unrelated'), 'unrelated source');
		const ui = new FakeUi();
		ui.reviewSync = async () => {
			if (staged === 'gitlink') {
				await git(
					project,
					'update-index',
					'--add',
					'--cacheinfo',
					'160000',
					await git(project, 'rev-parse', 'HEAD'),
					'nested',
				);
			} else {
				await git(project, 'add', staged);
			}
			return true;
		};
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['a-first', payload]);
		if (staged !== 'unrelated') {
			await expect(operation).rejects.toThrow(staged === 'gitlink' ? /nested project/u : /became tracked/u);
			for (const name of ['a-first', payload]) {
				expect(await readText(project, name)).toBe('worktree');
				expect(await readText(library, name)).toBe('library');
			}
			expect(ui.messagesOf('success')).toEqual([]);
		} else {
			expect((await operation).copied).toEqual(['a-first', 'payload']);
			for (const name of ['a-first', 'payload']) {
				expect(await readText(command === 'pull' ? project : library, name)).toBe(
					command === 'pull' ? 'library' : 'worktree',
				);
			}
		}
	},
);

it('remote pull preserves its completed fast-forward when payload becomes tracked during approval', async () => {
	await using sandbox = await createSandbox();
	const primary = path.join(sandbox.root, 'primary');
	const project = path.join(sandbox.worktree, 'project');
	const library = path.join(sandbox.library, 'project');
	await initRepository(primary);
	const remote = await publishToBareRemote(sandbox, primary);
	await git(sandbox.worktree, 'clone', '--branch', 'main', remote, project);
	await mkdir(library, {recursive: true});
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(primary, 'tracked.txt'), 'updated source');
	await git(primary, 'commit', '-am', 'update');
	await git(primary, 'push');
	await writeFile(path.join(project, 'payload'), 'preserve worktree');
	await writeFile(path.join(library, 'payload'), 'preserve library');
	const ui = new FakeUi({confirm: [true]});
	ui.reviewSync = async () => {
		await git(project, 'add', 'payload');
		return true;
	};
	await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow(/became tracked/u);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(await git(primary, 'rev-parse', 'HEAD'));
	expect(await readText(project, 'tracked.txt')).toBe('updated source');
	expect(await readText(project, 'payload')).toBe('preserve worktree');
	expect(await readText(library, 'payload')).toBe('preserve library');
	expect(ui.messagesOf('success')).toEqual([]);
});
