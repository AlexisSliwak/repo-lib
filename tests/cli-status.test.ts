import {mkdir, readFile, readdir, truncate, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import * as profiles from '../src/core/profiles.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {
	addWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	listWorkflow,
	profileWorkflow,
	vaultWorkflow,
	workspaceWorkflow,
	type StoredFile,
	type WorkflowOptions,
} from '../src/core/workflows.js';
import {showStatus} from '../src/ui/status.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

vi.mock('ink', () => {
	throw new Error('A status check should never need Ink');
});

// Exercise dispatch and the real workflow without changing the test runner's working directory.
async function status(
	{vaultKeys, flushError, ...options}: WorkflowOptions & {vaultKeys?: VaultKeyring; flushError?: Error},
	...flags: string[]
) {
	const args = process.argv;
	const code = process.exitCode;
	const out: string[] = [];
	const errors: string[] = [];
	try {
		vi.resetModules();
		const workflows = await import('../src/core/workflows.js');
		const many = workflows.inspectProjectsWorkflow;
		vi.spyOn(workflows, 'inspectProjectsWorkflow').mockImplementation((ui, _opts, full, filters) =>
			many(vaultKeys ? {...ui, vaultKeys} : ui, options, full, filters),
		);
		const inspect = workflows.inspectProjectWorkflow;
		vi.spyOn(workflows, 'inspectProjectWorkflow').mockImplementation((ui, _opts, full, filters) =>
			inspect(vaultKeys ? {...ui, vaultKeys} : ui, options, full, filters),
		);
		process.argv = ['node', 'repo-lib', 'status', ...flags];
		vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
			out.push(String(value));
			callback?.(flushError ?? null);
			return true;
		});
		vi.spyOn(process.stderr, 'write').mockImplementation(value => {
			errors.push(String(value));
			return true;
		});
		await import('../src/cli.js');
		return {code: process.exitCode, stdout: out.join(''), stderr: errors.join('')};
	} finally {
		process.argv = args;
		process.exitCode = code;
		vi.restoreAllMocks();
	}
}

it('checks all active projects from outside any checkout and isolates missing ones in text and JSON', async () => {
	await using box = await createSandbox();
	const a = await createProjectPair(box, 'one');
	const b = await createProjectPair(box, 'two');
	await registerProjects(box, ['one', 'two', 'unavailable']);
	await writeFile(path.join(a.library, '.env'), 'private bytes');
	await writeFile(path.join(b.library, '.env'), 'local');
	await writeFile(path.join(b.project, '.env'), 'local');
	await writeFile(path.join(b.library, 'other'), 'other hidden bytes');
	const options = box.options(box.root);
	const json = await status(options, '--json', '--changed', '--check', '--all-projects', '--path', '.env');
	expect(json).toMatchObject({code: 3, stderr: ''});
	expect(JSON.parse(json.stdout)).toMatchObject({
		projects: [
			{
				project: 'one',
				profile: 'Shared',
				files: [{file: '.env', condition: 'missing', scope: 'shared'}],
				counts: {same: 0, missing: 1},
			},
			{project: 'two', files: [], counts: {same: 0, missing: 0}},
			{project: 'unavailable', unavailable: true},
		],
	});
	expect(json.stdout).not.toMatch(/private bytes|other|profileId/);
	const summary = await status(options, '--summary', '--all-projects', '--full');
	expect(summary).toMatchObject({code: 0, stderr: ''});
	expect(summary.stdout).toMatch(/one.*two.*unavailable.*Unavailable/s);
	expect(summary.stdout).not.toMatch(/\.env|private bytes|other/);
	await registerProjects(box, ['two']);
	expect((await status(options, '--all-projects', '--path', '.env', '--check')).code).toBe(0);
	await registerProjects(box, []);
	const empty = await status(options, '--json', '--all-projects', '--check');
	expect(empty.code).toBe(0);
	expect(JSON.parse(empty.stdout)).toEqual({projects: []});
});

