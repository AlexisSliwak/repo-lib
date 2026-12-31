import {createHash} from 'node:crypto';
import path from 'node:path';
import {readFile, writeFile, mkdir, rename, link} from 'node:fs/promises';
import {it, expect, vi} from 'vitest';
import * as atomic from '../src/core/atomic-file.js';
import {createSandbox, linkDirectory} from './helpers.js';
import {checkPreferences, defaults, resumeProject, reviewFor, shortcutFor} from '../desktop/preferences.js';
import {DesktopStore, diagnosticText, draftScope, windowFrame, workspaceWithKeys} from '../desktop/state.js';

const config = {
	schemaVersion: 1 as const,
	worktreeRoot: '/work',
	libraryRoot: '/local',
	projects: ['private/client', 'other'],
};
const current = workspaceWithKeys(config);
const session = {
	workspace: current.key,
	view: 'project' as const,
	project: current.projectKeys[0]!,
	descending: true,
	page: 2,
};

it('records verified backup times per workspace without paths and preserves them after reopening', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.load();
	const other = workspaceWithKeys({...config, libraryRoot: '/another'});
	expect(store.lastBackup(current.key)).toBeUndefined();
	await store.recordBackup(current.key);
	expect(store.lastBackup(other.key)).toBeUndefined();
	const again = new DesktopStore(box.root, box);
	await again.load();
	expect(again.lastBackup(current.key)).toBeGreaterThan(0);
	expect(again.lastBackup(current.key)).toBe(store.lastBackup(current.key));
	expect(await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8')).not.toMatch(
		/private|client|another|local/,
	);
});

it('exposes only summaries of inactive workspaces and distinguishes registries from profile upgrades', () => {
	const profile = {
		id: '165b1efe-23b9-42ab-a938-4d591d96b18f',
		project: 'private-team-name',
		name: 'Private profile',
		active: true,
		archived: false,
	};
	const work = {
		schemaVersion: 2 as const,
		worktreeRoot: '/team',
		libraryRoot: '/team-files',
		projects: [profile.project],
		profiles: [profile],
	};
	const personal = {name: 'Personal', config, archived: false};
	const file = {format: 'repo-lib-workspaces-1' as const, active: personal.name, workspaces: [personal]};
	expect(current).toMatchObject({name: 'Default', multiWorkspace: false, usesProfiles: false});
	expect(workspaceWithKeys(file)).toMatchObject({name: 'Personal', multiWorkspace: true, usesProfiles: false});
	const saved = workspaceWithKeys(
		{...file, workspaces: [personal, {name: 'Work', config: work, archived: true}]},
		current,
	);
	expect(saved.key).toBe(current.key);
	expect(saved.projectKeys).toEqual(current.projectKeys);
	expect(saved.usesProfiles).toBe(false);
	expect(saved.workspaces).toMatchObject([
		{name: 'Personal', active: true, projectCount: 2},
		{name: 'Work', active: false, archived: true, projectCount: 1},
	]);
	expect(JSON.stringify(saved)).not.toMatch(/private-team-name|Private profile|165b1efe/);
	expect(workspaceWithKeys(work)).toMatchObject({multiWorkspace: false, usesProfiles: true});
	const switched = workspaceWithKeys(
		{...file, active: 'Work', workspaces: [personal, {name: 'Work', config: work, archived: false}]},
		saved,
	);
	expect(switched).toMatchObject({multiWorkspace: true, usesProfiles: true, activeProfiles: [profile.name]});
	expect(resumeProject(switched, session)).toBeUndefined();
});

