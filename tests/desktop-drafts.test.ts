import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import * as atomic from '../src/core/atomic-file.js';
import {DesktopStore, workspaceWithKeys} from '../desktop/state.js';
import {FormDrafts} from '../desktop/drafts.js';
import type {Prompt} from '../desktop/contracts.js';
import {createSandbox, type Sandbox} from './helpers.js';

const profile = {
	id: '165b1efe-23b9-42ab-a938-4d591d96b18f',
	name: 'Staging',
	project: 'project',
	archived: false,
	active: false,
};
const config = {
	schemaVersion: 2 as const,
	worktreeRoot: '/work',
	libraryRoot: '/local',
	projects: ['project', 'other'],
	profiles: [profile],
};
const workspace = workspaceWithKeys(config);
const first = {name: 'First', archived: false, config};
const second = {
	name: 'Second',
	archived: false,
	config: {...config, libraryRoot: '/second-local', worktreeRoot: '/second-work'},
};
const registry = {format: 'repo-lib-workspaces-1' as const, active: first.name, workspaces: [first, second]};
const request = {action: 'rename', target: 'Staging'};
const field = (id: number, message = 'Profile name'): Prompt => ({kind: 'text', id, message, placeholder: ''});
function keyring() {
	// An opaque, process-independent token substitutes for OS keyring access in tests.
	const saved = new Map<string, string>();
	return {
		isAsyncEncryptionAvailable: async () => true,
		getSelectedStorageBackend: () => 'gnome_libsecret' as const,
		encryptStringAsync: vi.fn(async (value: string) => {
			const key = 'token-' + saved.size;
			saved.set(key, value);
			return Buffer.from(key);
		}),
		decryptStringAsync: async (data: Buffer) => ({result: saved.get(data.toString()) ?? '', shouldReEncrypt: false}),
	};
}

async function reopen(box: Sandbox, keys: ReturnType<typeof keyring>) {
	const store = new DesktopStore(box.root, box);
	await store.load();
	const drafts = new FormDrafts(store, keys);
	await drafts.load();
	return drafts;
}

it('never drafts a passphrase or recovers the setup form across a secret prompt', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const store = new DesktopStore(box.root, box);
	const drafts = new FormDrafts(store, keys);
	for (const command of ['init', 'vault'] as const) {
		drafts.begin(command, null, undefined, undefined);
		drafts.prompt(field(1, 'Library directory'));
		drafts.answered(1, 'private directory');
		await drafts.flush();
		if (command === 'init') expect(drafts.summary(null)).toEqual({command: 'init'});
		else expect(drafts.summary(null)).toBeUndefined();
		const prompt: Prompt = {kind: 'secret', id: 2, message: 'Passphrase'};
		drafts.prompt(prompt);
		expect(prompt).not.toHaveProperty('draft');
		expect(prompt).not.toHaveProperty('canEdit');
		drafts.edit(1, 'late input');
		drafts.edit(2, 'fixture secret');
		drafts.answered(2, 'fixture secret');
		drafts.prompt(field(3, 'Passphrase'));
		drafts.edit(3, 'not a draft');
		drafts.interrupt();
		drafts.finish({status: 'cancelled'});
		await drafts.flush();
		await store.flush();
		expect(store.encryptedDraft).toBeNull();
		expect(drafts.summary(null)).toBeUndefined();
		expect((await reopen(box, keys)).summary(null)).toBeUndefined();
	}
	expect(keys.encryptStringAsync).toHaveBeenCalledTimes(1);
	expect(keys.encryptStringAsync.mock.calls[0]?.[0]).not.toMatch(/fixture secret|Passphrase|late input|not a draft/);
});

it('invalidates active form text when locking and refuses recovery while locked', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const store = new DesktopStore(box.root, box);
	const drafts = new FormDrafts(store, keys);
	drafts.begin('clone', workspace, undefined, undefined);
	drafts.prompt(field(1, 'Remote'));
	drafts.edit(1, 'https://example.invalid/project');
	await drafts.flush();
	expect(drafts.summary(workspace)).toEqual({command: 'clone'});
	const locked = {...workspace, locked: true};
	expect(drafts.summary(locked)).toBeUndefined();
	expect(() => drafts.begin('clone', locked, undefined, undefined, true)).toThrow(/workspace changed/);
	drafts.lock(workspace);
	drafts.edit(1, 'late input');
	drafts.begin('clone', locked, undefined, undefined);
	drafts.prompt(field(2, 'Remote'));
	drafts.edit(2, 'https://example.invalid/other');
	await drafts.flush();
	await store.flush();
	expect(drafts.summary(workspace)).toBeUndefined();
	expect((await reopen(box, keys)).summary(workspace)).toBeUndefined();
	expect(store.encryptedDraft).toBeNull();
});

