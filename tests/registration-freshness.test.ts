import {mkdir, readdir, rename, readFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {loadConfigFile, lockWorkspace} from '../src/core/config.js';
import {initWorkflow, registerWorkflow, workspaceWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it('honors a concurrent first import lock before publishing the initial library', async () => {
	await using box = await createSandbox();
	await mkdir(path.dirname(box.configPath));
	await using _writer = await lockWorkspace(box);
	const ui = new FakeUi({confirm: [true], text: [box.library, box.worktree], select: ['empty']});
	await expect(initWorkflow(ui, box)).rejects.toThrow(/another Repo Lib operation/i);
	await expect(readFile(box.configPath)).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readdir(box.library)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readdir(path.dirname(box.configPath))).toEqual(['config.json.sync-lock']);
});

async function choices(project: string) {
	for (const name of ['a', 'b']) await git(project, 'remote', 'add', name, 'https://example.invalid/' + name);
}

it.each(['checkout', 'remote'])('does not register a changed %s after picking a source', async change => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	const before = await registerProjects(box, []);
	await choices(project);
	const ui = new FakeUi();
	ui.select = async () => {
		if (change === 'checkout') {
			await rename(project, project + '-old');
			await initRepository(project);
			await choices(project);
		} else await git(project, 'remote', 'set-url', 'a', 'https://example.invalid/other');
		return '0';
	};
	await expect(registerWorkflow(ui, box.options(project))).rejects.toThrow(/checkout changed|remotes changed/iu);
	expect(await readdir(library)).toEqual([]);
	expect(await loadConfigFile(box)).toEqual(before);
});

it.each([false, true])(
	'rejects a stale earlier registration while picking the next source (existing library %s)',
	async existing => {
		await using box = await createSandbox();
		await createProjectPair(box);
		const original = await registerProjects(box, ['project']);
		const worktree = path.join(box.root, 'second');
		const library = worktree + '-lib';
		const app = path.join(worktree, 'app');
		await initRepository(app);
		await choices(app);
		const another = path.join(worktree, 'second');
		await initRepository(another);
		await choices(another);
		if (existing) await mkdir(library);
		const ui = new FakeUi({confirm: [true], text: [library, worktree]});
		let selection = 0;
		ui.select = async () => {
			selection++;
			if (selection === 1) return 'existing';
			if (selection === 3) await git(app, 'remote', 'remove', 'a');
			return '0';
		};
		await expect(workspaceWorkflow(ui, {action: 'add', name: 'Work'}, box)).rejects.toThrow(/remotes changed/iu);
		expect(selection).toBe(3);
		expect(await loadConfigFile(box)).toEqual(original);
		if (existing) expect(await readdir(library)).toEqual([]);
		else await expect(readdir(library)).rejects.toMatchObject({code: 'ENOENT'});
		expect((await readdir(box.root)).filter(name => name.startsWith('.repo-lib-init-'))).toEqual([]);
	},
);

it('rechecks the local-only choice before first setup publishes an empty marker directory', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'app');
	await initRepository(project);
	const ui = new FakeUi({select: ['existing'], text: [box.library, box.worktree]});
	ui.confirm = async message => {
		if (message.startsWith('Create your local library')) return true;
		await choices(project);
		return true;
	};
	await expect(initWorkflow(ui, box)).rejects.toThrow(/remotes changed/iu);
	await expect(readFile(box.configPath)).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readdir(box.library)).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['cancel', 'replace'] as const)(
	'reviews both setup folders before creating either of them (%s)',
	async mode => {
		await using box = await createSandbox();
		const worktree = path.join(box.root, 'new-worktree');
		const ui = new FakeUi({select: ['empty'], text: [box.library, worktree]});
		ui.confirm = async message => {
			expect(message).toContain(worktree);
			expect(message).toContain(box.library);
			await expect(readdir(worktree)).rejects.toMatchObject({code: 'ENOENT'});
			await expect(readdir(box.library)).rejects.toMatchObject({code: 'ENOENT'});
			if (mode === 'cancel') return false;
			await mkdir(worktree);
			return true;
		};
		await expect(initWorkflow(ui, {configPath: box.configPath})).rejects.toThrow(
			mode === 'cancel' ? /cancelled/iu : /worktree appeared/iu,
		);
		await expect(readFile(box.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readdir(box.library)).rejects.toMatchObject({code: 'ENOENT'});
	},
);