it('retains the original keys on reload, updates profiles and follows names through reorders', () => {
	const savedKey = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
	const workspace = savedKey(config.libraryRoot, config.worktreeRoot);
	const again = workspaceWithKeys(structuredClone(config), current);
	expect(again.key).toBe(workspace);
	expect(again.projectKeys).toBe(current.projectKeys);
	expect(again.projectKeys).toEqual(config.projects.map(id => savedKey(workspace, id)));
	const profiled = workspaceWithKeys(
		{
			...config,
			schemaVersion: 2,
			profiles: [
				{id: '165b1efe-23b9-42ab-a938-4d591d96b18f', project: 'other', name: 'New', archived: false, active: true},
			],
		},
		again,
	);
	expect(profiled.activeProfiles).toEqual(['Shared', 'New']);
	expect(profiled.projectKeys).toBe(again.projectKeys);
	expect(profiled.activeProfileKeys[0]).toBe('');
	expect(profiled.activeProfileKeys[1]).toBe(savedKey('165b1efe-23b9-42ab-a938-4d591d96b18f'));
	const replacement = workspaceWithKeys(
		{
			...config,
			schemaVersion: 2,
			profiles: [
				{id: '22222222-2222-4222-8222-222222222222', project: 'other', name: 'New', archived: false, active: true},
			],
		},
		profiled,
	);
	expect(replacement.activeProfiles).toEqual(profiled.activeProfiles);
	expect(replacement.activeProfileKeys[1]).not.toBe(profiled.activeProfileKeys[1]);
	expect(JSON.stringify(replacement)).not.toContain('22222222-2222-4222-8222-222222222222');
	const reordered = workspaceWithKeys({...config, projects: [...config.projects].reverse()}, profiled);
	expect(reordered.projectKeys).toEqual([...again.projectKeys].reverse());
	expect(resumeProject(reordered, session)?.project).toBe('private/client');
	for (const other of [{libraryRoot: '/new-library'}, {worktreeRoot: '/new-worktree'}]) {
		const switched = workspaceWithKeys({...config, ...other}, again);
		expect(switched.projectKeys[0]).not.toBe(session.project);
		expect(resumeProject(switched, session)).toBeUndefined();
	}
});

it('keeps sessions, project keys and workspace drafts bound to the same vault and member', () => {
	const vault = {id: 'a'.repeat(32), member: '1'.repeat(32)};
	const replacement = '2'.repeat(32);
	const local = {
		name: 'Local',
		archived: false,
		config: {...config, worktreeRoot: '/elsewhere', libraryRoot: '/other'},
	};
	const file = (binding: typeof vault, active = 'Linked') => ({
		format: 'repo-lib-vaults-1' as const,
		active,
		workspaces: [local, {name: 'Linked', archived: false, config: {...config, vault: binding}}],
	});
	const linked = workspaceWithKeys(file(vault), current);
	expect(linked).toMatchObject({vaultRegistry: true, multiWorkspace: true, vault});
	expect(linked.key).not.toBe(current.key);
	expect(workspaceWithKeys(file({...vault}), linked).projectKeys).toBe(linked.projectKeys);
	const stored = {...session, workspace: linked.key, project: linked.projectKeys[0]!};
	expect(resumeProject(linked, stored)?.project).toBe(config.projects[0]);
	const rename = {command: 'workspace' as const, request: {workspace: 'rename' as const, target: 'Linked'}};
	const plain = workspaceWithKeys(file(vault, 'Local'));
	expect(plain.vaultRegistry).toBe(true);
	expect(plain.vault).toBeUndefined();
	expect(plain.key).toBe(workspaceWithKeys(local.config).key);
	const originalScope = draftScope(plain, rename);
	expect(originalScope).toBe(linked.key);
	for (const binding of [
		{...vault, member: replacement},
		{...vault, id: replacement},
	]) {
		const changed = workspaceWithKeys(file(binding), linked);
		expect(changed.key).not.toBe(linked.key);
		expect(changed.projectKeys[0]).not.toBe(linked.projectKeys[0]);
		expect(resumeProject(changed, stored)).toBeUndefined();
		expect(draftScope(workspaceWithKeys(file(binding, 'Local')), rename)).not.toBe(originalScope);
	}
});