it('binds an encrypted workspace rename to both the active and targeted root pairs across restarts', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	const current = workspaceWithKeys(registry);
	const rename = {workspace: 'rename', target: second.name};
	drafts.begin('workspace', current, undefined, rename);
	drafts.prompt(field(1, 'New workspace name'));
	drafts.edit(1, 'Private label');
	drafts.interrupt();
	await drafts.flush();
	const raw = await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8');
	expect(raw).not.toMatch(/Private label|Second|second-local|second-work/);
	const next = await reopen(box, keys);
	const changed = {...second, name: 'Other'};
	const replacement = {...second, config: {...second.config, libraryRoot: '/new-library'}};
	const renamed = workspaceWithKeys({...registry, workspaces: [first, changed]});
	const replaced = workspaceWithKeys({...registry, workspaces: [first, changed, replacement]});
	for (const invalid of [null, renamed, replaced, workspaceWithKeys({...registry, active: second.name})]) {
		expect(next.summary(invalid)).toBeUndefined();
		expect(() => next.begin('workspace', invalid, undefined, rename, true)).toThrow(/workspace changed/);
	}
	const reordered = workspaceWithKeys({...registry, workspaces: [second, {...first, name: 'New'}], active: 'New'});
	expect(next.summary(reordered)).toEqual({command: 'workspace', request: rename});
	expect(() => next.begin('workspace', reordered, undefined, {workspace: 'add'}, true)).toThrow();
	next.begin('workspace', reordered, undefined, rename, true);
	expect(() => next.validateRecovery(replaced)).toThrow(/workspace changed/);
	next.validateRecovery(reordered);
	const prompt = field(2, 'New workspace name');
	next.prompt(prompt);
	expect(prompt).toHaveProperty('draft', 'Private label');
});

it('limits repeated edits to the current setup mode before a first confirmation or passphrase', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	drafts.begin('init', null, undefined, undefined);
	drafts.prompt(field(1, 'Library directory'));
	drafts.answered(1, 'previous-library');
	drafts.prompt(field(2, 'Worktree directory'));
	drafts.answered(2, 'previous-worktree');
	const confirm: Prompt = {kind: 'confirm', id: 3, message: 'Create?'};
	drafts.prompt(confirm);
	expect(confirm.canEdit).toBe(true);
	drafts.begin('init', null, undefined, undefined, true);
	const labels = ['Encrypted backup folder', 'Encrypted library folder', 'Worktree directory'];
	for (const [id, label] of labels.entries()) {
		const prompt = field(4 + id, label);
		drafts.prompt(prompt);
		expect(prompt).not.toHaveProperty('draft');
		expect(!!prompt.canEdit).toBe(id > 0);
		drafts.answered(prompt.id, 'current-' + id);
	}
	await drafts.flush();
	const retry = await reopen(box, keys);
	retry.begin('init', null, undefined, undefined, true);
	for (const [id, label] of labels.entries()) {
		const prompt = field(7 + id, label);
		retry.prompt(prompt);
		expect(prompt).toHaveProperty('draft', 'current-' + id);
	}
	const secret: Prompt = {kind: 'secret', id: 10, message: 'Enter passphrase'};
	retry.prompt(secret);
	expect(secret).not.toHaveProperty('canEdit');
	expect(retry.summary(null)).toBeUndefined();
});

