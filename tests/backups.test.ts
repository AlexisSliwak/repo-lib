import path from 'node:path';
import {mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {expect, it} from 'vitest';
import {createSandbox, FakeUi, git, initRepository, linkDirectory, type Sandbox} from './helpers.js';
import {workflowFailure} from '../src/ui/workflow-failure.js';
import {loadConfig, saveConfig} from '../src/core/config.js';
import {readRemoteMarker, writeRemoteMarker} from '../src/core/markers.js';
import {profileRoot} from '../src/core/profiles.js';
import {transferWorkflow} from '../src/core/workflows.js';
import {applyTransfer, prepareTransfer} from '../src/core/backups.js';

const profiles = ['Development', 'Production', 'Archived'].map((name, i) => ({
	name,
	project: 'app',
	id: `00000000-0000-0000-0000-00000000000${i}`,
	active: i === 0,
	archived: i === 2,
}));
const binary = Buffer.from([0, 255, 128, 1, 0, 10]);

async function fixture(box: Sandbox) {
	const project = path.join(box.worktree, 'app'),
		shared = path.join(box.library, 'app');
	await initRepository(project);
	await initRepository(path.join(project, 'nested'));
	await mkdir(path.join(shared, 'nested'), {recursive: true});
	await writeFile(path.join(shared, 'common.bin'), binary);
	await writeFile(path.join(shared, 'empty'), '');
	await writeFile(path.join(project, '.env'), 'unsaved in checkout');
	await writeFile(path.join(shared, 'nested', 'only-authorized-child'), 'child');
	await writeRemoteMarker(shared, 'https://example.com/demo/project.git');
	const options = box.options(box.root);
	const config = await saveConfig(
		{libraryRoot: box.library, worktreeRoot: box.worktree, projects: ['app', 'app/nested'], profiles},
		options,
		null,
	);
	for (const profile of profiles) {
		const dir = profileRoot(config, profile);
		await mkdir(dir, {recursive: true});
		await writeFile(path.join(dir, '.env'), profile.name);
	}
	const make = () => transferWorkflow(new FakeUi({text: [box.root], confirm: [true]}), 'export', options);
	const receive = (from: string, yes = true) =>
		transferWorkflow(new FakeUi({text: [from, box.worktree, box.root], confirm: [yes]}), 'import', options);
	return {config, options, shared, project, make, receive};
}
it('round trips exact binary, empty and nested payload, registered restore sources, shared and archived profiles into a fresh library', async () => {
	await using box = await createSandbox();
	const {config, options, project, make, receive} = await fixture(box);
	const backup = await make();
	const metadata = await readFile(path.join(backup, 'repo-lib-backup.json'), 'utf8');
	expect(metadata).not.toContain(box.root);
	expect(metadata).not.toContain('unsaved');
	const dest = await receive(backup);
	const previous = await loadConfig({configPath: path.join(dest, 'previous-config.json')});
	expect(previous).toEqual(config);
	const next = await loadConfig(options);
	expect(next).toEqual({...config, libraryRoot: path.join(dest, 'library')});
	const shared = path.join(next.libraryRoot, 'app');
	expect(await readFile(path.join(shared, 'common.bin'))).toEqual(binary);
	expect(await readFile(path.join(shared, 'empty'))).toHaveLength(0);
	expect(await readRemoteMarker(shared)).toBe('https://example.com/demo/project.git');
	expect(await readFile(path.join(shared, 'nested', 'only-authorized-child'), 'utf8')).toBe('child');
	for (const profile of profiles)
		expect(await readFile(path.join(profileRoot(next, profile), '.env'), 'utf8')).toBe(profile.name);
	expect(await readFile(path.join(project, '.env'), 'utf8')).toBe('unsaved in checkout');
	expect(await readFile(path.join(box.library, 'app', 'common.bin'))).toEqual(binary);
	expect(await git(project, 'status', '--porcelain')).toContain('?? .env');
});
it('initializes a fresh configuration from a backup against a different matching worktree without restoring files there', async () => {
	await using box = await createSandbox();
	await using other = await createSandbox();
	const {make} = await fixture(box);
	const from = await make();
	const project = path.join(other.worktree, 'app');
	await initRepository(project);
	await initRepository(path.join(project, 'nested'));
	const ui = new FakeUi({text: [from, other.worktree, other.root], confirm: [true]});
	const dest = await transferWorkflow(ui, 'import', other.options(other.root));
	expect(await loadConfig(other.options(other.root))).toMatchObject({worktreeRoot: other.worktree, profiles});
	await expect(readFile(path.join(dest, 'previous-config.json'))).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readFile(path.join(project, '.env'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('version 2');
});
it('supports an empty schema one workspace', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const options = box.options(box.root);
	await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, options, null);
	const from = await transferWorkflow(new FakeUi({text: [box.root], confirm: [true]}), 'export', options);
	await transferWorkflow(new FakeUi({text: [from, box.worktree, box.root], confirm: [true]}), 'import', options);
	expect(await loadConfig(options)).toMatchObject({projects: [], schemaVersion: 1});
});

it('shows destination, scope and plaintext risks and honors cancellation without creating a destination', async () => {
	await using box = await createSandbox();
	const {options, make, receive, config} = await fixture(box);
	const before = await readdir(box.root);
	const ui = new FakeUi({text: [box.root]});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toMatchObject({exitCode: 130});
	expect(await readdir(box.root)).toEqual(before);
	const confirm = ui.messagesOf('prompt:confirm')[0]!;
	expect(confirm).toContain('plaintext');
	expect(confirm).toContain('3 profiles including archives');
	expect(confirm).toContain('6 saved files');
	const from = await make();
	const existing = await readdir(box.root);
	await expect(receive(from, false)).rejects.toMatchObject({exitCode: 130});
	expect(await readdir(box.root)).toEqual(existing);
	expect(await loadConfig(options)).toEqual(config);
});
it.each([
	'shared',
	'archived',
	'source',
	'extra',
	'profile',
	'root',
	'traversal',
	'missing',
	'invalid',
	'link',
] as const)('rejects a changed %s in a backup without switching configuration', async kind => {
	await using box = await createSandbox();
	const {config, make, receive, options} = await fixture(box);
	const from = await make(),
		lib = path.join(from, 'library'),
		app = path.join(lib, 'app'),
		index = path.join(from, 'repo-lib-backup.json');
	const data = JSON.parse(await readFile(index, 'utf8'));
	switch (kind) {
		case 'shared':
			await writeFile(path.join(app, 'common.bin'), 'changed');
			break;
		case 'archived':
			await writeFile(path.join(profileRoot({...config, libraryRoot: lib}, profiles[2]!), '.env'), 'replaced');
			break;
		case 'source':
			await writeRemoteMarker(app, 'https://example.com/other');
			break;
		case 'extra':
			await writeFile(path.join(app, 'unknown'), 'new');
			break;
		case 'profile':
			data.registry.profiles[0].name = 'Other';
			await writeFile(index, JSON.stringify(data));
			break;
		case 'root':
			data.registry.libraryRoot = box.root;
			await writeFile(index, JSON.stringify(data));
			break;
		case 'traversal':
			data.registry.projects.push('../elsewhere');
			await writeFile(index, JSON.stringify(data));
			break;
		case 'missing':
			await rm(index);
			break;
		case 'invalid':
			await writeFile(index, 'bad');
			break;
		case 'link':
			await linkDirectory(box.worktree, path.join(app, 'alias'));
			break;
	}
	const before = await readdir(box.root);
	await expect(receive(from)).rejects.toThrow();
	expect(await loadConfig(options)).toEqual(config);
	expect(await readdir(box.root)).toEqual(before);
});
it('refuses tracked library paths, including missing indexed files, and checks the index again after review', async () => {
	await using box = await createSandbox();
	const {config, options, project, make, receive} = await fixture(box);
	const backup = await make();
	const dest = path.join(box.root, 'target');
	const plan = await prepareTransfer(config, dest);
	await git(project, 'add', '.env');
	await rm(path.join(project, '.env'));
	await expect(applyTransfer(plan, options)).rejects.toThrow(/tracks/);
	await expect(make()).rejects.toThrow(/tracks/);
	await expect(receive(backup)).rejects.toThrow(/tracks/);
	await expect(readdir(dest)).rejects.toMatchObject({code: 'ENOENT'});
});
it('refuses Git and managed destinations, linked storage, unsafe remote addresses, and stale approvals', async () => {
	await using box = await createSandbox();
	const {config, options, shared, project} = await fixture(box);
	const dest = path.join(box.root, 'target');
	for (const root of [project, box.library, box.worktree]) {
		await expect(prepareTransfer(config, path.join(root, 'backup'))).rejects.toThrow(/Git|outside/);
	}
	const old = await prepareTransfer(config, dest);
	await writeFile(path.join(shared, 'empty'), 'different');
	await expect(applyTransfer(old, options)).rejects.toThrow(/changed/);
	await writeRemoteMarker(shared, 'https://user:private@example.test/repo');
	await expect(prepareTransfer(config, dest)).rejects.toThrow(/credentials/);
	await writeRemoteMarker(shared, 'https://example.test/repo');
	await linkDirectory(box.root, path.join(shared, 'link'));
	await expect(prepareTransfer(config, dest)).rejects.toThrow(/link/);
});
it('blocks destination replacement, unexpected config changes and collisions with an existing backup', async () => {
	await using box = await createSandbox();
	const {config, options, make} = await fixture(box);
	const from = await make();
	await expect(prepareTransfer(config, from)).rejects.toThrow(/never replaced/);
	const parent = path.join(box.root, 'parent');
	await mkdir(parent);
	const dest = path.join(parent, 'new');
	const plan = await prepareTransfer(config, dest);
	await rename(parent, parent + '-old');
	await mkdir(parent);
	await expect(applyTransfer(plan, options)).rejects.toThrow(/changed/);
	await saveConfig({...config, profiles: profiles.slice(1)}, options, config);
	await expect(applyTransfer(plan, options)).rejects.toThrow(/changed/);
	await expect(readdir(dest)).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['export', 'import'] as const)(
	'reports the unfinished private folder on cancellation during %s and keeps the original active',
	async mode => {
		await using box = await createSandbox();
		const {config, options, make} = await fixture(box);
		const target = path.join(box.root, 'unfinished');
		const backup = mode === 'import' ? {root: await make(), worktree: box.worktree} : undefined;
		const plan = await prepareTransfer(config, target, backup);
		const controller = new AbortController();
		const progress: number[] = [];
		const failure = await applyTransfer(plan, options, controller.signal, done => {
			progress.push(done);
			controller.abort(new Error('cancelled by user'));
		}).catch(error => workflowFailure(error, controller.signal));
		expect(failure).toMatchObject({code: 130, message: expect.stringContaining(target)});
		expect(progress).toEqual([1]);
		expect(await readFile(path.join(target, 'library', 'app', 'common.bin'))).toEqual(binary);
		await expect(readFile(path.join(target, 'repo-lib-backup.json'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(await loadConfig(options)).toEqual(config);
	},
);

it('rejects a stale workspace, missing storage, empty inputs and overlapping import destinations', async () => {
	await using box = await createSandbox();
	const {config, shared, options, make} = await fixture(box);
	const from = await make();
	await expect(transferWorkflow(new FakeUi(), 'export', options, null)).rejects.toThrow(/workspace changed/);
	await expect(transferWorkflow(new FakeUi({text: ['  ']}), 'export', options)).rejects.toThrow(/existing folder/);
	await expect(
		prepareTransfer(config, path.join(from, 'output'), {root: from, worktree: box.worktree}),
	).rejects.toThrow(/separate/);
	await expect(
		prepareTransfer(config, path.join(box.root, 'output'), {root: from, worktree: box.library}),
	).rejects.toThrow(/separate/);
	await rename(shared, shared + '-moved');
	await expect(make()).rejects.toThrow(/unavailable/);
	expect(await loadConfig(options)).toEqual(config);
});

it('keeps a project at the worktree root separate from its private profile store', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	await mkdir(box.library);
	const options = box.options(box.root);
	const profile = {...profiles[0]!, project: '.'};
	const config = await saveConfig(
		{worktreeRoot: box.worktree, libraryRoot: box.library, profiles: [profile], projects: ['.']},
		options,
		null,
	);
	await mkdir(profileRoot(config, profile), {recursive: true});
	await writeFile(path.join(box.library, '.env'), 'base');
	await writeFile(path.join(profileRoot(config, profile), '.env'), 'personal');
	const root = await transferWorkflow(new FakeUi({text: [box.root], confirm: [true]}), 'export', options);
	await transferWorkflow(new FakeUi({text: [root, box.worktree, box.root], confirm: [true]}), 'import', options);
	const active = await loadConfig(options);
	expect(await readFile(path.join(active.libraryRoot, '.env'), 'utf8')).toBe('base');
	expect(await readFile(path.join(profileRoot(active, profile), '.env'), 'utf8')).toBe('personal');
});
