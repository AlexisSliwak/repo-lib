import {CancelledError} from '../src/core/errors.js';
import {createHash} from 'node:crypto';
import {renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {mkdir, readFile, readdir, rename, rm, truncate, writeFile} from 'node:fs/promises';
import {expect, it, vi} from 'vitest';
import * as filesystem from '../src/core/filesystem.js';
import {Operations} from '../desktop/operations.js';
import type {Progress} from '../desktop/contracts.js';
import {createSandbox, FakeUi, git, initRepository, linkDirectory, type Sandbox} from './helpers.js';
import {workflowFailure} from '../desktop/workflow-failure.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {loadConfig, loadConfigFile, saveConfig, saveWorkspaceRegistry, workspaceRegistry} from '../src/core/config.js';
import {readRemoteMarker, writeRemoteMarker} from '../src/core/markers.js';
import {profileRoot} from '../src/core/profiles.js';
import {transferWorkflow, type TransferReview} from '../src/core/workflows.js';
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
it('reviews only display metadata for every scope and leaves no transfer folder on cancellation', async () => {
	await using box = await createSandbox();
	const {options} = await fixture(box);
	const before = await readdir(box.root);
	const reviewTransfer = vi.fn(async (_message: string, _label: string, plan: TransferReview) => {
		expect(plan.files).toHaveLength(6);
		expect(plan.files).toEqual(
			expect.arrayContaining([
				{project: 'app', file: 'common.bin', scope: 'Shared', size: '6 B'},
				{project: 'app', file: 'empty', scope: 'Shared', size: '0 B'},
				{project: 'app/nested', file: 'only-authorized-child', scope: 'Shared', size: '5 B'},
				...profiles.map(profile => ({
					project: 'app',
					file: '.env',
					scope: `${profile.active ? 'active' : profile.archived ? 'archived' : 'inactive'} profile “${profile.name}”`,
					size: profile.name.length + ' B',
				})),
			]),
		);
		expect(JSON.stringify(plan)).not.toMatch(/remote-repo\.txt|https:|unsaved|repo-lib-profiles|00000000/u);
		return false;
	});
	const ui = Object.assign(new FakeUi({text: [box.root]}), {reviewTransfer});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toBeInstanceOf(CancelledError);
	expect(reviewTransfer).toHaveBeenCalledOnce();
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(await readdir(box.root)).toEqual(before);
});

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
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('Only import backups you trust');
	expect(ui.messagesOf('prompt:confirm')[0]).not.toContain('previous-config.json');
	expect(ui.messagesOf('success')[0]).toContain(path.join(dest, 'library'));
	expect(ui.messagesOf('success')[0]).not.toContain('previous-config.json');
});
it('preserves the original backup checksum order across small batches and large binary files', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'app');
	await initRepository(project);
	const saved = path.join(box.library, 'app');
	await mkdir(saved, {recursive: true});
	const config = await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree, projects: ['app']}, box, null);
	const expected = createHash('sha256').update(JSON.stringify({schemaVersion: 1, projects: ['app']}));
	for (let i = 0; i < 37; i++) {
		const file = 'sample-' + String(i).padStart(2, '0');
		const bytes = Buffer.alloc(i === 15 ? 320 * 1024 : i, 255 - i);
		await writeFile(path.join(saved, file), bytes);
		expected.update(JSON.stringify(['app/' + file, String(bytes.length)])).update(bytes);
	}
	const plan = await prepareTransfer(config, path.join(box.root, 'saved'));
	expect(plan.source.checksum).toBe(expected.update('[]').digest('hex'));
	const progress: number[] = [];
	let copied = 0n;
	await applyTransfer(plan, box, undefined, (count, bytes) => {
		progress.push(count);
		expect(bytes).toBeGreaterThanOrEqual(copied);
		copied = bytes;
	});
	expect(progress).toEqual(Array.from({length: 37}, (_, i) => i + 1));
	expect(copied).toBe(328331n);
	const imported = await prepareTransfer(config, path.join(box.root, 'again'), {
		root: plan.destination,
		worktree: box.worktree,
	});
	expect(imported.source.checksum).toBe(plan.source.checksum);
});

