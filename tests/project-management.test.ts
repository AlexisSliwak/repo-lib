import {mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {parseCliArguments} from '../src/core/cli-args.js';
import {loadConfig, saveConfig, validateConfig} from '../src/core/config.js';
import * as configStore from '../src/core/config.js';
import {registry, snapshot} from '../src/core/backups.js';
import {CancelledError, RecoveryRequiredError} from '../src/core/errors.js';
import {profileRoot} from '../src/core/profiles.js';
import {
	listWorkflow,
	registerWorkflow,
	projectWorkflow,
	profileWorkflow,
	restoreWorkflow,
	transferWorkflow,
} from '../src/core/workflows.js';
import {
	createSandbox,
	FakeUi,
	git,
	initRepository,
	linkDirectory,
	publishToBareRemote,
	readText,
	type Sandbox,
} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const yes = () => new FakeUi({confirm: Array<boolean>(8).fill(true)});
const archive = {action: 'archive', target: 'project'} as const;
const unarchive = {action: 'unarchive', target: 'project'} as const;
const reclone = {action: 'reclone', target: 'project'} as const;
const move = {action: 'move', target: 'project', destination: 'new'} as const;
async function setup(box: Sandbox) {
	const {project, library} = await createProjectPair(box);
	const config = await registerProjects(box, ['project']);
	const saved = path.join(library, '.env');
	const marker = path.join(library, 'remote-repo.txt');
	await writeFile(saved, 'saved');
	return {
		project,
		library,
		saved,
		marker,
		config,
		options: box.options(project),
		moved: path.join(box.worktree, 'new'),
	};
}

it('parses only explicit project operations with the required project names', () => {
	expect(parseCliArguments(['project'])).toEqual({name: 'project', request: {action: 'list'}});
	for (const request of [archive, unarchive, reclone, move]) {
		const args = [
			'project',
			request.action,
			request.target,
			...('destination' in request ? [request.destination] : []),
		];
		expect(parseCliArguments(args)).toEqual({name: 'project', request});
		expect(() => parseCliArguments(args.slice(0, -1))).toThrow();
		expect(() => parseCliArguments([...args, 'more'])).toThrow();
	}
	expect(() => parseCliArguments(['project', 'remove', 'project'])).toThrow();
});

it('archives without deleting, blocks sync and implicit registration and reverses the version change', async () => {
	await using box = await createSandbox();
	const {config, options, saved, project} = await setup(box);
	await expect(projectWorkflow(new FakeUi(), archive, box)).rejects.toBeInstanceOf(CancelledError);
	expect(await loadConfig(box)).toEqual(config);
	const ui = yes();
	await projectWorkflow(ui, archive, box);
	expect(ui.messagesOf('prompt:confirm')[0]).toMatch(/backups.*version 3/s);
	expect(await loadConfig(box)).toMatchObject({schemaVersion: 3, projects: [], archivedProjects: ['project']});
	expect(await readText(saved)).toBe('saved');
	expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
	await expect(registerWorkflow(ui, options)).rejects.toThrow(/archived/);
	await expect(listWorkflow(ui, options)).rejects.toThrow(/archived/);
	await projectWorkflow(ui, {action: 'list'}, box);
	expect(ui.messagesOf('info')).toContain('project · archived');
	await expect(projectWorkflow(ui, archive, box)).rejects.toThrow(/exact project/);
	await expect(projectWorkflow(ui, unarchive, box, config)).rejects.toThrow();
	await projectWorkflow(ui, unarchive, box);
	expect(await loadConfig(box)).toEqual(config);
	expect(await listWorkflow(ui, options)).toEqual(['.env']);
});

it('validates archived projects, distinct identities and approval-time workspace state', async () => {
	await using box = await createSandbox();
	const {config} = await setup(box);
	for (const invalid of [
		{archivedProjects: ['previous']},
		{schemaVersion: 3},
		{schemaVersion: 3, archivedProjects: []},
		{schemaVersion: 3, archivedProjects: ['project']},
		{schemaVersion: 3, archivedProjects: ['x', 'x']},
		{schemaVersion: 3, archivedProjects: ['../x']},
		{schemaVersion: 3, archivedProjects: ['x/.git']},
	])
		expect(() => validateConfig({...config, ...invalid})).toThrow();
	const ui = yes();
	ui.confirm = async () => {
		await saveConfig({...config, projects: ['project', 'other']}, box);
		return true;
	};
	await expect(projectWorkflow(ui, archive, box)).rejects.toThrow();
	expect((await loadConfig(box)).projects).toEqual(['other', 'project']);
});

it('keeps a missing archived child and its profiles outside parent scans and verified backups', async () => {
	await using box = await createSandbox();
	const {project} = await setup(box);
	const child = await createProjectPair(box, 'project/child');
	await registerProjects(box, ['project', 'project/child']);
	await writeFile(path.join(child.library, 'private'), 'child');
	const ui = yes();
	await profileWorkflow(ui, {action: 'create', name: 'Preview'}, box.options(child.project));
	await rm(child.project, {recursive: true});
	await expect(snapshot(await loadConfig(box))).rejects.toThrow(/matching Git project/);
	await projectWorkflow(ui, {action: 'archive', target: 'project/child'}, box);
	const config = await loadConfig(box);
	expect(config.profiles).toHaveLength(1);
	expect(registry(config)).toEqual({schemaVersion: 1, projects: ['project']});
	expect(await listWorkflow(ui, box.options(project))).toEqual(['.env']);
	expect((await snapshot(config)).entries.map(e => e.file)).toEqual(['.env']);
	const parent = path.join(box.root, 'backups');
	await mkdir(parent);
	const exporting = new FakeUi({text: [parent], confirm: [true]});
	await transferWorkflow(exporting, 'export', box);
	expect(exporting.messagesOf('prompt:confirm')[0]).toContain('1 archived project');
	const folder = path.join(parent, (await readdir(parent))[0]!);
	expect(await readText(folder, 'library', 'project', '.env')).toBe('saved');
	expect(await readdir(path.join(folder, 'library', 'project'))).toEqual(['.env']);
	expect(await readText(folder, 'repo-lib-backup.json')).not.toContain('child');
	await projectWorkflow(yes(), {action: 'unarchive', target: 'project/child'}, box);
	expect(await loadConfig(box)).toMatchObject({schemaVersion: 2, profiles: config.profiles});
});

it('re-clones tracked source from a saved local address without overlaying or re-registering', async () => {
	await using box = await createSandbox();
	const {project, marker, config, saved, options} = await setup(box);
	const remote = await publishToBareRemote(box, project);
	await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
	await writeFile(marker, remote + '\n');
	const before = await readFile(box.configPath);
	await expect(projectWorkflow(yes(), reclone, box)).rejects.toThrow(/already exists/);
	await rm(project, {recursive: true});
	await expect(projectWorkflow(new FakeUi(), reclone, box)).rejects.toBeInstanceOf(CancelledError);
	await expect(readdir(project)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await projectWorkflow(yes(), reclone, box, config)).toBe('project');
	expect(await git(project, 'remote', 'get-url', 'origin')).toBe(remote);
	expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
	await expect(readText(project, '.env')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(saved)).toBe('saved');
	expect(await readFile(box.configPath)).toEqual(before);
	await restoreWorkflow(yes(), options);
	expect(await readText(project, '.env')).toBe('saved');
});

it('refuses local-only, changed and redirected clone destinations after approval', async () => {
	await using box = await createSandbox();
	const {project, marker} = await setup(box);
	const remote = await publishToBareRemote(box, project);
	await rm(project, {recursive: true});
	await expect(projectWorkflow(yes(), reclone, box)).rejects.toThrow(/no saved restore address/);
	await writeFile(marker, remote + '\n');
	const changed = yes();
	changed.confirm = async () => {
		await writeFile(marker, remote + '-other\n');
		return true;
	};
	await expect(projectWorkflow(changed, reclone, box)).rejects.toThrow();
	await expect(readdir(project)).rejects.toMatchObject({code: 'ENOENT'});
	const linked = yes();
	linked.confirm = async () => {
		await linkDirectory(box.library, project);
		return true;
	};
	await expect(projectWorkflow(linked, reclone, box)).rejects.toThrow();
	expect(await readdir(box.library)).toEqual(['project']);
});

it('reconnects all layers by verified copy, preserves the original and leaves checkout edits alone', async () => {
	await using box = await createSandbox();
	const {project, moved, marker, options, saved} = await setup(box);
	const remote = await publishToBareRemote(box, project);
	await writeFile(marker, remote + '\n');
	const ui = yes();
	await writeFile(path.join(project, '.env'), 'saved');
	await profileWorkflow(ui, {action: 'create', name: 'Dev'}, options);
	await profileWorkflow(ui, {action: 'switch', target: 'Dev'}, options);
	await profileWorkflow(ui, {action: 'customize', target: '.env'}, options);
	const original = await loadConfig(box);
	const profile = original.profiles![0]!;
	await writeFile(path.join(profileRoot(original, profile), '.env'), 'dev');
	await writeFile(path.join(project, '.env'), 'unsaved');
	await rename(project, moved);
	await expect(projectWorkflow(new FakeUi(), move, box)).rejects.toBeInstanceOf(CancelledError);
	expect(await projectWorkflow(ui, move, box)).toBe('new');
	const result = await loadConfig(box);
	expect(result).toMatchObject({schemaVersion: 3, projects: ['new'], archivedProjects: ['project']});
	expect(result.profiles).toHaveLength(2);
	const next = result.profiles!.find(item => item.project === 'new')!;
	expect(next.id).not.toBe(profile.id);
	expect(next.active).toBe(true);
	expect(await readText(profileRoot(result, next), '.env')).toBe('dev');
	expect(await readText(profileRoot(original, profile), '.env')).toBe('dev');
	expect(await readText(moved, '.env')).toBe('unsaved');
	expect(await readText(box.library, 'new', '.env')).toBe('saved');
	expect(await readText(box.library, 'new', 'remote-repo.txt')).toBe(remote + '\n');
	expect(await readText(saved)).toBe('saved');
	expect((await snapshot(result)).entries).toHaveLength(2);
});

it('does not write saved files into a folder that appears after the final move check', async () => {
	await using box = await createSandbox();
	const {project, moved, config} = await setup(box);
	await rename(project, moved);
	const destination = path.join(box.library, 'new');
	const ui = yes();
	ui.busy = async (message, operation) => {
		if (message.startsWith('Copying and verifying')) {
			await mkdir(destination);
			await writeFile(path.join(destination, 'unexpected'), 'leave this alone');
		}
		return operation();
	};
	await expect(projectWorkflow(ui, move, box)).rejects.toThrow();
	expect(await readdir(destination)).toEqual(['unexpected']);
	expect(await loadConfig(box)).toEqual(config);
	expect(await readText(box.library, 'project', '.env')).toBe('saved');
});

it('recovers a completed copy after a configuration failure only with an identical verified destination', async () => {
	await using box = await createSandbox();
	const {project, moved, config} = await setup(box);
	await rename(project, moved);
	const save = vi.spyOn(configStore, 'saveConfig').mockRejectedValueOnce(new Error('disk full'));
	try {
		await expect(projectWorkflow(yes(), move, box)).rejects.toBeInstanceOf(RecoveryRequiredError);
	} finally {
		save.mockRestore();
	}
	expect(await loadConfig(box)).toEqual(config);
	const dest = path.join(box.library, 'new', '.env');
	expect(await readText(dest)).toBe('saved');
	await writeFile(dest, 'different');
	await expect(projectWorkflow(yes(), move, box)).rejects.toThrow(/differs/);
	expect(await readText(dest)).toBe('different');
	await writeFile(dest, 'saved');
	const ui = yes();
	await projectWorkflow(ui, move, box);
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('existing verified copy');
	expect((await loadConfig(box)).projects).toEqual(['new']);
});

it('refuses other repositories, nested paths, tracked collisions, and a source change while reviewing', async () => {
	await using box = await createSandbox();
	const {project, moved, marker, saved, config} = await setup(box);
	await initRepository(moved);
	await expect(projectWorkflow(yes(), move, box)).rejects.toThrow(/yourself first/);
	await rm(project, {recursive: true});
	await writeFile(marker, 'https://example.invalid/wrong.git\n');
	await expect(projectWorkflow(yes(), move, box)).rejects.toThrow(/no Git remote matching/);
	await rm(marker);
	for (const destination of ['../new', 'project/new', '.', 'new/..'])
		await expect(projectWorkflow(yes(), {...move, destination}, box)).rejects.toThrow();
	await writeFile(path.join(moved, '.env'), 'tracked');
	await git(moved, 'add', '.env');
	await expect(projectWorkflow(yes(), move, box)).rejects.toThrow(/already tracks/);
	await git(moved, 'reset', '--', '.env');
	const ui = yes();
	ui.confirm = async () => {
		await writeFile(saved, 'changed');
		return true;
	};
	await expect(projectWorkflow(ui, move, box)).rejects.toThrow();
	expect(await loadConfig(box)).toEqual(config);
	await expect(readdir(path.join(box.library, 'new'))).rejects.toMatchObject({code: 'ENOENT'});
});