it('starts on Stable, migrates old review defaults once, persists overrides and isolates identically named projects', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.load();
	expect(store.preferences).toMatchObject({channel: 'Stable', automaticChecks: false, notifications: true});
	await store.migrate('Split', 'none');
	const prefs = structuredClone(store.preferences);
	prefs.overrides[session.project] = {selectAll: true};
	prefs.channel = 'Nightly';
	prefs.automaticChecks = true;
	prefs.notifications = false;
	prefs.shortcuts.find = 'Mod+G';
	await store.setPreferences(prefs);
	await store.saveSession(session, current);
	const frame = {x: -1400, y: 40, width: 1040, height: 686, maximized: true};
	await store.frameChanged(frame);
	const again = new DesktopStore(box.root, box);
	await again.load();
	await again.migrate('Unified', 'all');
	expect(again.preferences).toEqual(prefs);
	expect(again.frame).toEqual(frame);
	expect(reviewFor(again.preferences, session.project)).toEqual({layout: 'Split', selectAll: true});
	expect(reviewFor(again.preferences, current.projectKeys[1])).toEqual({layout: 'Split', selectAll: false});
	const other = workspaceWithKeys({...config, libraryRoot: '/alternate'});
	expect(reviewFor(again.preferences, other.projectKeys[0]).selectAll).toBe(false);
	expect(resumeProject(current, again.current.session)).toEqual({...session, project: 'private/client'});
	expect(resumeProject(other, again.current.session)).toBeUndefined();
	expect(resumeProject(workspaceWithKeys({...config, projects: ['other']}), again.current.session)).toBeUndefined();
	expect(shortcutFor('Mod+G', prefs)).toBe('find');
	expect(shortcutFor('/', prefs)).toBeUndefined();
	expect(shortcutFor('/', defaults())).toBe('find');
	expect(await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8')).not.toContain('private/client');
});

it('keeps independent notification settings, disables resume immediately and resets preferences without touching workspace data', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await writeFile(path.join(box.root, 'config.json'), 'unmodified');
	await store.setPreferences({...defaults(), channel: 'Nightly', notifications: false});
	expect(store.preferences.automaticChecks).toBe(false);
	await store.saveSession(session, current);
	await store.setPreferences({...store.preferences, restoreSession: false});
	await store.saveSession(session, current);
	expect(store.current.session).toBeNull();
	await store.setPreferences({...store.preferences, restoreSession: true, automaticChecks: true});
	await store.saveSession({...session, project: 'secret'}, current);
	expect(store.current.session).toBeNull();
	await store.reset();
	const reread = new DesktopStore(box.root, box);
	await reread.load();
	expect((await reread.migrate('Split', 'none')).preferences).toEqual(defaults());
	expect(await readFile(path.join(box.root, 'config.json'), 'utf8')).toBe('unmodified');
});

it('rejects duplicate shortcuts, reserved keys, unsafe scope keys and malformed settings', () => {
	for (const key of ['Mod+1', 'Mod+Q', 'a', 'Mod+Shift+V', 'Alt+F4', 'Mod+X', '']) {
		expect(() => checkPreferences({...defaults(), shortcuts: {...defaults().shortcuts, settings: key}})).toThrow();
	}
	for (const invalid of [
		{overrides: {'../project': {}}},
		{review: {layout: 'Split'}},
		{channel: 'Latest'},
		{automaticChecks: 1},
		{secret: 'no'},
	]) {
		expect(() => checkPreferences({...defaults(), ...invalid})).toThrow();
	}
});
it('persists only a mutating command until acknowledgement or its matching outcome', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, box);
	for (const command of ['list', 'compareAll', 'checkProject', 'repository'] as const) await store.begin(command);
	await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'});
	await store.begin('workspace');
	await store.begin('list');
	await store.note('renderer', 'failed');
	await store.note('push', 'completed');
	await store.reset();
	const restored = new DesktopStore(box.root, box);
	await restored.load();
	expect(restored.interrupted).toBe('workspace');
	expect(restored.current).not.toHaveProperty('interrupted');
	expect(restored.current.session).toBeNull();
	await restored.acknowledge();
	expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('interrupted');
	for (const result of ['completed', 'cancelled', 'failed'] as const) {
		await restored.begin('pull');
		expect(JSON.parse(await readFile(file, 'utf8')).interrupted).toBe('pull');
		await restored.note('pull', result);
		expect(restored.interrupted).toBeUndefined();
		expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('interrupted');
	}
});