it('selects saved files and whole folders from the project root once, including missing files', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	const child = await createProjectPair(box, 'project/config/child');
	await registerProjects(box, ['project', 'project/config/child']);
	const cwd = path.join(project, 'subfolder');
	await mkdir(cwd);
	await mkdir(path.join(library, 'config', 'nested'));
	await writeFile(path.join(child.library, 'hidden'), 'nested project');
	await writeFile(path.join(library, 'config', 'nested', 'file'), 'only saved');
	await writeFile(path.join(library, 'config', '.env'), 'saved');
	await writeFile(path.join(project, 'config', '.env'), 'local');
	await writeFile(path.join(library, 'config.old'), 'sibling');
	for (const root of [project, library]) await writeFile(path.join(root, '-name'), 'matching');
	await writeFile(path.join(project, 'config', 'not-saved'), 'new');
	const options = box.options(cwd);
	const query = ['--path', 'config/nested/file', '--path', './config/', '--path=-name', '--path', 'config'];
	const json = await status(options, '--json', '--check', ...query);
	expect(json).toMatchObject({code: 3, stderr: ''});
	expect(JSON.parse(json.stdout)).toEqual({
		profile: 'Shared',
		counts: {same: 1, different: 1, missing: 1, tracked: 0, blocked: 0, unchecked: 0},
		files: [
			{file: '-name', condition: 'same', scope: 'shared'},
			{file: 'config/.env', condition: 'different', scope: 'shared'},
			{file: 'config/nested/file', condition: 'missing', scope: 'shared'},
		],
	});
	const list = new FakeUi();
	const expected = ['-name', 'config/.env', 'config/nested/file'];
	expect(await listWorkflow(list, options, ['config/nested', 'config', '-name', 'config'])).toEqual(expected);
	expect(list.messages.map(item => item.message)).toEqual(expected);
	const changes = await status(options, '--path', 'config/nested', '--changed', '--json');
	expect(changes.code).toBe(0);
	expect(JSON.parse(changes.stdout)).toMatchObject({
		counts: {same: 0, different: 0, missing: 1},
		files: [{file: 'config/nested/file', condition: 'missing'}],
	});
	const summary = await status(options, '--path', 'config', '--summary');
	expect(summary.stdout).toContain('2 saved files selected');
	expect(summary.stdout).toContain('Push and pull still review the whole project');
	expect(summary.stdout).not.toMatch(/\.env|config|hidden/u);
	const match = await status(options, '--path=-name', '--changed', '--check');
	expect(match.code).toBe(0);
	expect(match.stdout).toMatch(/1 saved file.*1 in sync/u);
	const empty = await status(options, '--path', 'Config', '--path', 'config/*', '--check');
	expect(empty.code).toBe(0);
	expect(empty.stdout).toContain('No saved files match');
	expect(empty.stdout).not.toMatch(/repo-lib add|config.old|hidden/u);
	const none = new FakeUi();
	expect(await listWorkflow(none, options, ['config/child'])).toEqual([]);
	expect(none.messages).toEqual([{kind: 'info', message: expect.stringContaining('No saved files match')}]);
	expect(await listWorkflow(new FakeUi(), options, ['.'])).toEqual([
		'-name',
		'config.old',
		'config/.env',
		'config/nested/file',
	]);
});

it('keeps previews inside the captured selection and rejects stale snapshots after another check', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	for (const file of ['included', 'other']) await writeFile(path.join(library, file), 'saved ' + file);
	const options = box.options(project);
	const check = (file: string) => inspectProjectWorkflow(new FakeUi(), options, false, {paths: [file]});
	const first = await check('included');
	const second = await check('other');
	expect(first.profile.shared).toEqual(['included']);
	const {signal} = new AbortController();
	await expect(first.read('other', signal)).rejects.toThrow(/outside the current review/u);
	await expect(second.read('included', signal)).rejects.toThrow(/outside the current review/u);
	await expect(first.read('included', signal)).resolves.toMatchObject({after: 'saved included'});
	await writeFile(path.join(library, 'included'), 'replacement');
	await expect(first.read('included', signal)).rejects.toThrow(/changed/u);
	await expect(second.read('other', signal)).resolves.toMatchObject({after: 'saved other'});
});

