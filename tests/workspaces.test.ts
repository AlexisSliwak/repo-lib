import {mkdir, readFile, readdir, readlink, rename, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import type {WorkspaceRequest} from '../src/core/requests.js';
import {
	assertWorkspaceIsolation,
	configExists,
	loadConfig,
	loadConfigFile,
	lockWorkspace,
	protectedWorkspaceRoots,
	saveConfig,
	validateWorkspaceRegistry,
	workspaceRegistry,
	workspaceSummary,
} from '../src/core/config.js';
import {
	addWorkflow,
	cloneRepositoryWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	listWorkflow,
	profileWorkflow,
	pullWorkflow,
	pushWorkflow,
	registerWorkflow,
	transferWorkflow,
	workspaceWorkflow,
} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository, linkDirectory, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

async function fixture(box: Sandbox) {
	const first = await createProjectPair(box, 'app');
	const original = await registerProjects(box, ['app']);
	const worktree = path.join(box.root, 'second worktree');
	const library = path.join(box.root, 'second library');
	const project = path.join(worktree, 'app');
	const mirror = path.join(library, 'app');
	const command = (request: WorkspaceRequest, ui = new FakeUi()) => workspaceWorkflow(ui, request, box);
	const select = (target: string) => command({action: 'switch', target});
	const add = (name = 'Work', mode = 'empty') =>
		command({action: 'add', name}, new FakeUi({text: [library, worktree], select: [mode], confirm: [true, true]}));
	const entries = async () => workspaceSummary(await loadConfigFile(box));
	return {first, original, project, worktree, library, mirror, command, select, add, entries};
}

it('lists the original configuration without rewriting it and requires approval before conversion', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const original = await readFile(box.configPath);
	const ui = new FakeUi();
	await f.command({action: 'list'}, ui);
	expect(ui.messagesOf('info')).toEqual([expect.stringContaining('Default (active)')]);
	expect(ui.messagesOf('info')[0]).toContain(JSON.stringify(box.library));
	await f.select('DEFAULT');
	await expect(f.command({action: 'rename', target: 'Default', name: 'Home'})).rejects.toThrow(/cancel/i);
	const add = new FakeUi({text: ['Work', f.library, f.worktree]});
	await expect(f.command({action: 'add'}, add)).rejects.toThrow(/cancel/i);
	expect(add.messagesOf('prompt:confirm')[0]).toContain('Older versions');
	expect(await readFile(box.configPath)).toEqual(original);
	expect(await readdir(box.root)).not.toContain(path.basename(f.library));
	expect(await readdir(box.root)).not.toContain(path.basename(f.worktree));
	await f.command({action: 'rename', target: 'Default'}, new FakeUi({text: ['Home'], confirm: [true]}));
	expect(await f.entries()).toMatchObject([{name: 'Home', active: true}]);
	expect(await loadConfig(box)).toEqual(f.original);
});

it.runIf(process.platform !== 'win32')(
	'refuses to split a legacy configuration and its writer lock through a file link',
	async () => {
		await using box = await createSandbox();
		const f = await fixture(box);
		const original = await readFile(box.configPath);
		const alias = {configPath: path.join(box.root, 'alias.json')};
		await symlink(box.configPath, alias.configPath);
		await using _lock = await lockWorkspace(box);
		await expect(loadConfigFile(alias)).rejects.toThrow(/symbolic link/);
		await expect(
			workspaceWorkflow(new FakeUi({confirm: [true]}), {action: 'rename', target: 'Default', name: 'Home'}, alias),
		).rejects.toThrow(/symbolic link/);
		await expect(saveConfig(f.original, alias)).rejects.toThrow(/symbolic link/);
		expect(await readlink(alias.configPath)).toBe(box.configPath);
		expect(await readFile(box.configPath)).toEqual(original);
	},
);

it.runIf(process.platform !== 'win32')(
	'preserves a dangling config link during initialization and direct creation',
	async () => {
		await using box = await createSandbox();
		await mkdir(path.dirname(box.configPath));
		const disconnected = path.join(box.root, 'offline', 'settings.json');
		await symlink(disconnected, box.configPath);
		expect(await configExists(box)).toBe(true);
		const ui = new FakeUi({text: [box.library, box.worktree], select: ['empty']});
		await expect(initWorkflow(ui, box)).rejects.toThrow(/symbolic link/);
		await expect(saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, box, null)).rejects.toThrow(
			/symbolic link/,
		);
		expect(await readlink(box.configPath)).toBe(disconnected);
		expect(await readdir(box.root)).not.toContain('library');
	},
);