it('supports an empty schema one workspace', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const options = box.options(box.root);
	await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, options, null);
	const updates: string[] = [];
	const ui = Object.assign(new FakeUi({text: [box.root], confirm: [true]}), {
		progress: (message: string) => updates.push(message),
	});
	const from = await transferWorkflow(ui, 'export', options);
	expect(updates.join(' ')).toMatch(/Scanning.*Rechecking.*Copying.*Verifying.*Writing/u);
	expect(updates.join(' ')).not.toMatch(/0 of 0|NaN|Infinity/u);
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('0 projects · 0 saved files · 0 B');
	expect(ui.messagesOf('prompt:confirm')[0]).not.toMatch(/archived|inactive|profiles/iu);
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('No projects are registered');
	await transferWorkflow(new FakeUi({text: [from, box.worktree, box.root], confirm: [true]}), 'import', options);
	expect(await loadConfig(options)).toMatchObject({projects: [], schemaVersion: 1});
});

it('lists all projects and restore addresses once in bounded groups, including empty projects and escaped line separators', async () => {
	await using box = await createSandbox();
	const projects = Array.from({length: 11}, (_, i) => 'project-' + String(i).padStart(2, '0'));
	projects[10] += '\u2028new-line';
	for (const project of projects) {
		await initRepository(path.join(box.worktree, project), {commit: false});
		await mkdir(path.join(box.library, project), {recursive: true});
	}
	const remote = 'https://example.test/some-project.git';
	await writeRemoteMarker(path.join(box.library, projects[10]!), remote);
	await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree, projects}, box, null);
	const ui = new FakeUi({text: [box.root]});
	await expect(transferWorkflow(ui, 'export', box)).rejects.toBeInstanceOf(CancelledError);
	const prompts = ui.messagesOf('prompt:confirm');
	expect(prompts).toHaveLength(1);
	const review = prompts[0]!;
	expect(review).toContain('11 projects · 0 saved files · 0 B');
	expect(review).toContain('Projects and restore addresses · 1–10 of 11');
	expect(review).toContain('Projects and restore addresses · 11 of 11');
	expect(review).not.toContain('\u2028');
	const rows = review.split('\n').filter(line => line.startsWith('• '));
	expect(rows).toHaveLength(11);
	expect(rows.slice(0, 10)).toEqual(projects.slice(0, 10).map(name => `• "${name}" · 0 files · 0 B · local only`));
	expect(rows[10]).toBe(`• "project-10\\u{2028}new-line" · 0 files · 0 B · ${remote}`);
	expect(review.split(remote)).toHaveLength(2);
});

it('counts hidden overrides separately and reports empty, inactive and archived profiles when Shared is selected', async () => {
	await using box = await createSandbox();
	const {options, config, shared} = await fixture(box);
	await saveConfig({...config, profiles: profiles.slice(1)}, options, config);
	await rm(path.join(profileRoot(config, profiles[1]!), '.env'));
	await writeFile(path.join(shared, '.env'), 'shared');
	const ui = new FakeUi({text: [box.root]});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toBeInstanceOf(CancelledError);
	const review = ui.messagesOf('prompt:confirm')[0]!;
	expect(review).toContain('2 projects · 5 saved files · 25 B');
	expect(review).toContain('Shared · 4 files · 17 B');
	expect(review).toContain('1 inactive profile · 0 files · 0 B');
	expect(review).toContain('1 archived profile · 1 file · 8 B');
	expect(review).toContain('"app" · 4 files · 20 B · active "Shared"');
	expect(review).not.toContain('1 active profile');
});