it('summarizes linked directions and keeps matching rows out of the changed breakdown', () => {
	const rows: StoredFile[] = [
		{file: 'file-a', condition: 'same', linked: true},
		{file: 'file-b', condition: 'same', linked: true, linkChange: 'match'},
		{file: 'file-c', condition: 'missing', linked: true, linkChange: 'incoming'},
		{file: 'file-d', condition: 'different', linked: true, linkChange: 'incoming'},
		{file: 'file-e', condition: 'different', linked: true, linkChange: 'conflict'},
		{file: 'file-f', condition: 'different', linked: true, linkChange: 'unknown'},
		{file: 'file-g', condition: 'unchecked', linked: true},
	];
	const summarize = (files: StoredFile[], changed = false) => {
		const ui = new FakeUi();
		showStatus(ui, files, {current: 'Shared', overrides: []}, {summary: true, linked: true, changed});
		return ui.messages.map(row => row.message).join('\n');
	};
	const complete = summarize(rows);
	expect(complete).toContain('Matching copies (1)');
	const changed = summarize(rows, true);
	expect(changed).toContain('Linked across worktrees (5)');
	expect(changed).not.toContain('Matching copies');
	for (const text of [complete, changed]) {
		expect(text).toContain('7 linked files · 2 in sync');
		expect(text).toContain('Incoming (2)');
		expect(text).toContain('Both changed (1)');
		expect(text).toContain('No previous match (1)');
		expect(text).toContain('Repeat this check with --full');
		expect(text).not.toMatch(/file-[a-g]/u);
	}
	expect(summarize(rows.slice(0, 1))).toBe('Base profile · 1 linked file · 1 in sync');
});

it.each([false, true])('recommends only single-file sync for a scoped linked restore (summary %s)', summary => {
	const ui = new FakeUi();
	showStatus(
		ui,
		[{file: 'wanted', condition: 'missing', linked: true, linkChange: 'incoming'}],
		{current: 'Shared', overrides: []},
		{linked: true, paths: ['wanted'], summary},
	);
	const text = ui.messages.map(row => row.message).join('\n');
	expect(text).toContain('repo-lib vault sync <file>');
	expect(text).not.toMatch(/repo-lib vault sync(?! <file>)/u);
	expect(text).toContain('Git stays unchanged');
	if (summary) expect(text).not.toContain('wanted');
});

it('filters the JSON inventory, reports incomplete checks, and distinguishes nothing changed from no saved files', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	for (const dir of [project, library]) {
		await writeFile(path.join(dir, 'same'), 'same payload');
		await writeFile(path.join(dir, 'large'), '');
		await truncate(path.join(dir, 'large'), 32 * 1024 * 1024 + 1);
	}
	const changed = await status(options, '--changed', '--json', '--check');
	expect(changed).toMatchObject({code: 3, stderr: ''});
	expect(JSON.parse(changed.stdout)).toEqual({
		profile: 'Shared',
		counts: {same: 0, different: 0, missing: 0, tracked: 0, blocked: 0, unchecked: 1},
		files: [{file: 'large', scope: 'shared', condition: 'unchecked'}],
	});
	const failed = await status({...options, flushError: new Error('closed output')}, '--check', '--json');
	expect(failed.code).toBe(1);
	expect(failed.stderr).toContain('closed output');
	const all = await status(options, '--full', '--changed', '--check');
	expect(all.code).toBe(0);
	expect(all.stdout).toMatch(/2 saved files.*in sync/u);
	expect(all.stdout).not.toMatch(/repo-lib add|No saved files|same payload/u);
	await writeFile(path.join(library, 'only here'), 'private');
	const missing = await status(options, '--full', '--check');
	expect(missing.code).toBe(3);
	expect(missing.stdout).toContain('"only here"');
	const empty = await status(options, '--linked', '--changed', '--check');
	expect(empty.code).toBe(0);
	expect(empty.stdout).toContain('No linked files');
	expect(empty.stdout).not.toContain('only here');
});