it('retains the chosen setup fields when changing modes on retry, without saving a choice or approval', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const current = workspaceWithKeys(registry);
	const add = {workspace: 'add'};
	const start = new FormDrafts(new DesktopStore(box.root, box), keys);
	start.begin('workspace', current, undefined, add);
	for (const [id, label] of ['Workspace name', 'Library directory', 'Worktree directory'].entries()) {
		start.prompt(field(id, label));
		start.answered(id, 'previous-' + id);
	}
	start.finish({status: 'failed'});
	await start.flush();
	const retry = await reopen(box, keys);
	expect(retry.summary(workspaceWithKeys({...registry, active: second.name}))).toBeUndefined();
	retry.begin('workspace', current, undefined, add, true);
	const labels = [
		'Workspace name',
		'Repo Lib backup folder',
		'Existing worktree with matching Git checkouts',
		'Parent folder for the new private library',
	];
	for (const [id, label] of labels.entries()) {
		const prompt = field(id, label);
		retry.prompt(prompt);
		if (id === 0) expect(prompt).toHaveProperty('draft', 'previous-0');
		else expect(prompt).not.toHaveProperty('draft');
		retry.answered(id, 'new-' + id);
		if (id === 0) {
			retry.prompt({kind: 'select', id: 10, message: 'Library source', options: []});
			retry.answered(10, 'backup');
		}
	}
	retry.prompt({kind: 'confirm', id: 11, message: 'Import?'});
	retry.interrupt();
	await retry.flush();
	const raw = await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8');
	expect(raw).not.toMatch(/new-|previous-|backup|Workspace name/);
	const next = await reopen(box, keys);
	expect(next.summary(current)).toEqual({command: 'workspace', request: add});
	next.begin('workspace', current, undefined, add, true);
	for (const [id, label] of labels.entries()) {
		const prompt = field(id, label);
		next.prompt(prompt);
		expect(prompt).toHaveProperty('draft', 'new-' + id);
	}
	for (const label of ['Library directory', 'Worktree directory', 'Library source', 'Import?']) {
		const prompt = field(12, label);
		next.prompt(prompt);
		expect(prompt).not.toHaveProperty('draft');
	}
});

it('does not transfer text to a reused profile name, another project or another workspace', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const current = workspaceWithKeys(registry);
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	drafts.begin('profile', current, profile.project, request);
	drafts.prompt(field(1));
	drafts.edit(1, 'Secret profile text');
	await drafts.flush();
	const next = await reopen(box, keys);
	const replacement = {...profile, id: '605c2272-1e28-41fa-9b7d-e2ece0bb803c'};
	for (const other of [
		workspaceWithKeys({...registry, active: second.name}),
		workspaceWithKeys({...config, profiles: [{...profile, project: 'other'}]}),
		workspaceWithKeys({...config, profiles: [{...profile, name: 'Old'}, replacement]}),
	]) {
		expect(next.summary(other)).toBeUndefined();
		expect(() => next.begin('profile', other, profile.project, request, true)).toThrow(/workspace changed/);
	}
	const active = workspaceWithKeys({...config, profiles: [{...profile, active: true}]});
	next.begin('addRemote', active, profile.project, undefined);
	next.prompt(field(2, 'Remote name'));
	next.edit(2, 'private-remote');
	await next.flush();
	const restored = await reopen(box, keys);
	expect(restored.summary(active)).toEqual({command: 'addRemote', project: profile.project});
	expect(restored.summary(workspaceWithKeys({...config, profiles: [{...replacement, active: true}]}))).toBeUndefined();
	expect(JSON.stringify(current)).not.toContain(profile.id);
});

it('keeps the latest branch draft when repeatedly choosing another upstream remote', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	for (const [index, remote] of ['A', 'B', 'C', 'D'].entries()) {
		drafts.begin('setUpstream', workspace, profile.project, undefined, index > 0);
		const branch = field(index + 1, 'Remote branch on ' + remote);
		drafts.prompt(branch);
		expect(branch).not.toHaveProperty('draft');
		drafts.answered(branch.id, 'feature-' + remote);
	}
	await drafts.flush();
	const restored = await reopen(box, keys);
	restored.begin('setUpstream', workspace, profile.project, undefined, true);
	const last = field(5, 'Remote branch on D');
	restored.prompt(last);
	expect(last).toHaveProperty('draft', 'feature-D');
	const abandoned = field(6, 'Remote branch on C');
	restored.prompt(abandoned);
	expect(abandoned).not.toHaveProperty('draft');
});

it('keeps failed discards retryable and refuses to restart with stale text still on disk', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	drafts.begin('workspace', workspace, undefined, {workspace: 'add'});
	drafts.prompt(field(1, 'Workspace name'));
	drafts.edit(1, 'private name');
	await drafts.flush();
	const next = await reopen(box, keys);
	{
		using writes = vi.spyOn(atomic, 'replaceFileAtomic').mockRejectedValue(new Error('private disk details'));
		const failed = next.discard();
		await expect(failed).rejects.toThrow(/could not be cleared/i);
		await expect(failed).rejects.not.toThrow(/private/);
		expect(next.summary(workspace)).toMatchObject({command: 'workspace'});
		await expect(next.checkRestart()).rejects.toThrow(/could not be cleared/i);
		expect(writes).toHaveBeenCalled();
	}
	await next.discard();
	await next.checkRestart();
	expect((await reopen(box, keys)).summary(workspace)).toBeUndefined();
});

