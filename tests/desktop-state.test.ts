import path from 'node:path';
import {readFile, writeFile, mkdir, rename, link} from 'node:fs/promises';
import {it, expect} from 'vitest';
import {createSandbox, linkDirectory} from './helpers.js';
import {checkPreferences, defaults, resumeProject, reviewFor, shortcutFor} from '../desktop/preferences.js';
import {DesktopStore, diagnosticText, windowFrame, workspaceWithKeys} from '../desktop/state.js';

const current = workspaceWithKeys({
	worktreeRoot: '/work',
	libraryRoot: '/local',
	projects: ['private/client', 'other'],
});
const session = {
	workspace: current.key,
	view: 'project' as const,
	project: current.projectKeys[0]!,
	descending: true,
	page: 2,
};

it('starts on Stable, migrates old review defaults once, persists overrides and isolates identically named projects', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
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
	const again = new DesktopStore(box.root);
	await again.load();
	await again.migrate('Unified', 'all');
	expect(again.preferences).toEqual(prefs);
	expect(again.frame).toEqual(frame);
	expect(reviewFor(again.preferences, session.project)).toEqual({layout: 'Split', selectAll: true});
	expect(reviewFor(again.preferences, current.projectKeys[1])).toEqual({layout: 'Split', selectAll: false});
	const other = workspaceWithKeys({...current, libraryRoot: '/alternate'});
	expect(reviewFor(again.preferences, other.projectKeys[0]).selectAll).toBe(false);
	expect(resumeProject(current, again.current.session)).toEqual({...session, project: 'private/client'});
	expect(resumeProject(other, again.current.session)).toBeUndefined();
	expect(resumeProject(workspaceWithKeys({...current, projects: ['other']}), again.current.session)).toBeUndefined();
	expect(shortcutFor('Mod+G', prefs)).toBe('find');
	expect(shortcutFor('/', prefs)).toBeUndefined();
	expect(shortcutFor('/', defaults())).toBe('find');
	expect(await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8')).not.toContain('private/client');
});

it('keeps independent notification settings, disables resume immediately and resets preferences without touching workspace data', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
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
	const reread = new DesktopStore(box.root);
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
it('preserves an unreadable file until explicit reset, and never follows a substituted directory', async () => {
	await using box = await createSandbox();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	await writeFile(file, 'damaged');
	const store = new DesktopStore(box.root);
	await store.load();
	await store.note('launch', 'completed');
	expect((await store.migrate(null, null)).warning).toMatch(/could not be read/);
	expect(await readFile(file, 'utf8')).toBe('damaged');
	expect((await store.reset()).warning).toBe('');
	const link = path.join(box.root, 'link');
	await mkdir(box.library);
	await linkDirectory(box.library, link);
	const unsafe = new DesktopStore(link);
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
it('keeps local state by default, deletes only the reviewed file and never recreates it during quit', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
	await store.load();
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const sibling = path.join(box.root, 'unrelated.json');
	await writeFile(sibling, 'preserved');
	await store.migrate(null, null);
	await store.saveDraft('opaque');
	await store.note('launch', 'completed');
	const before = await readFile(file);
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
	const store = new DesktopStore(box.root);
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
	for (const other of [new DesktopStore(box.root), new DesktopStore(box.root, {configPath: file})]) {
		await other.load();
		await expect(other.remove(async () => true)).rejects.toThrow(/preserved/i);
	}
	await rename(file, path.join(box.root, 'unrelated'));
	await link(original, file);
	const linked = new DesktopStore(box.root);
	await linked.load();
	await expect(linked.remove(async () => true)).rejects.toThrow(/preserved/i);
	expect(await readFile(file)).toEqual(await readFile(original));
});
it('retains only bounded structured events and discards injected diagnostic text on read and copy', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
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
	const loaded = new DesktopStore(box.root);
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
	const store = new DesktopStore(box.root);
	await store.setPreferences(defaults());
	const previous = JSON.parse(await readFile(file, 'utf8'));
	delete previous.navigation;
	previous.preferences.shortcuts.find = 'Mod+K';
	previous.preferences.shortcuts.activity = 'Mod+Shift+K';
	previous.preferences.channel = 'Nightly';
	await writeFile(file, JSON.stringify(previous));
	const upgraded = new DesktopStore(box.root);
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
	const reopened = new DesktopStore(box.root);
	await reopened.load();
	expect(reopened.preferences).toEqual(prefs);
	const another = workspaceWithKeys({...current, worktreeRoot: '/alternative'});
	expect(reopened.preferences.pinned).not.toContain(another.projectKeys[0]);
	expect((await reopened.reset()).preferences).toEqual(defaults());
});
it('keeps only a validated portable install receipt across a reset and restart, separate from diagnostics', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
	const receipt = {version: '1.0.0', directory: path.join(box.root, 'Repo Lib 1.0.0-X7KsrY'), stamp: 'a'.repeat(64)};
	await store.rememberInstallation({...receipt});
	await store.reset();
	const reopen = new DesktopStore(box.root);
	await reopen.load();
	expect(reopen.pendingInstall).toEqual(receipt);
	expect(diagnosticText(reopen.log, '0.3.0')).not.toContain(receipt.directory);
	for (const invalid of [{directory: '../app'}, {directory: box.root}, {version: '1.0.1'}, {stamp: 'bad'}]) {
		await reopen.rememberInstallation({...receipt, ...invalid});
		expect(reopen.pendingInstall).toBeNull();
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
		const store = new DesktopStore(box.root);
		await store.load();
		expect(store.current.askForUpdates).toBe(true);
		expect(store.preferences.automaticDownloads).toBe(false);
		await store.setPreferences({...defaults(), projectLayout: 'list', sidebarHidden: true});
		expect(store.current.askForUpdates).toBe(true);
		await store.setPreferences({...store.preferences, automaticChecks: answer}, true);
		const next = new DesktopStore(box.root);
		await next.load();
		expect(next.current.askForUpdates).toBe(false);
		expect(next.preferences).toMatchObject({
			automaticChecks: answer,
			automaticDownloads: false,
			projectLayout: 'list',
			sidebarHidden: true,
		});
		await next.setPreferences({...next.preferences, automaticDownloads: true, notifications: false});
		const last = new DesktopStore(box.root);
		await last.load();
		expect(last.preferences).toMatchObject({automaticChecks: answer, automaticDownloads: true, notifications: false});
		expect((await last.reset()).askForUpdates).toBe(false);
		expect(last.preferences).toEqual(defaults());
	},
);

it('carries forward existing consent and loads pre-layout preferences without granting downloads', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
	await store.setPreferences({...defaults(), automaticChecks: true});
	const file = path.join(box.root, 'repo-lib-desktop.json');
	const data = JSON.parse(await readFile(file, 'utf8'));
	delete data.updates;
	delete data.askedAboutUpdates;
	delete data.navigation.sidebarHidden;
	delete data.navigation.projectLayout;
	await writeFile(file, JSON.stringify(data));
	const next = new DesktopStore(box.root);
	await next.load();
	expect(next.current).toMatchObject({
		askForUpdates: false,
		warning: '',
		preferences: {automaticChecks: true, automaticDownloads: false, projectLayout: 'grid', sidebarHidden: false},
	});
	for (const extra of [{sidebarHidden: 1}, {projectLayout: 'tiles'}, {automaticDownloads: 'yes'}])
		expect(() => checkPreferences({...defaults(), ...extra})).toThrow();
});