it('limits the read budget to linked files and never discloses private names in a linked report', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'project');
	await initRepository(project);
	const vaultKeys = new VaultKeyring();
	const options = {...box.options(project), env: {}, vaultKeys};
	const ui = Object.assign(new FakeUi({text: [box.library, box.worktree], confirm: [true, true, true, true]}), {
		vaultKeys,
		secret: async () => 'synthetic test passphrase',
	});
	try {
		await initWorkflow(ui, options);
		await writeFile(path.join(project, 'a-private'), '');
		await truncate(path.join(project, 'a-private'), 32 * 1024 * 1024);
		await writeFile(path.join(project, 'z-linked'), 'secret value');
		await addWorkflow(ui, ['a-private', 'z-linked'], options);
		await vaultWorkflow(ui, {action: 'share', file: 'z-linked'}, options);
		const before = await readFile(box.configPath);
		const ordinary = await status(options, '--json');
		expect(JSON.parse(ordinary.stdout)).toMatchObject({counts: {same: 1, unchecked: 1}});
		const targeted = await status(options, '--json', '--path', 'z-linked', '--check');
		expect(targeted).toMatchObject({code: 0, stderr: ''});
		expect(JSON.parse(targeted.stdout)).toMatchObject({
			counts: {same: 1, unchecked: 0},
			files: [{file: 'z-linked', condition: 'same'}],
		});
		const excluded = await status(options, '--linked', '--path', 'a-private', '--summary', '--check');
		expect(excluded.code).toBe(0);
		expect(excluded.stdout).toContain('No linked files match');
		expect(excluded.stdout).not.toContain('z-linked');
		const batch = await status(options, '--all-projects', '--linked', '--check', '--json');
		expect(batch).toMatchObject({code: 0, stderr: ''});
		expect(JSON.parse(batch.stdout)).toMatchObject({
			projects: [{files: [{file: 'z-linked', linked: true, condition: 'same'}]}],
		});
		expect(batch.stdout).not.toMatch(/a-private|secret value/);
		const linked = await status(options, '--linked', '--check', '--json');
		expect(linked).toMatchObject({code: 0, stderr: ''});
		expect(JSON.parse(linked.stdout)).toMatchObject({
			counts: {same: 1, unchecked: 0},
			files: [{file: 'z-linked', condition: 'same', linked: true}],
		});
		const matches = await status(options, '--linked', '--changed');
		expect(matches.stdout).toMatch(/1 linked file.*in sync/u);
		await writeFile(path.join(project, 'z-linked'), 'local update');
		const changed = await status(options, '--linked', '--changed', '--check');
		expect(changed.code).toBe(3);
		expect(changed.stdout.match(/"z-linked"/gu)).toHaveLength(1);
		expect(changed.stdout).toMatch(/Local edit/u);
		expect(changed.stdout).toContain('repo-lib vault sync');
		const summary = await status(options, '--summary', '--changed', '--linked', '--check', '--path', 'z-linked');
		expect(summary).toMatchObject({code: 3, stderr: ''});
		expect(summary.stdout).toContain('Local edit (1)');
		expect(summary.stdout).toContain('repo-lib vault sync');
		expect(summary.stdout).not.toContain('z-linked');
		const json = await status(options, '--linked', '--changed', '--full', '--check', '--json');
		expect(json).toMatchObject({code: 3, stderr: ''});
		expect(JSON.parse(json.stdout)).toMatchObject({
			counts: {same: 0, different: 1},
			files: [{file: 'z-linked', linked: true, linkChange: 'local'}],
		});
		for (const result of [linked, targeted, excluded, matches, changed, summary, json])
			expect(result.stdout + result.stderr).not.toMatch(
				/a-private|synthetic test|secret value|local update|[a-f0-9]{64}/u,
			);
		expect(await readFile(box.configPath)).toEqual(before);
	} finally {
		vaultKeys.clear();
	}
});