it('discards forged interruption data and never writes repository addresses as drafts', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, box);
	await store.migrate(null, null);
	const data = JSON.parse(await readFile(file, 'utf8'));
	const secret = 'https://user:password@example.invalid/work?token=secret';
	for (const interrupted of ['repository', 'checkProject', secret, {command: 'pull', approved: true}]) {
		await writeFile(file, JSON.stringify({...data, interrupted, encryptedDraft: secret}));
		const restored = new DesktopStore(box.root, box);
		await restored.load();
		expect(restored.interrupted).toBeUndefined();
		expect(restored.encryptedDraft).toBeNull();
		await restored.saveDraft(secret);
		await restored.note('launch', 'completed');
		expect(await readFile(file, 'utf8')).not.toMatch(/password|approved|interrupted/);
	}
});

it('coalesces bursts and saves changes arriving after the first snapshot in one more replacement', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const replace = atomic.replaceFileAtomic;
	const frame = {x: 0, y: 1, width: 900, height: 600, maximized: false};
	using writes = vi.spyOn(atomic, 'replaceFileAtomic').mockImplementationOnce(async (destination, stage) => {
		await replace(destination, async temporary => {
			await stage(temporary);
			for (let x = 1; x <= 20; x++) void store.frameChanged({...frame, x});
			void store.note('renderer', 'failed');
			void store.saveDraft('dG9rZW4=');
		});
	});
	for (let x = -20; x < 0; x++) void store.frameChanged({...frame, x});
	void store.setPreferences({...defaults(), projectLayout: 'list', automaticChecks: true});
	void store.saveSession(session, current);
	// Shutdown can start while the first batch is still being staged.
	await store.flush();
	expect(writes).toHaveBeenCalledTimes(2);
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.frame).toEqual({...frame, x: 20});
	expect(next.current.session).toEqual(session);
	expect(next.current.askForUpdates).toBe(false);
	expect(next.preferences.projectLayout).toBe('list');
	expect(next.log.at(-1)?.action).toBe('renderer');
	expect(next.encryptedDraft).toBe('dG9rZW4=');
});

it('saves late changes after a cancelled removal without retaining mutable caller input', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.migrate(null, null);
	const frame = {x: 7, y: 1, width: 900, height: 600, maximized: false};
	const location = {...session};
	const removing = store.remove(async () => {
		void store.frameChanged(frame);
		void store.saveSession(location, current);
		frame.x = 42;
		location.project = 'private/entry';
		return false;
	});
	expect(await removing).toBe(false);
	await store.flush();
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.frame?.x).toBe(7);
	expect(next.current.session).toEqual(session);
	expect(await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8')).not.toContain('private/entry');
});

it('preserves an unreadable file until explicit reset, and never follows a substituted directory', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	await writeFile(file, 'damaged');
	const store = new DesktopStore(box.root, box);
	await store.load();
	await store.note('launch', 'completed');
	expect((await store.migrate(null, null)).warning).toMatch(/could not be read/);
	expect(await readFile(file, 'utf8')).toBe('damaged');
	expect((await store.reset()).warning).toBe('');
	const link = path.join(box.root, 'link');
	await mkdir(box.library);
	await linkDirectory(box.library, link);
	const unsafe = new DesktopStore(link, box);
	await unsafe.load();
	expect((await unsafe.reset()).warning).toMatch(/permissions/);
	await expect(readFile(path.join(box.library, 'repo-lib-desktop.json'))).rejects.toMatchObject({code: 'ENOENT'});
});
it('never initializes or resets over a workspace configuration at the preferences path', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, {configPath: file});
	await store.load();
	await store.migrate('Split', 'none');
	await store.note('launch', 'completed');
	await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'});
	await writeFile(file, 'workspace');
	expect((await store.reset()).warning).toMatch(/REPO_LIB_CONFIG/);
	expect(await readFile(file, 'utf8')).toBe('workspace');
});