it('suppresses a finished form after a failed cleanup and retries disk removal before an update restart', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keys);
	for (const outcome of [
		{status: 'completed'},
		{status: 'cancelled'},
		{status: 'failed', reason: 'partial output'},
	] as const) {
		drafts.begin('workspace', workspace, undefined, {workspace: 'add'});
		drafts.prompt(field(1, 'Workspace name'));
		drafts.edit(1, 'Private workspace');
		await drafts.flush();
		{
			using writes = vi.spyOn(atomic, 'replaceFileAtomic').mockRejectedValue(new Error('disk full'));
			drafts.finish(outcome);
			await expect(drafts.checkRestart()).rejects.toThrow(/could not be cleared/i);
			expect(drafts.summary(workspace)).toBeUndefined();
			expect(writes).toHaveBeenCalled();
		}
		await drafts.checkRestart();
		expect((await reopen(box, keys)).summary(workspace)).toBeUndefined();
	}
});

it('protects the last text draft across a restart and a reset and binds it to project, active profile, form and field', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const keys = keyring();
	const original = new FormDrafts(store, keys);
	original.begin('profile', workspace, 'project', request);
	original.prompt(field(1));
	original.edit(1, 'private-draft');
	original.edit(2, 'stale');
	original.edit(1, 'bad\0text');
	original.interrupt();
	await original.flush();
	await store.reset();
	const raw = await readFile(path.join(box.root, 'repo-lib-desktop.json'), 'utf8');
	expect(raw).not.toMatch(/private-draft|Staging|stale/);
	expect(store.encryptedDraft).toBeTruthy();
	await expect(original.checkRestart()).resolves.toBeUndefined();
	const next = new DesktopStore(box.root, box);
	await next.load();
	const drafts = new FormDrafts(next, keys);
	await drafts.load();
	expect(drafts.summary(workspace)).toEqual({command: 'profile', project: 'project', request});
	expect(drafts.summary(null)).toBeUndefined();
	expect(drafts.summary({...workspace, activeProfiles: ['Other', 'Shared']})).toBeUndefined();
	expect(drafts.summary({...workspace, key: 'other'})).toBeUndefined();
	expect(drafts.summary({...workspace, projects: []})).toBeUndefined();
	expect(() => drafts.begin('profile', workspace, 'other', request, true)).toThrow(/draft or workspace/);
	expect(() => drafts.begin('profile', workspace, 'project', {action: 'archive', target: 'Staging'}, true)).toThrow();
	expect(() => drafts.begin('profile', workspace, 'project', {...request, name: 'already supplied'}, true)).toThrow();
	drafts.begin('profile', workspace, 'project', request, true);
	const other = field(2, 'Another prompt');
	drafts.prompt(other);
	expect(other).not.toHaveProperty('draft');
	const right = field(3);
	drafts.prompt(right);
	expect(right).toHaveProperty('draft', 'private-draft');
	drafts.answered(3, 'new name');
	drafts.edit(3, 'too late');
	drafts.prompt({kind: 'confirm', id: 4, message: 'Rename?'});
	drafts.edit(4, 'approval');
	drafts.finish({status: 'completed'});
	await drafts.flush();
	await next.flush();
	expect(next.encryptedDraft).toBeNull();
	expect(drafts.summary(workspace)).toBeUndefined();
});

it('keeps an unfinished setup form with its original configuration before a workspace exists', async () => {
	await using box = await createSandbox();
	const keys = keyring();
	const settings = (name: string) => new DesktopStore(box.root, {configPath: path.join(box.root, name)});
	const first = new FormDrafts(settings('one.json'), keys);
	first.begin('init', null, undefined, undefined);
	first.prompt(field(1, 'Worktree'));
	first.edit(1, 'private-worktree');
	await first.flush();
	for (const name of ['one.json', 'two.json']) {
		const store = settings(name);
		await store.load();
		const draft = new FormDrafts(store, keys);
		await draft.load();
		if (name === 'one.json') expect(draft.summary(null)).toEqual({command: 'init'});
		else {
			expect(draft.summary(null)).toBeUndefined();
			expect(() => draft.begin('init', null, undefined, undefined, true)).toThrow(/workspace changed/);
		}
		expect(draft.summary(workspace)).toBeUndefined();
	}
});