it('reports a blocked profile without disclosing a private path in linked, summary or scoped reports', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'project');
	await initRepository(project);
	const vaultKeys = new VaultKeyring();
	const options = {...box.options(project), env: {}, vaultKeys};
	const ui = Object.assign(new FakeUi({text: [box.library, box.worktree], confirm: Array<boolean>(9).fill(true)}), {
		vaultKeys,
		secret: async () => 'synthetic test passphrase',
		reviewSync: async () => true,
	});
	try {
		await initWorkflow(ui, options);
		await writeFile(path.join(project, 'linked'), 'payload');
		await addWorkflow(ui, ['linked'], options);
		await vaultWorkflow(ui, {action: 'share', file: 'linked'}, options);
		await profileWorkflow(ui, {action: 'create', name: 'Local'}, options);
		const nested = path.join(project, 'private-folder');
		await mkdir(nested);
		await writeFile(path.join(nested, 'private-name'), 'override');
		await addWorkflow(ui, ['private-folder/private-name'], options);
		await initRepository(nested);
		const report = await status(options, '--linked', '--json', '--check');
		expect(report).toMatchObject({code: 1, stdout: ''});
		expect(await status(options, '--linked', '--path', 'linked', '--json', '--check')).toEqual(report);
		const linkedError = 'Cannot safely check linked files. Check the active profile storage and project boundaries.';
		expect(report.stderr).toContain(linkedError);
		expect(report.stderr).not.toMatch(/private-folder|private-name|override|payload/);
		const linkedSummary = await status(options, '--linked', '--summary', '--path', 'linked', '--check');
		expect(linkedSummary.code).toBe(1);
		expect(linkedSummary.stdout + linkedSummary.stderr).toContain(linkedError);
		expect(linkedSummary.stdout + linkedSummary.stderr).not.toMatch(/private-folder|private-name|override|payload/);
		for (const flags of [
			['--summary', '--path', 'wanted'],
			['--summary'],
			['--path', 'linked'],
			['--path', 'linked', '--json'],
		]) {
			const result = await status(options, '--check', ...flags);
			expect(result.code).toBe(1);
			if (flags.includes('--json')) expect(result.stdout).toBe('');
			const message = result.stdout + result.stderr;
			expect(message).not.toMatch(/private-folder|private-name|override|payload/);
			expect(message).toMatch(/profile storage and project boundaries/u);
		}
		await expect(listWorkflow(ui, options, ['wanted'])).rejects.toThrow(
			/^Cannot safely check saved files\. Check the active profile storage and project boundaries\.$/u,
		);
		await expect(listWorkflow(ui, options)).rejects.toThrow(/private-folder/u);
		const detailed = await status(options, '--json', '--check');
		expect(detailed).toMatchObject({code: 1, stdout: ''});
		expect(detailed.stderr).toContain('private-folder');
	} finally {
		vaultKeys.clear();
	}
});

it('preserves cancellation during the inventory of a summary or filtered list', async () => {
	await using box = await createSandbox();
	const {project} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	const controller = new AbortController();
	const ui = new FakeUi({signal: controller.signal});
	const cancelled = new CancelledError();
	using inventory = vi.spyOn(profiles, 'inventory');
	inventory.mockRejectedValueOnce(cancelled);
	await expect(inspectProjectWorkflow(ui, options, false, {summary: true})).rejects.toBe(cancelled);
	inventory.mockImplementationOnce(async () => {
		controller.abort(cancelled);
		throw new Error('private path');
	});
	await expect(listWorkflow(ui, options, ['wanted'])).rejects.toBe(cancelled);
	expect(ui.messages).toEqual([]);
});