it('shows destination, scope and plaintext risks and honors cancellation without creating a destination', async () => {
	await using box = await createSandbox();
	const {options, make, receive, config} = await fixture(box);
	const before = await readdir(box.root);
	const ui = new FakeUi({text: [box.root]});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toBeInstanceOf(CancelledError);
	expect(await readdir(box.root)).toEqual(before);
	const confirm = ui.messagesOf('prompt:confirm')[0]!;
	expect(confirm).toContain('plaintext');
	expect(confirm).toContain('3 profiles including archives');
	expect(confirm).toContain('2 projects · 6 saved files · 40 B');
	expect(confirm).toContain('Shared · 3 files · 11 B');
	expect(confirm).toContain('1 active profile · 1 file · 11 B');
	expect(confirm).toContain('1 inactive profile · 1 file · 10 B');
	expect(confirm).toContain('1 archived profile · 1 file · 8 B');
	expect(confirm).toContain('"app" · 5 files · 35 B · active "Development"');
	expect(confirm).toContain('"app/nested" · 1 file · 5 B · local only');
	expect(confirm).toContain('https://example.com/demo/project.git');
	expect(confirm).not.toMatch(/common\.bin|\.env|only-authorized-child|unsaved in checkout|\.repo-lib-profiles/u);
	const from = await make();
	const existing = await readdir(box.root);
	await expect(receive(from, false)).rejects.toBeInstanceOf(CancelledError);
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

it('identifies a missing checkout and an indexed copy in an archived profile before approval', async () => {
	await using box = await createSandbox();
	const {config, project, options} = await fixture(box);
	const nested = path.join(project, 'nested');
	await rename(nested, nested + '-moved');
	const ui = new FakeUi({text: [box.root], confirm: [true]});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toThrow(
		'Check out the matching Git project at “' + nested + '”',
	);
	await rename(nested + '-moved', nested);
	await writeFile(path.join(profileRoot(config, profiles[2]!), 'archived-only'), 'archived');
	await writeFile(path.join(project, 'archived-only'), 'added');
	await git(project, 'add', 'archived-only');
	await rm(path.join(project, 'archived-only'));
	ui.textAnswers.push(box.root);
	await expect(transferWorkflow(ui, 'export', options)).rejects.toThrow(
		/tracks.*archived-only.*archived profile “Archived”/u,
	);
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
});

it('stops when a saved filename is now a nested checkout or the matching Git root is gone', async () => {
	await using box = await createSandbox();
	const {config, project, options} = await fixture(box);
	const nested = path.join(project, 'common.bin');
	await initRepository(nested, {commit: false});
	const dest = path.join(box.root, 'new');
	await expect(prepareTransfer(config, dest)).rejects.toThrow(/common\.bin.*nested project/u);
	expect(await readFile(path.join(nested, 'tracked.txt'), 'utf8')).toBe('tracked\n');
	await rename(path.join(project, '.git'), path.join(box.root, 'moved-git'));
	await expect(prepareTransfer(config, dest)).rejects.toThrow(
		'Check out the matching Git project at “' + project + '”',
	);
	expect(await loadConfig(options)).toEqual(config);
	await expect(readdir(dest)).rejects.toMatchObject({code: 'ENOENT'});
});

it('keeps config files outside both transfer folders and rejects unsupported manifests before activation', async () => {
	await using box = await createSandbox();
	const {options, config, make} = await fixture(box);
	const root = await make();
	const destination = path.join(box.root, 'new');
	const incoming = {root, worktree: box.worktree};
	const plan = await prepareTransfer(null, destination, incoming);
	for (const directory of [root, destination]) {
		const configPath = path.join(directory, 'settings.json');
		await expect(applyTransfer(plan, {configPath})).rejects.toThrow(/configuration outside/u);
		await expect(readFile(configPath)).rejects.toMatchObject({code: 'ENOENT'});
	}
	await writeFile(path.join(root, 'repo-lib-backup.json'), JSON.stringify({format: 'unsupported'}));
	await expect(prepareTransfer(config, destination, incoming)).rejects.toThrow(/unsupported/u);
	expect(await loadConfig(options)).toEqual(config);
	await expect(readdir(destination)).rejects.toMatchObject({code: 'ENOENT'});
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

it('reports the copied prefix in review order even when later backup files finish first', async () => {
	await using box = await createSandbox();
	const {config, shared, options} = await fixture(box);
	const plan = await prepareTransfer(config, path.join(box.root, 'ordered'));
	const {entries} = plan.source;
	expect(entries.slice(0, 2).map(item => item.name)).toEqual(['app/common.bin', 'app/empty']);
	const finished = new Set<string>();
	let release!: () => void;
	const later = new Promise<void>(resolve => {
		release = resolve;
	});
	const copy = filesystem.copyFileAtomic;
	const delayed = vi.spyOn(filesystem, 'copyFileAtomic').mockImplementation(async (...args) => {
		const [source] = args;
		if (source === path.join(shared, 'common.bin')) await later;
		try {
			await copy(...args);
			finished.add(source);
		} finally {
			if (source === path.join(shared, 'empty')) release();
		}
	});
	const reports: {done: number; bytes: bigint; prefixComplete: boolean}[] = [];
	try {
		await applyTransfer(plan, options, undefined, (done, bytes) => {
			reports.push({
				done,
				bytes,
				prefixComplete: entries.slice(0, done).every(({name}) => finished.has(path.join(config.libraryRoot, name))),
			});
		});
	} finally {
		delayed.mockRestore();
	}
	let total = 0n;
	expect(reports).toEqual(
		entries.map(({state}, index) => {
			total += state.size;
			return {done: index + 1, bytes: total, prefixComplete: true};
		}),
	);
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
			controller.abort(new Error('untrusted raw cancellation reason'));
		}).catch(error => workflowFailure(error, controller.signal));
		expect(failure).toMatchObject({status: 'cancelled', message: expect.stringContaining(target)});
		expect(failure).toMatchObject({reason: 'partial output', message: expect.stringContaining('plaintext')});
		expect(failure).toMatchObject({message: expect.not.stringContaining('untrusted raw cancellation reason')});
		expect(failure).toMatchObject({
			message: expect.stringContaining(mode === 'import' ? 'was not activated' : 'Do not use it as a backup'),
		});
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
	const ui = new FakeUi({text: [box.root], confirm: [true]});
	const root = await transferWorkflow(ui, 'export', options);
	const review = ui.messagesOf('prompt:confirm')[0]!;
	expect(review).toContain('1 project · 2 saved files · 12 B');
	expect(review).toContain('"." (worktree root) · 2 files · 12 B');
	expect(review).not.toContain('archives');
	await transferWorkflow(new FakeUi({text: [root, box.worktree, box.root], confirm: [true]}), 'import', options);
	const active = await loadConfig(options);
	expect(await readFile(path.join(active.libraryRoot, '.env'), 'utf8')).toBe('base');
	expect(await readFile(path.join(profileRoot(active, profile), '.env'), 'utf8')).toBe('personal');
});

it('reports the scan, recheck, copy, verification and final step without paths or one message per file', async () => {
	await using box = await createSandbox();
	const {options, shared} = await fixture(box);
	for (let index = 0; index < 64; index++)
		await writeFile(path.join(shared, 'private-' + index), Buffer.alloc(index === 0 ? 320 * 1024 : 0));
	const updates: string[] = [];
	const progress = (message: string) => updates.push(message);
	const ui = Object.assign(new FakeUi({text: [box.root], confirm: [true]}), {progress});
	const start = performance.now();
	const backup = await transferWorkflow(ui, 'export', options);
	const elapsed = performance.now() - start;
	const review = ui.messagesOf('prompt:confirm')[0]!;
	expect(review).toContain('70 saved files · 320.0 KiB (327,720 bytes) of file data');
	expect(review).not.toContain('private-');
	expect(updates.join('\n')).toMatch(
		/Scanning.*project 1 of 2.*Rechecking.*Copying.*70 of 70 files.*Verifying.*Writing the backup manifest/su,
	);
	expect(updates.join('\n')).not.toMatch(/\.env|private-|app|example\.com|Development|Production|[\\/]/u);
	expect(updates.length).toBeLessThanOrEqual(12 + Math.ceil(elapsed / 200));
	expect(ui.messagesOf('success')[0]).toContain('70 saved files');
	expect(ui.messagesOf('success')[0]).toContain('320.0 KiB');
	updates.length = 0;
	const receive = Object.assign(new FakeUi({text: [backup, box.worktree, box.root], confirm: [true]}), {progress});
	const dest = await transferWorkflow(receive, 'import', options);
	expect(updates.join('\n')).toMatch(/Verifying.*Activating the new library/su);
	expect(receive.messagesOf('success')[0]).toContain(path.join(dest, 'library'));
	expect(receive.messagesOf('success')[0]).toContain(path.join(dest, 'previous-config.json'));
	expect(receive.messagesOf('success')[0]).toContain('REPO_LIB_CONFIG');
});

it('stops on cancellation during a read-only scan before prompting or making a backup', async () => {
	await using box = await createSandbox();
	const {options} = await fixture(box);
	const before = await readdir(box.root);
	const controller = new AbortController();
	const ui = Object.assign(new FakeUi({text: [box.root], confirm: [true], signal: controller.signal}), {
		progress: () => controller.abort(new Error('cancel during scan')),
	});
	await expect(transferWorkflow(ui, 'export', options)).rejects.toThrow('cancel during scan');
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(await readdir(box.root)).toEqual(before);
});

it('drains both checks after desktop cancellation and reports the unfinished import without logging review details', async () => {
	await using box = await createSandbox();
	const {config, options, make} = await fixture(box);
	const folders = [await make(), box.worktree, box.root];
	const events: Progress[] = [];
	const operations = new Operations(event => {
		events.push(event);
		if (event.kind === 'prompt') {
			const {id, kind} = event.prompt;
			expect(operations.answer(id, kind === 'text' ? folders.shift() : true)).toBe(true);
		} else if (event.kind === 'busy' && event.message.startsWith('Verifying both copies')) {
			void operations.cancel();
		}
	});
	const outcome = await operations.run(async ui => {
		await transferWorkflow(ui, 'import', options);
		return {};
	});
	expect(operations.running).toBe(false);
	expect(outcome).toMatchObject({status: 'cancelled', reason: 'partial output'});
	const [folder] = (await readdir(box.root)).filter(name => name.startsWith('Repo Lib import '));
	const destination = path.join(box.root, folder!);
	expect(outcome.message).toContain(destination);
	expect(outcome.message).toContain('was not activated');
	expect(await readdir(destination)).toEqual(['library']);
	expect(await loadConfig(options)).toEqual(config);
	const questions = events.filter(event => event.kind === 'prompt');
	expect(questions).toHaveLength(4);
	expect(questions.at(-1)?.prompt).toMatchObject({
		kind: 'confirm',
		acceptLabel: 'Import workspace',
		message: expect.stringContaining('https://example.com/demo/project.git'),
	});
	expect(events.some(event => event.kind === 'message')).toBe(false);
	expect(JSON.stringify(events.filter(event => event.kind === 'busy'))).not.toMatch(
		/\.env|example\.com|Development|common\.bin/u,
	);
});

it.each([
	['ENOSPC', /free.*space/iu],
	['EACCES', /permissions.*writable/iu],
	['OTHER', /check.*space/iu],
	['CLEANUP', /staged-private-file/u],
] as const)(
	'gives safe advice for %s without leaking raw failures or leaving a usable backup',
	async (code, advice) => {
		await using box = await createSandbox();
		const {config, options} = await fixture(box);
		const destination = path.join(box.root, 'partial');
		const plan = await prepareTransfer(config, destination);
		const controller = new AbortController();
		const outcome = await applyTransfer(plan, options, controller.signal, () => {
			const error = Object.assign(new Error('private diagnostic detail'), {code});
			if (code === 'CLEANUP') throw new AtomicCleanupError(path.join(destination, 'staged-private-file'), error, error);
			throw error;
		}).catch(error => workflowFailure(error, controller.signal));
		expect(outcome).toMatchObject({
			status: 'failed',
			reason: 'partial output',
			message: expect.stringContaining(destination),
		});
		expect(outcome).toMatchObject({message: expect.stringMatching(advice)});
		expect(outcome).toMatchObject({message: expect.not.stringContaining('private diagnostic detail')});
		expect(await readdir(destination)).not.toContain('repo-lib-backup.json');
		expect(await loadConfig(options)).toEqual(config);
	},
);

it.each(['source', 'copy'] as const)(
	'detects a change to the %s after copying and before import activation',
	async side => {
		await using box = await createSandbox();
		const {options, config, make, project} = await fixture(box);
		const root = await make();
		const destination = path.join(box.root, 'interrupted');
		const plan = await prepareTransfer(config, destination, {root, worktree: box.worktree});
		const controller = new AbortController();
		const outcome = await applyTransfer(plan, options, controller.signal, done => {
			if (done === plan.source.entries.length)
				writeFileSync(
					path.join(side === 'source' ? root : destination, 'library', 'app', 'common.bin'),
					Buffer.alloc(binary.length),
				);
		}).catch(error => workflowFailure(error, controller.signal));
		expect(outcome).toMatchObject({
			status: 'failed',
			reason: 'partial output',
			message: expect.stringContaining('changed'),
		});
		expect(outcome).toMatchObject({message: expect.stringContaining(destination)});
		expect(await loadConfig(options)).toEqual(config);
		expect(await readFile(path.join(project, '.env'), 'utf8')).toBe('unsaved in checkout');
		expect(await readdir(destination)).not.toContain('previous-config.json');
	},
);

it('points to the dated backup folder and never echoes an untrusted manifest value or restore credential', async () => {
	await using box = await createSandbox();
	const {options, make, shared} = await fixture(box);
	const backup = await make();
	const receive = async (folder: string) => {
		const ui = new FakeUi({text: [folder, box.worktree, box.root], confirm: [true]});
		const result = await transferWorkflow(ui, 'import', options).catch(error =>
			workflowFailure(error, new AbortController().signal),
		);
		expect(ui.messagesOf('prompt:confirm')).toEqual([]);
		return result;
	};
	expect(await receive(path.join(backup, 'library'))).toMatchObject({
		message: expect.stringContaining('repo-lib-backup.json'),
	});
	const manifest = path.join(backup, 'repo-lib-backup.json');
	const description = JSON.parse(await readFile(manifest, 'utf8'));
	description.registry.schemaVersion = 'https://user:private-token@example.test/project';
	await writeFile(manifest, JSON.stringify(description));
	const failure = await receive(backup);
	expect(failure).toMatchObject({status: 'failed', message: expect.not.stringContaining('private-token')});
	await truncate(manifest, 16 * 1024 * 1024 + 1);
	expect(await receive(backup)).toMatchObject({status: 'failed', message: expect.stringContaining('too large')});
	await writeRemoteMarker(shared, 'https://user:private-token@example.test/project');
	const ui = new FakeUi({text: [box.root], confirm: [true]});
	const refusal = transferWorkflow(ui, 'export', options);
	await expect(refusal).rejects.toThrow(/restore address for “app”.*credentials/);
	await expect(refusal).rejects.not.toThrow(/private-token/);
	expect(JSON.stringify(ui.messages)).not.toContain('private-token');
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
});

it('keeps archived workspaces out of the review and payload, guards their roots and rejects a stale workspace list', async () => {
	await using box = await createSandbox();
	await using archived = await createSandbox();
	const {config, options} = await fixture(box);
	await initRepository(path.join(archived.worktree, 'app'));
	const archivedConfig = await saveConfig(
		{worktreeRoot: archived.worktree, libraryRoot: archived.library, projects: ['app']},
		archived,
		null,
	);
	const inactive = path.join(archived.library, 'app');
	await mkdir(inactive, {recursive: true});
	await writeFile(path.join(inactive, 'inactive-workspace-secret'), 'not included');
	await writeRemoteMarker(inactive, 'https://example.test/archived-project.git');
	const registry = workspaceRegistry(config);
	registry.workspaces.push({name: 'Private client', archived: true, config: archivedConfig});
	await saveWorkspaceRegistry(registry, options, config);
	const ui = new FakeUi({text: [box.root], confirm: [true]});
	const backup = await transferWorkflow(ui, 'export', options);
	const review = ui.messagesOf('prompt:confirm')[0]!;
	expect(review).toContain('only the active workspace “Default”');
	expect(review).not.toContain('Private client');
	expect(review).not.toContain(archived.root);
	expect(review).not.toContain('archived-project.git');
	expect(await readFile(path.join(backup, 'repo-lib-backup.json'), 'utf8')).not.toContain('Private client');
	expect(await readdir(path.join(backup, 'library', 'app'))).not.toContain('inactive-workspace-secret');
	for (const root of [archived.library, archived.worktree])
		await expect(prepareTransfer(registry, path.join(root, 'target'))).rejects.toThrow(/outside every/);
	const target = path.join(box.root, 'unused');
	const plan = await prepareTransfer(registry, target, {root: backup, worktree: box.worktree});
	const changed = {...registry, workspaces: registry.workspaces.map(entry => ({...entry, archived: false}))};
	await saveWorkspaceRegistry(changed, options, registry);
	await expect(applyTransfer(plan, options)).rejects.toThrow(/changed/);
	expect(await loadConfigFile(options)).toEqual(changed);
	await expect(readdir(target)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readFile(path.join(inactive, 'inactive-workspace-secret'), 'utf8')).toBe('not included');
});

async function offlineArchive(box: Sandbox, archived: Sandbox) {
	const data = await fixture(box);
	const registry = workspaceRegistry(data.config);
	const offline = await saveConfig({libraryRoot: archived.library, worktreeRoot: archived.worktree}, archived, null);
	registry.workspaces.push({name: 'Offline', archived: true, config: offline});
	await saveWorkspaceRegistry(registry, data.options, data.config);
	return {...data, registry};
}

it.each(['before review', 'after approval', 'during recheck', 'during copying', 'before publication'] as const)(
	'protects the current location of an archived library redirected %s',
	async when => {
		await using box = await createSandbox();
		await using archived = await createSandbox();
		const {registry, options} = await offlineArchive(box, archived);
		const parent = path.join(box.root, 'exports');
		const alias = path.join(archived.root, 'reconnect');
		await mkdir(parent);
		await linkDirectory(parent, alias);
		let redirected = false;
		const reconnect = () => {
			if (!redirected) renameSync(alias, archived.library);
			redirected = true;
		};
		const ui = Object.assign(new FakeUi({text: [parent], confirm: [true]}), {
			progress(message: string) {
				if (when === 'during recheck' && message.startsWith('Rechecking')) reconnect();
				if (when === 'during copying' && message.startsWith('Copying · 6 of 6')) reconnect();
				if (when === 'before publication' && message.startsWith('Writing the backup manifest')) reconnect();
			},
		});
		if (when === 'before review') reconnect();
		if (when === 'after approval') {
			const confirm = ui.confirm.bind(ui);
			ui.confirm = async message => {
				const approved = await confirm(message);
				reconnect();
				return approved;
			};
		}
		const transfer = transferWorkflow(ui, 'export', options);
		await expect(transfer).rejects.toThrow(/outside every/u);
		expect(ui.messagesOf('prompt:confirm')).toHaveLength(when === 'before review' ? 0 : 1);
		const folders = await readdir(parent);
		if (when === 'during copying' || when === 'before publication') {
			expect(folders).toHaveLength(1);
			const destination = path.join(parent, folders[0]!);
			await expect(transfer).rejects.toMatchObject({message: expect.stringContaining(destination)});
			expect(await readdir(destination)).toEqual(['library']);
		} else expect(folders).toEqual([]);
		expect(await loadConfigFile(options)).toEqual(registry);
	},
);

it.each(['worktree', 'backup', 'configuration', 'configuration after review'] as const)(
	'rejects an archived alias to the %s before activating or creating a new library',
	async overlap => {
		await using box = await createSandbox();
		await using archived = await createSandbox();
		const {options, make} = await offlineArchive(box, archived);
		const backup = await make();
		const directory = path.dirname(box.configPath);
		const target = overlap === 'worktree' ? box.worktree : overlap === 'backup' ? backup : directory;
		const ui = new FakeUi({text: [backup, box.worktree, box.root], confirm: [true]});
		if (overlap === 'configuration after review') {
			const confirm = ui.confirm.bind(ui);
			ui.confirm = async message => {
				await linkDirectory(target, archived.library);
				return confirm(message);
			};
		} else await linkDirectory(target, archived.library);
		const before = await readdir(box.root);
		const stored = await readFile(box.configPath);
		await expect(transferWorkflow(ui, 'import', options)).rejects.toThrow(/overlap|separate|configuration/iu);
		expect(ui.messagesOf('prompt:confirm')).toHaveLength(overlap === 'configuration after review' ? 1 : 0);
		expect(await readdir(box.root)).toEqual(before);
		expect(await readdir(directory)).toEqual(['config.json']);
		expect(await readFile(box.configPath)).toEqual(stored);
	},
);

it.each(['destination', 'configuration', 'worktree'] as const)(
	'protects a disconnected active library that reconnects at the %s before import activation',
	async target => {
		await using box = await createSandbox();
		const {config, options, make} = await fixture(box);
		const root = await make();
		const previous = target === 'destination' ? config : workspaceRegistry(config);
		if ('workspaces' in previous) await saveWorkspaceRegistry(previous, options, config);
		const original = await readFile(box.configPath);
		const old = path.join(box.root, 'offline');
		await rename(box.library, old);
		const parent = path.join(box.root, 'imports');
		const alias = path.join(box.root, 'reconnected');
		await mkdir(parent);
		await linkDirectory(
			target === 'destination' ? parent : target === 'worktree' ? box.worktree : path.dirname(box.configPath),
			alias,
		);
		const destination = path.join(parent, 'incoming');
		const plan = await prepareTransfer(previous, destination, {root, worktree: box.worktree});
		const transfer = applyTransfer(plan, options, undefined, done => {
			if (done === plan.source.entries.length) renameSync(alias, box.library);
		});
		await expect(transfer).rejects.toThrow(
			target === 'destination' ? /outside every/u : /changed|configuration|separate/u,
		);
		await expect(transfer).rejects.toMatchObject({message: expect.stringContaining(destination)});
		expect(await readFile(box.configPath)).toEqual(original);
		expect(await readFile(path.join(old, 'app', 'common.bin'))).toEqual(binary);
		expect(await readdir(destination)).toEqual(['library']);
	},
);