it('rejects stored actions, retains text for a safe retry, and clears partial results and explicit cancellations', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const keys = keyring();
	const drafts = new FormDrafts(store, keys);
	for (const unsafe of [
		...['push', 'installUpdate', 'chooseRemote', 'pull', 'addFolder', 'not-a-command'].map(command => ({
			command,
			active: '',
		})),
		...['switch', 'archive', 'unarchive'].map(action => ({
			command: 'workspace',
			request: {workspace: action, target: workspace.name},
			active: '',
		})),
		// A legacy snapshot with only a name cannot prove which profile now owns it.
		{command: 'profile', project: profile.project, request, active: 'Shared'},
	]) {
		const data = {...unsafe, workspace: workspace.key, fields: [{label: 'Profile name', value: 'old text'}]};
		await store.saveDraft((await keys.encryptStringAsync(JSON.stringify(data))).toString('base64'));
		await drafts.load();
		expect(drafts.summary(workspace)).toBeUndefined();
	}
	for (const outcome of [{status: 'failed', reason: 'partial output'}, {status: 'cancelled'}] as const) {
		drafts.begin('importWorkspace', null, undefined, undefined);
		drafts.prompt(field(1, 'Backup'));
		drafts.answered(1, 'preserved');
		drafts.finish({status: 'failed'});
		drafts.begin('importWorkspace', null, undefined, undefined, true);
		const prompt = field(2, 'Backup');
		drafts.prompt(prompt);
		expect(prompt).toHaveProperty('draft', 'preserved');
		drafts.finish(outcome);
		expect(drafts.summary(null)).toBeUndefined();
	}
	await store.saveDraft(Buffer.from('corrupted').toString('base64'));
	await drafts.load();
	expect(drafts.summary(null)).toBeUndefined();
	await drafts.discard();
});

it('retains interrupted input but suppresses recovery after partial output or completion', async () => {
	await using box = await createSandbox();
	const drafts = new FormDrafts(new DesktopStore(box.root, box), keyring());
	for (const outcome of [
		{status: 'cancelled'},
		{status: 'cancelled', reason: 'partial output'},
		{status: 'completed'},
	] as const) {
		drafts.begin('init', null, undefined, undefined);
		drafts.prompt(field(1, 'Worktree'));
		drafts.edit(1, 'pending');
		drafts.interrupt();
		drafts.finish(outcome);
		await drafts.flush();
		expect(Boolean(drafts.summary(null))).toBe(outcome.status === 'cancelled' && !('reason' in outcome));
	}
});

it('keeps credentials and unprotected text out of persistent storage and ignores late encryption after discard', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root, box);
	const keys = keyring();
	const drafts = new FormDrafts(store, keys);
	drafts.begin('clone', workspace, undefined, undefined);
	drafts.prompt(field(1, 'Repository address'));
	drafts.edit(1, 'https://user:password@example.invalid/repo');
	await drafts.flush();
	expect(keys.encryptStringAsync).not.toHaveBeenCalled();
	expect(store.encryptedDraft).toBeNull();
	let complete!: () => void;
	keys.encryptStringAsync.mockReturnValueOnce(
		new Promise(resolve => {
			complete = () => resolve(Buffer.from('late-token'));
		}),
	);
	drafts.edit(1, 'https://example.invalid/repo');
	const saving = drafts.flush();
	await vi.waitFor(() => expect(keys.encryptStringAsync).toHaveBeenCalledTimes(1));
	await drafts.discard();
	complete();
	await saving;
	expect(store.encryptedDraft).toBeNull();
	for (const key of [
		{...keys, isAsyncEncryptionAvailable: async () => false},
		{
			...keys,
			encryptStringAsync: async () => {
				throw new Error('locked');
			},
		},
		...(process.platform === 'linux' ? [{...keys, getSelectedStorageBackend: () => 'basic_text' as const}] : []),
	]) {
		const local = new FormDrafts(store, key);
		local.begin('clone', workspace, undefined, undefined);
		local.prompt(field(2));
		local.edit(2, 'https://example.invalid/repo');
		local.interrupt();
		await local.flush();
		expect(local.summary(workspace)?.command).toBe('clone');
		await expect(local.checkRestart()).rejects.toThrow(/only in memory/);
		expect(store.encryptedDraft).toBeNull();
	}
});