it('protects configuration aliases that appear during removal approval', async () => {
	await using box = await createSandbox();
	const alias = path.join(box.root, 'alias');
	const file = path.join(box.worktree, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.worktree, {configPath: path.join(alias, path.basename(file))});
	await store.migrate(null, null);
	const before = await readFile(file);
	await expect(
		store.remove(async () => {
			await linkDirectory(box.worktree, alias);
			return true;
		}),
	).rejects.toThrow(/preserved/i);
	expect((await store.reset()).warning).toMatch(/REPO_LIB_CONFIG/);
	expect(await readFile(file)).toEqual(before);
});

it('retries the same draft after a failed save without leaking the error or discarding other state', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.saveSession(session, current);
	using writes = vi.spyOn(atomic, 'replaceFileAtomic').mockRejectedValueOnce(new Error('private details'));
	await store.saveDraft('dG9rZW4=');
	expect(store.current.warning).toMatch(/permissions/);
	expect(store.current.warning).not.toContain('private');
	await store.saveDraft('dG9rZW4=');
	expect(store.current.warning).toBe('');
	expect(writes).toHaveBeenCalledTimes(2);
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.current.session).toEqual(session);
	expect(next.encryptedDraft).toBe('dG9rZW4=');
});

it('keeps local state by default, deletes only the reviewed file and never recreates it during quit', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.load();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const sibling = path.join(box.root, 'unrelated.json');
	await writeFile(sibling, 'preserved');
	await store.migrate(null, null);
	const draft = Buffer.from('opaque').toString('base64');
	await store.saveDraft(draft);
	await store.note('launch', 'completed');
	const before = await readFile(file);
	expect(JSON.parse(before.toString()).encryptedDraft).toBe(draft);
	expect(await store.remove(async () => false)).toBe(false);
	expect(await readFile(file)).toEqual(before);
	const removing = store.remove(async () => true);
	const late = store.note('renderer', 'failed');
	expect(await removing).toBe(true);
	await late;
	await store.frameChanged({x: 0, y: 0, width: 1000, height: 800, maximized: false});
	await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readFile(sibling, 'utf8')).toBe('preserved');
});
it('protects replaced, linked, unreadable and configuration files from app-data removal', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, box);
	await store.load();
	await store.migrate(null, null);
	const original = path.join(box.root, 'original');
	await expect(
		store.remove(async () => {
			await rename(file, original);
			await writeFile(file, 'belongs to someone else');
			return true;
		}),
	).rejects.toThrow(/preserved/i);
	await store.note('launch', 'completed');
	expect(await readFile(file, 'utf8')).toBe('belongs to someone else');
	for (const other of [new DesktopStore(box.root, box), new DesktopStore(box.root, {configPath: file})]) {
		await other.load();
		await expect(other.remove(async () => true)).rejects.toThrow(/preserved/i);
	}
	await rename(file, path.join(box.root, 'unrelated'));
	await link(original, file);
	const linked = new DesktopStore(box.root, box);
	await linked.load();
	await expect(linked.remove(async () => true)).rejects.toThrow(/preserved/i);
	expect(await readFile(file)).toEqual(await readFile(original));
});
it('preserves unsupported state and unknown metadata during startup, reset and removal', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	await new DesktopStore(box.root, box).setPreferences(defaults());
	const original = JSON.parse(await readFile(file, 'utf8'));
	const confirm = vi.fn(async () => true);
	await expect(new DesktopStore(box.root, box).remove(confirm)).rejects.toThrow(/preserved/i);
	for (const extra of [
		{unrelated: 'keep'},
		{version: 2},
		{navigation: {...original.navigation, unrelated: 'keep'}},
		{updates: {...original.updates, token: 'private'}},
		{session: {...session, unrelated: 'keep'}},
		{frame: {x: 1, y: 2, width: 900, height: 600, maximized: false, unrelated: 'keep'}},
		{pendingInstall: {path: 'private'}},
	]) {
		const raw = JSON.stringify({...original, ...extra});
		await writeFile(file, raw);
		const store = new DesktopStore(box.root, box);
		await store.load();
		await store.note('launch', 'completed');
		await expect(store.remove(confirm)).rejects.toThrow(/preserved/i);
		await store.reset();
		expect(await readFile(file, 'utf8')).toBe(raw);
	}
	expect(confirm).not.toHaveBeenCalled();
});