it('keeps the same project name independent across discovery, profile upgrades, registration, add, push and pull', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const home = box.options(f.first.project);
	const work = box.options(f.project);
	await writeFile(path.join(f.first.library, '.env'), 'personal saved');
	await writeFile(path.join(f.first.project, '.env'), 'personal unsaved');
	await profileWorkflow(new FakeUi({confirm: [true]}), {action: 'create', name: 'Local'}, home);
	const personal = await loadConfig(box);
	expect(personal.schemaVersion).toBe(2);
	await initRepository(f.project);
	await writeFile(path.join(f.project, '.env'), 'work');
	await writeFile(path.join(f.project, '.gitignore'), '.env\n');
	await f.add('Work', 'existing');
	expect(await loadConfig(box)).toEqual({
		schemaVersion: 1,
		libraryRoot: f.library,
		worktreeRoot: f.worktree,
		projects: ['app'],
	});
	expect(await readdir(f.mirror)).toEqual([]);
	await expect(initWorkflow(new FakeUi(), box)).rejects.toThrow(/workspace add/);
	await expect(addWorkflow(new FakeUi(), ['.env'], home)).rejects.toThrow(/outside the configured worktree/);
	await addWorkflow(new FakeUi(), ['.env', 'tracked.txt'], work);
	expect(await readdir(f.mirror)).toEqual(['.env']);
	expect(await readText(f.mirror, '.env')).toBe('work');
	await writeFile(path.join(f.project, '.env'), 'changed at work');
	const push = new FakeUi({confirm: [true, true]});
	await pushWorkflow(push, false, work);
	expect(push.messagesOf('prompt:confirm')).toEqual([
		expect.stringContaining('untracked library payload'),
		expect.stringContaining('Overwrite'),
	]);
	expect(await readText(f.mirror, '.env')).toBe('changed at work');
	const another = path.join(f.worktree, 'another');
	await initRepository(another);
	await registerWorkflow(new FakeUi(), box.options(another));
	await profileWorkflow(new FakeUi({confirm: [true]}), {action: 'create', name: 'Local'}, work);
	const saved = await loadConfig(box);
	expect(saved.projects).toEqual(['another', 'app']);
	expect(saved.profiles?.[0]?.id).not.toBe(personal.profiles?.[0]?.id);
	await f.select('default');
	expect(await loadConfig(box)).toEqual(personal);
	expect(await readText(f.first.project, '.env')).toBe('personal unsaved');
	await pullWorkflow(new FakeUi({confirm: [true]}), home);
	expect(await readText(f.first.project, '.env')).toBe('personal saved');
	expect(await readText(f.project, '.env')).toBe('changed at work');
	await f.select('WORK');
	expect(await loadConfig(box)).toEqual(saved);
	expect(await listWorkflow(new FakeUi(), work)).toEqual(['.env']);
});

it('renames and archives without moving files, reusing names or activating an archive', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await writeFile(path.join(f.first.library, 'keep'), 'old');
	await f.add('  Cafe\u0301  ');
	await f.command({action: 'rename', target: 'Default', name: 'Home'});
	await f.command({action: 'archive', target: 'home'});
	await expect(f.command({action: 'archive', target: 'Café'})).rejects.toThrow(/switch/i);
	await expect(f.command({action: 'unarchive', target: 'Café'})).rejects.toThrow(/already/i);
	await expect(f.select('Home')).rejects.toThrow(/unarchive/i);
	await expect(f.add('home')).rejects.toThrow(/unique/i);
	await expect(f.command({action: 'rename', target: 'Café', name: 'Home'})).rejects.toThrow(/unique/i);
	await expect(f.command({action: 'archive', target: 'home'})).rejects.toThrow(/already/);
	await expect(f.select('Other')).rejects.toThrow(/not found/);
	const ui = new FakeUi();
	await f.command({action: 'list'}, ui);
	expect(ui.messagesOf('info')).toEqual([
		expect.stringContaining('Home (archived)'),
		expect.stringContaining('Café (active)'),
	]);
	await f.command({action: 'unarchive', target: 'home'});
	await f.select('HOME');
	expect(await readText(f.first.library, 'keep')).toBe('old');
	expect(await loadConfig(box)).toEqual(f.original);
});

