import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {DesktopStore, workspaceWithKeys} from '../desktop/state.js';
import {FormDrafts} from '../desktop/drafts.js';
import type {Prompt} from '../desktop/contracts.js';
import {createSandbox} from './helpers.js';

const workspace = workspaceWithKeys({worktreeRoot: '/work', libraryRoot: '/local', projects: ['project', 'other']});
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

it('protects the last text draft across a restart and a reset and binds it to project, active profile, form and field', async () => {
	await using box = await createSandbox();
	const store = new DesktopStore(box.root);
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
	const next = new DesktopStore(box.root);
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
	const store = new DesktopStore(box.root);
	const keys = keyring();
	const drafts = new FormDrafts(store, keys);
	for (const command of ['push', 'installUpdate', 'chooseRemote', 'pull', 'addFolder', 'not-a-command']) {
		const data = {command, workspace: workspace.key, active: '', fields: [{label: 'file', value: 'yes'}]};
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
	await store.saveDraft('corrupted');
	await drafts.load();
	expect(drafts.summary(null)).toBeUndefined();
	await drafts.discard();
});

it('retains interrupted input but suppresses recovery after partial output or completion', async () => {
	await using box = await createSandbox();
	const drafts = new FormDrafts(new DesktopStore(box.root), keyring());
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
	const store = new DesktopStore(box.root);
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