it('refuses to adopt a file never loaded or substituted just after an atomic write', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const replace = atomic.replaceFileAtomic;
	using replacement = vi.spyOn(atomic, 'replaceFileAtomic').mockImplementationOnce(async (destination, stage) => {
		await replace(destination, stage);
		await rename(destination, path.join(box.root, 'original'));
		await writeFile(destination, 'unrelated');
	});
	const store = new DesktopStore(box.root, box);
	await store.load();
	await store.migrate(null, null);
	expect(replacement).toHaveBeenCalledOnce();
	for (const instance of [store, new DesktopStore(box.root, box)]) {
		await instance.note('launch', 'completed');
		await expect(instance.remove(async () => true)).rejects.toThrow(/preserved/i);
		expect(await readFile(file, 'utf8')).toBe('unrelated');
	}
});

it('rechecks Git boundaries before deleting local desktop data', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.worktree, box);
	await store.migrate(null, null);
	const file = path.join(box.worktree, 'repo-lib-desktop.json');
	const original = await readFile(file);
	await expect(
		store.remove(async () => {
			await mkdir(path.join(box.worktree, '.git'));
			return true;
		}),
	).rejects.toThrow(/preserved/i);
	const confirm = vi.fn(async () => true);
	await expect(store.remove(confirm)).rejects.toThrow(/preserved/i);
	expect(confirm).not.toHaveBeenCalled();
	expect(await readFile(file)).toEqual(original);
});

it('retains only bounded structured events and discards injected diagnostic text on read and copy', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.migrate(null, null);
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const data = JSON.parse(await readFile(file, 'utf8'));
	const entry = {at: 1, action: 'pull', result: 'failed'};
	const secret = 'https://user:secret@example.test/path?token=private';
	data.log = [
		...Array.from({length: 108}, () => entry),
		{...entry, action: secret},
		{...entry, raw: secret},
		{...entry, reason: secret},
	];
	await writeFile(file, JSON.stringify(data));
	const loaded = new DesktopStore(box.root, box);
	await loaded.load();
	expect(loaded.log).toHaveLength(100);
	expect(diagnosticText(loaded.log, '1.0.0')).not.toContain(secret);
	expect(diagnosticText(data.log, '1.0.0')).not.toContain('secret');
	await loaded.note('pull', 'failed', 'authentication');
	expect(diagnosticText(loaded.log, '1.0.0')).toContain('pull  failed  authentication');
	await loaded.note('discover', 'cancelled');
	expect(loaded.log).toHaveLength(100);
	expect(loaded.log.at(-1)?.action).toBe('discover');
	await loaded.clearLog();
	expect(JSON.parse(await readFile(file, 'utf8')).log).toEqual([]);
});

it('restores normal bounds on the most visible display, recovers missing displays and fits small work areas', () => {
	const left = {x: -1600, y: 0, width: 1600, height: 900};
	const primary = {x: 0, y: 30, width: 1920, height: 1050};
	const frame = {x: -1400, y: 40, width: 1040, height: 686, maximized: true};
	expect(windowFrame(frame, [primary, left])).toMatchObject({x: -1400, y: 40, width: 1040, height: 686});
	expect(windowFrame(frame, [primary])).toMatchObject({x: 440, y: 212, width: 1040, height: 686});
	expect(windowFrame({...frame, x: -100, y: -200, height: 1350}, [primary, left])).toMatchObject({
		x: 0,
		y: 30,
		height: 1050,
	});
	expect(windowFrame(null, [{x: 4, y: 10, width: 720, height: 480}])).toEqual({
		x: 4,
		y: 10,
		width: 720,
		height: 480,
		minWidth: 720,
		minHeight: 480,
	});
});