it('reports all conditions from a subdirectory without adopting files, changing the index or revealing contents', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	const child = await createProjectPair(box, 'project/child');
	await registerProjects(box, ['project', 'project/child']);
	const subdirectory = path.join(project, 'subdir');
	await mkdir(subdirectory);
	await writeFile(path.join(child.library, 'child-only'), 'child');
	await writeFile(path.join(project, 'not-saved'), 'new');
	await writeFile(path.join(project, '.gitignore'), '.env\n');
	await writeFile(path.join(library, 'remote-repo.txt'), 'https://example.invalid/repo.git\n');
	for (const file of ['.env', 'blocked', 'gone', 'huge', 'same', 'staged']) {
		await writeFile(path.join(library, file), 'private version');
	}
	await writeFile(path.join(project, '.env'), 'another version');
	await mkdir(path.join(project, 'blocked'));
	await writeFile(path.join(project, 'same'), 'private version');
	await writeFile(path.join(project, 'staged'), 'tracked version');
	await git(project, 'add', '--', 'staged');
	await writeFile(path.join(project, 'huge'), 'private version');
	for (const root of [project, library]) await truncate(path.join(root, 'huge'), 32 * 1024 * 1024 + 1);
	const index = path.join(project, '.git', 'index');
	const before = await readFile(index);
	const options = box.options(subdirectory);
	const text = await status(options);
	expect(text.code).toBe(0);
	expect(text.stderr).toBe('');
	expect(text.stdout).toMatch(/Shared[\s\S]*6 saved files/u);
	for (const name of ['.env', 'blocked', 'gone', 'huge', 'staged']) expect(text.stdout).toContain(JSON.stringify(name));
	expect(text.stdout).toContain('repo-lib status --full');
	expect(text.stdout).not.toMatch(/"same"|not-saved|child-only|example\.invalid|(?:private|another|tracked) version/u);
	expect(text.stdout).not.toContain('\u001B');

	const summary = await status(options, '--summary', '--check');
	expect(summary).toMatchObject({code: 3, stderr: ''});
	expect(summary.stdout).toMatch(/6 saved files.*1 in sync/u);
	for (const label of ['Different', 'Library only', 'Git tracked', 'Unavailable', 'Not checked'])
		expect(summary.stdout).toContain(label + ' (1)');
	expect(summary.stdout).toContain('Repeat this check with --full');
	expect(summary.stdout).not.toMatch(/\.env|blocked|gone|huge|staged|child-only|version|example\.invalid/u);
	const invalid = await status(options, '--path', '../private', '--json');
	expect(invalid).toMatchObject({code: 2, stdout: ''});
	expect(invalid.stderr).not.toContain('../private');

	const json = await status(options, '--json');
	expect(json.code).toBe(0);
	expect(json.stderr).toBe('');
	expect(json.stdout.trim().split('\n')).toHaveLength(1);
	expect(JSON.parse(json.stdout)).toEqual({
		profile: 'Shared',
		counts: {same: 1, different: 1, missing: 1, tracked: 1, blocked: 1, unchecked: 1},
		files: [
			{file: '.env', condition: 'different', scope: 'shared'},
			{file: 'blocked', condition: 'blocked', scope: 'shared'},
			{file: 'gone', condition: 'missing', scope: 'shared'},
			{file: 'huge', condition: 'unchecked', scope: 'shared'},
			{file: 'same', condition: 'same', scope: 'shared'},
			{file: 'staged', condition: 'tracked', scope: 'shared'},
		],
	});
	const full = await status(options, '--full', '--json');
	expect(JSON.parse(full.stdout)).toMatchObject({counts: {same: 2, unchecked: 0}});
	expect(await readFile(index)).toEqual(before);
	expect(await readFile(path.join(library, 'staged'), 'utf8')).toBe('private version');
	expect(await readFile(path.join(project, '.env'), 'utf8')).toBe('another version');
	expect(await readdir(library)).not.toContain('not-saved');
	expect(await readdir(project)).not.toContain('gone');
});