it.each(['', ' ', '.', '..', 'bad:name', 'with/slash', 'new\nline', 'a\u202eb', 'a\\b', '\ud800', 'x'.repeat(49)])(
	'rejects an invalid workspace name %j before touching folders',
	async name => {
		await using box = await createSandbox();
		const f = await fixture(box);
		await expect(f.add(name)).rejects.toThrow(/workspace name/i);
		expect(await loadConfigFile(box)).toEqual(f.original);
	},
);

it('allows a similarly named sibling without hiding an overlap with a descendant', async () => {
	await using box = await createSandbox();
	const entry = (name: string) => ({
		name,
		archived: name !== 'work',
		config: {
			schemaVersion: 1,
			worktreeRoot: path.join(box.root, name),
			libraryRoot: path.join(box.root, 'lib-' + name),
			projects: [],
		},
	});
	const file = {format: 'repo-lib-workspaces-1', active: 'work', workspaces: [entry('work-old'), entry('work')]};
	validateWorkspaceRegistry(file);
	const child = entry('other');
	child.config.worktreeRoot = path.join(box.root, 'work', 'sub');
	file.workspaces.push(child);
	expect(() => validateWorkspaceRegistry(file)).toThrow(/overlap/u);
});

it('rejects shared, nested and aliased roots even for archived workspaces, before creating new paths', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	const saved = await readFile(box.configPath);
	const alias = path.join(box.root, 'alias');
	await linkDirectory(box.library, alias);
	const untouched = path.join(box.root, 'untouched');
	for (const root of [box.library, box.worktree, f.library, f.worktree, path.join(alias, 'sub'), f.first.project]) {
		for (const text of [
			[root, untouched],
			[untouched, root],
		]) {
			await expect(
				f.command({action: 'add', name: 'Third'}, new FakeUi({text, confirm: [true]})),
			).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
		}
	}
	await expect(
		f.command({action: 'add', name: 'Third'}, new FakeUi({text: [untouched, path.dirname(box.configPath)]})),
	).rejects.toThrow(/outside the library/);
	expect(await readdir(box.root)).not.toContain('untouched');
	expect(await readFile(box.configPath)).toEqual(saved);
});

it('protects both the registered and current locations of a relocated archive', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await writeFile(path.join(f.first.library, 'private'), 'archived');
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	const original = await readFile(box.configPath);
	const moved = path.join(box.root, 'relocated');
	await rename(box.library, moved);
	await linkDirectory(moved, box.library);
	const file = await loadConfigFile(box);
	expect(await assertWorkspaceIsolation(file, box)).toEqual([moved]);
	expect(await protectedWorkspaceRoots(file, true)).toEqual([box.library, f.library, moved]);
	const untouched = path.join(box.root, 'untouched');
	for (const text of [
		[untouched, moved],
		[path.join(moved, 'new'), untouched],
	]) {
		const ui = new FakeUi({text, confirm: [true]});
		await expect(f.command({action: 'add', name: 'Third'}, ui)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
		expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	}
	const clone = new FakeUi({text: [path.join(moved, 'app'), 'new']});
	await expect(cloneRepositoryWorkflow(clone, await loadConfig(box), box)).rejects.toThrow(
		/outside the private library/,
	);
	await expect(transferWorkflow(new FakeUi({text: [moved], confirm: [true]}), 'export', box)).rejects.toThrow(
		/outside every/,
	);
	expect(await readdir(box.root)).not.toContain('untouched');
	expect(await readdir(moved)).toEqual(['app']);
	expect(await readText(moved, 'app', 'private')).toBe('archived');
	expect(await readFile(box.configPath)).toEqual(original);
});

it('rechecks a saved library redirected while a new workspace is being reviewed', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await mkdir(f.worktree);
	const ui = new FakeUi({text: [f.library, f.worktree]});
	ui.confirm = async () => {
		await rename(box.library, box.library + '-old');
		await linkDirectory(f.worktree, box.library);
		return true;
	};
	await expect(f.command({action: 'add', name: 'Work'}, ui)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	expect(await loadConfigFile(box)).toEqual(f.original);
	await expect(readdir(f.library)).rejects.toMatchObject({code: 'ENOENT'});
});