it('upgrades old bindings without taking over Quick switcher keys and persists appearance and pins by workspace hash', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, box);
	await store.setPreferences(defaults());
	const previous = JSON.parse(await readFile(file, 'utf8'));
	delete previous.navigation;
	previous.preferences.shortcuts.find = 'Mod+K';
	previous.preferences.shortcuts.activity = 'Mod+Shift+K';
	previous.preferences.channel = 'Nightly';
	await writeFile(file, JSON.stringify(previous));
	const upgraded = new DesktopStore(box.root, box);
	await upgraded.load();
	expect(upgraded.current.warning).toBe('');
	const prefs = structuredClone(upgraded.preferences);
	expect(prefs.theme).toBe('Dark');
	expect(prefs.channel).toBe('Nightly');
	expect(shortcutFor('Mod+K', prefs)).toBe('find');
	expect(shortcutFor('Mod+Shift+K', prefs)).toBe('activity');
	expect(shortcutFor(prefs.shortcuts.quick, prefs)).toBe('quick');
	prefs.pinned.push(session.project);
	prefs.theme = 'System';
	await upgraded.setPreferences(prefs);
	const saved = JSON.parse(await readFile(file, 'utf8'));
	expect(saved.preferences).toEqual(previous.preferences);
	expect(JSON.stringify(saved)).not.toContain('private/client');
	const reopened = new DesktopStore(box.root, box);
	await reopened.load();
	expect(reopened.preferences).toEqual(prefs);
	const another = workspaceWithKeys({...config, worktreeRoot: '/alternative'});
	expect(reopened.preferences.pinned).not.toContain(another.projectKeys[0]);
	expect((await reopened.reset()).preferences).toEqual(defaults());
});
it('keeps only a validated portable install receipt across a reset and restart, separate from diagnostics', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const receipt = {version: '1.0.0', directory: path.join(box.root, 'Repo Lib 1.0.0-X7KsrY'), stamp: 'a'.repeat(64)};
	await store.rememberInstallation({...receipt});
	await store.reset();
	const reopen = new DesktopStore(box.root, box);
	await reopen.load();
	expect(reopen.pendingInstall).toEqual(receipt);
	expect(diagnosticText(reopen.log, '0.3.0')).not.toContain(receipt.directory);
	for (const invalid of [{directory: '../app'}, {directory: box.root}, {version: '1.0.1'}, {stamp: 'bad'}]) {
		await reopen.rememberInstallation({...receipt, ...invalid});
		expect(reopen.pendingInstall).toBeNull();
	}
});
it('round-trips a bound update and refuses malformed target or package digests', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const receipt = {
		version: '1.2.3',
		directory: path.join(box.root, 'Repo Lib 1.2.3-X7KsrY'),
		stamp: 'a'.repeat(64),
		target: 'b'.repeat(64),
		packageDigest: 'c'.repeat(64),
	};
	await store.rememberInstallation(receipt);
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const saved = JSON.parse(await readFile(file, 'utf8'));
	const reopened = new DesktopStore(box.root, box);
	await reopened.load();
	expect(reopened.pendingInstall).toEqual(receipt);
	for (const invalid of [
		{target: false},
		{target: undefined},
		{target: 'b'.repeat(63)},
		{packageDigest: true},
		{packageDigest: 'not-a-digest'},
	]) {
		await writeFile(file, JSON.stringify({...saved, pendingInstall: {...receipt, ...invalid}}));
		const untrusted = new DesktopStore(box.root, box);
		await untrusted.load();
		expect(untrusted.pendingInstall).toBeNull();
	}
});

it('retains supported workspace compatibility on a postponed install and rejects unknown formats on disk', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const store = new DesktopStore(box.root, box);
	const receipt = {
		version: '1.2.3',
		directory: path.join(box.root, 'Repo Lib 1.2.3-X7KsrY'),
		stamp: 'a'.repeat(64),
		workspaceFormat: 'repo-lib-workspaces-1' as const,
	};
	const installation = {...receipt, item: 'private', executable: async () => 'secret'};
	await store.rememberInstallation(installation);
	await store.reset();
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.pendingInstall).toEqual(receipt);
	const data = JSON.parse(await readFile(file, 'utf8'));
	expect(data.pendingInstall).toEqual(receipt);
	await next.rememberInstallation(null);
	const cleared = new DesktopStore(box.root, box);
	await cleared.load();
	expect(cleared.pendingInstall).toBeNull();
	for (const workspaceFormat of [null, true, 'repo-lib-workspaces-2', '']) {
		await writeFile(file, JSON.stringify({...data, pendingInstall: {...receipt, workspaceFormat}}));
		const unsupported = new DesktopStore(box.root, box);
		await unsupported.load();
		expect(unsupported.pendingInstall).toBeNull();
	}
});