it('distinguishes active overrides from inherited files without exposing unrelated profile names or IDs', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	await writeFile(path.join(library, '.env'), 'shared');
	await writeFile(path.join(library, 'other'), 'inherited');
	const ui = Object.assign(new FakeUi({confirm: [true, true, true, true]}), {reviewSync: async () => true});
	await profileWorkflow(ui, {action: 'create', name: 'Development'}, options);
	await profileWorkflow(ui, {action: 'create', name: 'Hidden'}, options);
	const config = await loadConfig(options);
	const active = config.profiles!.find(profile => profile.active)!;
	await writeFile(path.join(profiles.profileRoot(config, active), '.env'), 'override');
	await writeFile(path.join(project, '.env'), 'override');
	const json = await status(options, '--json');
	expect(JSON.parse(json.stdout)).toMatchObject({
		profile: 'Development',
		files: [
			{file: '.env', condition: 'same', scope: 'profile'},
			{file: 'other', condition: 'missing', scope: 'shared'},
		],
	});
	expect(json.stdout).not.toContain(active.id);
	expect(json.stdout).not.toContain('Hidden');
	const one = await status(options, '--json', '--path', '.env', '--check');
	expect(one.code).toBe(0);
	expect(JSON.parse(one.stdout)).toMatchObject({
		profile: 'Development',
		counts: {same: 1, missing: 0},
		files: [{file: '.env', condition: 'same', scope: 'profile'}],
	});
	await writeFile(path.join(project, '.env'), 'changed');
	const result = await status(options);
	expect(result.stdout).toMatch(/Development[\s\S]+\.env[\s\S]+Shared/iu);
	expect(result.stdout).not.toContain('Hidden');
});

it('distinguishes an empty inventory from a matching one and escapes unusual names without corrupting JSON', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	expect((await status(options)).stdout).toMatch(/No saved files[\s\S]+repo-lib add/u);
	const file = 'first\u202esecond\u2028third';
	await writeFile(path.join(library, file), 'private');
	const text = await status(options);
	expect(text.stdout).not.toContain('\u202e');
	expect(text.stdout).not.toContain('\u2028');
	expect(text.stdout).toMatch(/first.*second.*third/u);
	const json = await status(options, '--json');
	expect(json.stdout).not.toContain('\u202e');
	expect(json.stdout).not.toContain('\u2028');
	expect(JSON.parse(json.stdout)).toMatchObject({files: [{file, condition: 'missing'}]});
	await writeFile(path.join(project, file), 'private');
	expect((await status(options)).stdout).toMatch(/in sync/iu);
});

it('does not register a project on failure and keeps JSON stdout empty', async () => {
	await using box = await createSandbox();
	const {project} = await createProjectPair(box);
	await registerProjects(box, []);
	const before = await readFile(box.configPath);
	const result = await status(box.options(project), '--json');
	expect(await status(box.options(project), '--check', '--json')).toEqual(result);
	expect(result.code).toBe(1);
	expect(result.stdout).toBe('');
	expect(result.stderr).toMatch(/not registered/u);
	expect(await readFile(box.configPath)).toEqual(before);
});

it('checks only the active workspace even when another project has the same relative name', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	await writeFile(path.join(library, 'personal-only'), 'first workspace');
	const otherWorktree = path.join(box.root, 'other worktree');
	const otherLibrary = path.join(box.root, 'other library');
	const otherProject = path.join(otherWorktree, 'project');
	await initRepository(otherProject);
	await workspaceWorkflow(
		new FakeUi({text: [otherLibrary, otherWorktree], select: ['existing'], confirm: [true, true]}),
		{action: 'add', name: 'Second'},
		box,
	);
	await writeFile(path.join(otherLibrary, 'project', 'work-only'), 'second workspace');
	const inactive = await status(box.options(project), '--json');
	expect(inactive).toMatchObject({code: 1, stdout: ''});
	expect(inactive.stderr).toContain('outside the configured worktree');
	const selected = await status(box.options(otherProject), '--json');
	expect(JSON.parse(selected.stdout)).toMatchObject({files: [{file: 'work-only'}]});
	await workspaceWorkflow(new FakeUi(), {action: 'switch', target: 'Default'}, box);
	const previous = await status(box.options(project), '--json');
	expect(JSON.parse(previous.stdout)).toMatchObject({files: [{file: 'personal-only'}]});
});
