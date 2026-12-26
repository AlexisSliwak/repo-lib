import {readFile, readdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createConfig, saveConfig, withWorkspace} from '../src/core/config.js';
import {readText, createSandbox, FakeUi, git} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

const mutation = vi.hoisted(() => ({afterStage: undefined as (() => Promise<void>) | undefined}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
			await actual.writeFile(...args);
			if (String(args[0]).endsWith('.tmp')) await mutation.afterStage?.();
		},
	};
});
afterEach(() => {
	mutation.afterStage = undefined;
});

it('preserves edits to an inactive workspace made during registration staging', async () => {
	await using box = await createSandbox();
	const original = await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, box);
	const active = await createConfig({
		worktreeRoot: path.join(box.root, 'other-projects'),
		libraryRoot: path.join(box.root, 'other-library'),
	});
	await writeFile(box.configPath, JSON.stringify(withWorkspace(original, 'Other', active)));
	const newer = JSON.stringify(withWorkspace({...original, projects: ['new']}, 'Other', active));
	mutation.afterStage = () => writeFile(box.configPath, newer);
	await expect(saveConfig({...active, projects: ['project']}, box, active)).rejects.toThrow(/Configuration changed/u);
	expect(await readFile(box.configPath, 'utf8')).toBe(newer);
});

it.each(syncCommands.flatMap(command => ['projects', 'roots', 'invalid'].map(change => ({command, change}))))(
	'$command preserves configuration edited during remote selection ($change)',
	async ({command, change}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'project', {commit: false});
		await git(project, 'remote', 'add', 'first', 'https://example.invalid/first');
		await git(project, 'remote', 'add', 'second', 'https://example.invalid/second');
		const config = await registerProjects(sandbox, []);
		await writeFile(path.join(project, 'payload'), 'worktree');
		await writeFile(path.join(library, 'payload'), 'library');
		const edited =
			change === 'invalid'
				? 'unfinished manual edit'
				: JSON.stringify({
						...config,
						...(change === 'projects'
							? {projects: ['other']}
							: {libraryRoot: path.join(sandbox.root, 'other-library')}),
					});
		const ui = new FakeUi({confirm: [true]});
		ui.select = async () => {
			await writeFile(sandbox.configPath, edited);
			return '0';
		};
		const options = sandbox.options(project);
		await expect(runSync(command, ui, options, ['payload'])).rejects.toThrow(/configuration|JSON/iu);
		expect(await readFile(sandbox.configPath, 'utf8')).toBe(edited);
		expect(await readText(project, 'payload')).toBe('worktree');
		expect(await readText(library, 'payload')).toBe('library');
		expect(ui.messagesOf('success')).toEqual([]);
	},
);

it.each(['projects', 'roots', 'invalid', 'removed'])(
	'preserves configuration %s changes during staging',
	async change => {
		await using sandbox = await createSandbox();
		const options = {configPath: sandbox.configPath};
		const previous = await saveConfig(
			{libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree, projects: []},
			options,
		);
		const edited =
			change === 'invalid'
				? 'unfinished edit'
				: JSON.stringify({
						...previous,
						...(change === 'roots' ? {libraryRoot: path.join(sandbox.root, 'new-library')} : {projects: ['other']}),
					});
		mutation.afterStage = async () => {
			if (change === 'removed') await rm(sandbox.configPath);
			else await writeFile(sandbox.configPath, edited);
		};
		await expect(saveConfig({...previous, projects: ['project']}, options, previous)).rejects.toThrow(
			/Configuration changed/u,
		);
		if (change === 'removed') await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		else expect(await readFile(sandbox.configPath, 'utf8')).toBe(edited);
		expect((await readdir(path.dirname(sandbox.configPath))).some(name => name.endsWith('.tmp'))).toBe(false);
	},
);

it.each([false, true])('saves a registration when configuration is unchanged (reformatted: %s)', async reformatted => {
	await using sandbox = await createSandbox();
	const options = {configPath: sandbox.configPath};
	const previous = await saveConfig(
		{libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree, projects: []},
		options,
	);
	if (reformatted)
		await writeFile(
			sandbox.configPath,
			JSON.stringify({
				projects: previous.projects,
				worktreeRoot: previous.worktreeRoot,
				libraryRoot: previous.libraryRoot,
				schemaVersion: previous.schemaVersion,
			}),
		);
	const saved = await saveConfig({...previous, projects: ['project']}, options, previous);
	expect(JSON.parse(await readFile(sandbox.configPath, 'utf8'))).toEqual(saved);
	expect(saved.projects).toEqual(['project']);
});