it('checks live archive destinations before switching and before using an already active pair', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	const third = path.join(box.root, 'third');
	await f.command(
		{action: 'add', name: 'Third'},
		new FakeUi({text: [third + '-library', third], select: ['empty'], confirm: [true]}),
	);
	const before = await readFile(box.configPath);
	await rename(box.library, box.library + '-offline');
	await linkDirectory(f.worktree, box.library);
	await expect(f.select('Work')).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	expect(await readFile(box.configPath)).toEqual(before);
	expect((await loadConfig(box)).worktreeRoot).toBe(third);
	await rename(box.library, box.library + '-previous');
	await linkDirectory(third, box.library);
	await expect(loadConfig(box)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	await f.select('Work');
	expect((await loadConfig(box)).worktreeRoot).toBe(f.worktree);
});

it('preserves the configuration when a moved archive now contains its parent', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	const before = await readFile(box.configPath);
	await rename(box.library, box.library + '-old');
	await linkDirectory(path.dirname(box.configPath), box.library);
	await expect(f.command({action: 'rename', target: 'Work', name: 'Renamed'})).rejects.toMatchObject({
		code: 'CONFIG_PATH_INVALID',
	});
	expect(await readFile(box.configPath)).toEqual(before);
	expect(await readdir(path.dirname(box.configPath))).toEqual(['config.json']);
});

it('reserves the missing tail of a saved library under a redirected parent', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const parent = path.join(box.root, 'drive');
	await f.command(
		{action: 'add', name: 'Work'},
		new FakeUi({text: [path.join(parent, 'saved'), f.worktree], select: ['empty'], confirm: [true]}),
	);
	await f.select('Default');
	await rename(parent, parent + '-offline');
	const current = path.join(box.root, 'current');
	await mkdir(current);
	await linkDirectory(current, parent);
	const ui = new FakeUi({text: [f.library, current], confirm: [true]});
	await expect(f.command({action: 'add', name: 'Third'}, ui)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	expect(await readdir(current)).toEqual([]);
	await expect(readdir(f.library)).rejects.toMatchObject({code: 'ENOENT'});
});

it('allows offline archives but refuses to reconnect a broken library link by creating a new workspace', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	await rename(box.library, box.library + '-offline');
	await rename(box.worktree, box.worktree + '-offline');
	const candidate = path.join(box.root, 'future');
	const library = path.join(box.root, 'new-library');
	await mkdir(candidate);
	await linkDirectory(candidate, box.library);
	await rename(candidate, candidate + '-offline');
	const original = await readFile(box.configPath);
	const ui = new FakeUi({text: [library, candidate], confirm: [true]});
	await expect(f.command({action: 'add', name: 'Third'}, ui)).rejects.toThrow(/link/);
	expect(await readFile(box.configPath)).toEqual(original);
	await expect(readdir(candidate)).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readdir(library)).rejects.toMatchObject({code: 'ENOENT'});
});

it('keeps available workspaces usable and rejects a missing, redirected or Git-owned switch target', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await rename(box.library, box.library + '-old');
	const saved = await readFile(box.configPath);
	await expect(f.select('Default')).rejects.toThrow(/unavailable/);
	expect(await loadConfig(box)).toMatchObject({worktreeRoot: f.worktree});
	await linkDirectory(f.worktree, box.library);
	await expect(f.select('Default')).rejects.toThrow(/non-canonical/);
	await rename(box.library, box.library + '-alias');
	await rename(box.library + '-old', box.library);
	await mkdir(path.join(box.library, '.git'));
	await expect(f.select('Default')).rejects.toThrow(/Git/);
	expect(await readFile(box.configPath)).toEqual(saved);
});

it('preserves every workspace when saving the active project list directly', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	const current = await loadConfig(box);
	await saveConfig({...current, projects: ['new']}, box);
	expect(await f.entries()).toMatchObject([
		{name: 'Default', active: false, projectCount: 1},
		{name: 'Work', active: true, projectCount: 1},
	]);
	await f.select('Default');
	expect(await loadConfig(box)).toEqual(f.original);
	await expect(saveConfig(current, box)).rejects.toThrow(/active workspace changed/);
	expect(await loadConfig(box)).toEqual(f.original);
});

it('lists and switches away from an unavailable active drive without touching its files', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await rename(f.library, f.library + '-offline');
	await rename(f.worktree, f.worktree + '-offline');
	const ui = new FakeUi();
	await f.command({action: 'list'}, ui);
	expect(ui.messagesOf('info')[1]).toContain('Work (active)');
	await f.select('Default');
	expect(await loadConfig(box)).toEqual(f.original);
	await expect(f.select('Work')).rejects.toThrow(/unavailable/);
	await expect(readdir(f.library)).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readdir(f.worktree)).rejects.toMatchObject({code: 'ENOENT'});
	await rename(f.library + '-offline', f.library);
	await rename(f.worktree + '-offline', f.worktree);
	await f.select('Work');
	expect(await loadConfig(box)).toMatchObject({worktreeRoot: f.worktree, libraryRoot: f.library});
});