it('preserves both capabilities on a postponed vault update and refuses partial or malformed claims', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const receipt = {
		version: '1.2.3',
		directory: path.join(box.root, 'Repo Lib 1.2.3-X7KsrY'),
		stamp: 'a'.repeat(64),
		workspaceFormat: 'repo-lib-workspaces-1' as const,
		vaultFormat: 'repo-lib-vaults-1' as const,
	};
	const store = new DesktopStore(box.root, box);
	await store.rememberInstallation(receipt);
	await store.reset();
	const data = JSON.parse(await readFile(file, 'utf8'));
	expect(data.pendingInstall).toEqual(receipt);
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.pendingInstall).toEqual(receipt);
	for (const invalid of [
		{workspaceFormat: undefined},
		{vaultFormat: null},
		{vaultFormat: true},
		{vaultFormat: 'repo-lib-vaults-2'},
		{vaultFormat: ['repo-lib-vaults-1']},
	]) {
		await writeFile(file, JSON.stringify({...data, pendingInstall: {...receipt, ...invalid}}));
		const unsupported = new DesktopStore(box.root, box);
		await unsupported.load();
		expect(unsupported.pendingInstall).toBeNull();
	}
});

it('rejects readable pin names and repeated keys, sparse arrays and unknown appearance values', () => {
	const sparse: string[] = [];
	sparse.length = 1;
	for (const invalid of [
		{pinned: ['a/b']},
		{pinned: [session.project, session.project]},
		{pinned: sparse},
		{pinned: 'abc'},
		{theme: 'default'},
		{theme: null},
	]) {
		expect(() => checkPreferences({...defaults(), ...invalid})).toThrow();
	}
});

it.each([true, false])(
	'remembers the launch answer %s, download consent and desktop layout separately',
	async answer => {
		await using box = await createSandbox();
		const store = new DesktopStore(box.root, box);
		await store.load();
		expect(store.current.askForUpdates).toBe(true);
		expect(store.preferences.automaticDownloads).toBe(false);
		await store.setPreferences({...defaults(), projectLayout: 'list', sidebarHidden: true});
		expect(store.current.askForUpdates).toBe(true);
		await store.setPreferences({...store.preferences, automaticChecks: answer}, true);
		const next = new DesktopStore(box.root, box);
		await next.load();
		expect(next.current.askForUpdates).toBe(false);
		expect(next.preferences).toMatchObject({
			automaticChecks: answer,
			automaticDownloads: false,
			projectLayout: 'list',
			sidebarHidden: true,
		});
		await next.setPreferences({...next.preferences, automaticDownloads: true, notifications: false});
		const last = new DesktopStore(box.root, box);
		await last.load();
		expect(last.preferences).toMatchObject({automaticChecks: answer, automaticDownloads: true, notifications: false});
		expect((await last.reset()).askForUpdates).toBe(false);
		expect(last.preferences).toEqual(defaults());
	},
);

it('carries forward existing consent and loads pre-layout preferences without granting downloads', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	await store.setPreferences({...defaults(), automaticChecks: true});
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const data = JSON.parse(await readFile(file, 'utf8'));
	delete data.updates;
	delete data.askedAboutUpdates;
	delete data.navigation.sidebarHidden;
	delete data.navigation.projectLayout;
	await writeFile(file, JSON.stringify(data));
	const next = new DesktopStore(box.root, box);
	await next.load();
	expect(next.current).toMatchObject({
		askForUpdates: false,
		warning: '',
		preferences: {automaticChecks: true, automaticDownloads: false, projectLayout: 'grid', sidebarHidden: false},
	});
	for (const extra of [{sidebarHidden: 1}, {projectLayout: 'tiles'}, {automaticDownloads: 'yes'}])
		expect(() => checkPreferences({...defaults(), ...extra})).toThrow();
});