it('never uses the shared configuration lock as a worktree or library', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const lock = box.configPath + '.sync-lock';
	for (const text of [
		[lock, f.worktree],
		[f.library, path.join(lock, 'child')],
	]) {
		await expect(f.command({action: 'add', name: 'Work'}, new FakeUi({text, confirm: [true]}))).rejects.toMatchObject({
			code: 'CONFIG_PATH_INVALID',
		});
	}
	await expect(readdir(lock)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await loadConfigFile(box)).toEqual(f.original);
});

it.each(['approval', 'discovery'])(
	'rechecks library containment after %s before publishing a workspace',
	async when => {
		await using box = await createSandbox();
		const f = await fixture(box);
		await initRepository(f.project);
		const parent = path.join(box.root, 'destination');
		const library = path.join(parent, 'library');
		await mkdir(parent);
		const ui = new FakeUi({text: [library, f.worktree], select: ['existing']});
		let count = 0;
		ui.confirm = async () => {
			if (++count === (when === 'approval' ? 1 : 2)) await mkdir(path.join(parent, '.git'));
			return true;
		};
		await expect(f.command({action: 'add', name: 'Work'}, ui)).rejects.toThrow(/Git checkout/);
		expect(await readdir(parent)).toEqual(['.git']);
		expect(await loadConfigFile(box)).toEqual(f.original);
	},
);

it('refuses local clone sources in an archived private library, including through aliases', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await f.command({action: 'archive', target: 'Default'});
	const alias = path.join(box.root, 'alias');
	await linkDirectory(box.library, alias);
	const ui = new FakeUi({text: [path.join(alias, 'app'), 'new']});
	await expect(cloneRepositoryWorkflow(ui, await loadConfig(box), box)).rejects.toThrow(/outside the private library/);
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(await readdir(f.worktree)).toEqual([]);
});

it('checks the list seen by the desktop, the shared writer lock and concurrent changes across setup prompts', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const shown = await f.entries();
	await f.add();
	await expect(workspaceWorkflow(new FakeUi(), {action: 'switch', target: 'Default'}, box, shown)).rejects.toThrow(
		/list changed/,
	);
	{
		await using _lock = await lockWorkspace(box);
		await expect(f.select('Default')).rejects.toThrow(/still be writing/);
	}
	const third = path.join(box.root, 'third');
	const ui = new FakeUi({text: [third, third + '-tree']});
	ui.confirm = async () => {
		await f.select('Default');
		return true;
	};
	await expect(f.command({action: 'add', name: 'Third'}, ui)).rejects.toThrow(/configuration changed/);
	expect(await loadConfig(box)).toEqual(f.original);
	expect(await readdir(box.root)).not.toContain('third');
	expect(await f.entries()).toHaveLength(2);
});

it('rejects a changed selection before publishing a remote marker or registering a project', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await initRepository(f.project);
	for (const name of ['a', 'b']) await git(f.project, 'remote', 'add', name, 'https://example.invalid/' + name);
	const ui = new FakeUi();
	ui.select = async () => {
		await f.select('Default');
		return '0';
	};
	await expect(registerWorkflow(ui, box.options(f.project))).rejects.toThrow(/configuration changed/i);
	expect(await readdir(f.mirror)).toEqual([]);
	expect(await loadConfig(box)).toEqual(f.original);
});

it('revokes comparison access and stale sync approvals when another process switches workspace', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	await initRepository(f.project);
	const options = box.options(f.project);
	await registerWorkflow(new FakeUi(), options);
	await writeFile(path.join(f.project, 'local'), 'changed');
	await writeFile(path.join(f.mirror, 'local'), 'saved');
	await writeFile(path.join(f.mirror, 'tracked.txt'), 'keep me');
	const comparison = await inspectProjectWorkflow(new FakeUi(), options);
	const review = Object.assign(new FakeUi(), {
		reviewSync: async () => {
			await f.select('Default');
			return true;
		},
	});
	await expect(pushWorkflow(review, false, options)).rejects.toThrow(/workspace changed/i);
	await expect(comparison.read('local', new AbortController().signal)).rejects.toThrow();
	expect(await readText(f.mirror, 'local')).toBe('saved');
	expect(await readText(f.mirror, 'tracked.txt')).toBe('keep me');
	expect(await readdir(f.first.library)).toEqual([]);
});

it('transfers only the active pair, protects other folders and preserves the complete previous configuration', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await writeFile(path.join(f.first.library, 'only-personal'), 'private');
	await f.add();
	await initRepository(f.project);
	await registerWorkflow(new FakeUi(), box.options(f.project));
	await writeFile(path.join(f.mirror, 'only-work'), 'work');
	const before = await loadConfigFile(box);
	const send = (parent: string) => transferWorkflow(new FakeUi({text: [parent], confirm: [true]}), 'export', box);
	for (const parent of [box.worktree, box.library]) await expect(send(parent)).rejects.toThrow(/outside every/);
	const folder = await send(box.root);
	expect(await readdir(path.join(folder, 'library', 'app'))).toEqual(['only-work']);
	expect(await readText(folder, 'repo-lib-backup.json')).not.toContain('Default');
	const receive = (worktree: string) =>
		transferWorkflow(new FakeUi({text: [folder, worktree, box.root], confirm: [true]}), 'import', box);
	await expect(receive(box.worktree)).rejects.toThrow(/separate/);
	const imported = await receive(f.worktree);
	expect(await loadConfigFile({configPath: path.join(imported, 'previous-config.json')})).toEqual(before);
	expect((await loadConfig(box)).libraryRoot).toBe(path.join(imported, 'library'));
	await f.select('Default');
	expect(await loadConfig(box)).toEqual(f.original);
	expect(await readText(f.first.library, 'only-personal')).toBe('private');
});

it('adds a verified backup as a separate workspace and never restores into a checkout during setup', async () => {
	await using box = await createSandbox();
	await using other = await createSandbox();
	const f = await fixture(box);
	const {library} = await createProjectPair(other, 'app');
	await registerProjects(other, ['app']);
	await writeFile(path.join(library, 'saved'), 'from backup');
	const backup = await transferWorkflow(new FakeUi({text: [other.root], confirm: [true]}), 'export', other);
	await initRepository(f.project);
	await writeFile(path.join(f.project, 'saved'), 'local edit');
	const add = (worktree: string, confirm: boolean) =>
		f.command(
			{action: 'add', name: 'Imported'},
			new FakeUi({text: [backup, worktree, box.root], select: ['backup'], confirm: [confirm]}),
		);
	await expect(add(box.worktree, true)).rejects.toThrow(/separate/);
	await expect(add(f.worktree, false)).rejects.toThrow(/cancel/i);
	expect(await loadConfigFile(box)).toEqual(f.original);
	await add(f.worktree, true);
	const imported = await loadConfig(box);
	expect(imported.worktreeRoot).toBe(f.worktree);
	expect(await readText(imported.libraryRoot, 'app', 'saved')).toBe('from backup');
	expect(await readText(f.project, 'saved')).toBe('local edit');
	expect(await f.entries()).toMatchObject([
		{name: 'Default', active: false},
		{name: 'Imported', active: true},
	]);
	await f.select('Default');
	expect(await loadConfig(box)).toEqual(f.original);
});

it('rejects malformed registries, including invalid inactive entries, instead of falling back or overwriting', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.add();
	const registry = workspaceRegistry(await loadConfigFile(box));
	const initial = registry.workspaces[0]!;
	for (const changes of [
		{active: 'Absent'},
		{format: 'other'},
		{unexpected: true},
		{workspaces: []},
		{workspaces: [null]},
		{workspaces: [{...initial, name: 'bad/name'}]},
		{workspaces: [{...initial, name: 'Work', archived: true}]},
		{workspaces: [...registry.workspaces, {...initial, name: 'DEFAULT'}]},
		{workspaces: [...registry.workspaces, {...initial, name: 'Extra'}]},
		{workspaces: [{...initial, config: {...initial.config, projects: ['../outside']}}, registry.workspaces[1]]},
	]) {
		const raw = JSON.stringify({...registry, ...changes});
		await writeFile(box.configPath, raw);
		await expect(loadConfig(box)).rejects.toThrow();
		await expect(f.select('Default')).rejects.toThrow();
		await expect(saveConfig(f.original, box, f.original)).rejects.toThrow();
		await expect(saveConfig(f.original, box)).rejects.toThrow();
		expect(await readFile(box.configPath, 'utf8')).toBe(raw);
	}
});
