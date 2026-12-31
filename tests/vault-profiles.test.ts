import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {expect, it, vi} from 'vitest';
import * as config from '../src/core/config.js';
import {writeRemoteMarker} from '../src/core/markers.js';
import {VAULT_DIRECTORY} from '../src/core/path-policy.js';
import {profileRoot} from '../src/core/profiles.js';
import type {ProfileRequest} from '../src/core/requests.js';
import {VaultDatabase, vaultDatabaseName} from '../src/core/vault-database.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {VaultSession, credentialExclusions} from '../src/core/vault-session.js';
import {
	addWorkflow,
	configureRemoteWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	registerWorkflow,
	repositoryInfoWorkflow,
	vaultWorkflow,
	type WorkflowUi,
} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository, readText, type Sandbox} from './helpers.js';

const file = 'private-connection.env';
const base = 'synthetic initial connection';
const customized = 'synthetic development connection';
const updated = 'synthetic revised connection';
const passphrase = 'synthetic fixture passphrase';

async function fixture(box: Sandbox, origin?: string) {
	const vaultKeys = new VaultKeyring();
	const client = (accept = true, text: string[] = []) =>
		Object.assign(new FakeUi({confirm: [accept], text}), {vaultKeys});
	const options = {...box.options(path.join(box.worktree, 'project')), env: {}};
	await initRepository(options.cwd);
	if (origin) await git(options.cwd, 'remote', 'add', 'origin', origin);
	const setup = Object.assign(client(true, [box.library, box.worktree]), {secret: async () => passphrase});
	await vaultWorkflow(setup, {action: 'create'}, options);
	const local = (text: string) => writeFile(path.join(options.cwd, file), text);
	const profile = (request: ProfileRequest, ui: WorkflowUi = client()) => profileWorkflow(ui, request, options);
	const view = async () => (await inspectProjectWorkflow(client(), options)).profile;
	await local(base);
	await addWorkflow(client(), [file], options);

	async function peer(origin?: string) {
		const worktreeRoot = path.join(box.root, 'second-worktree');
		const other = {cwd: path.join(worktreeRoot, 'project'), configPath: path.join(box.root, 'second.json'), env: {}};
		await initRepository(other.cwd);
		if (origin) await git(other.cwd, 'remote', 'add', 'origin', origin);
		await vaultWorkflow(client(true, [box.library, worktreeRoot]), {action: 'link'}, other);
		await registerWorkflow(client(), other);
		return other;
	}
	const link = (action: 'share' | 'join', selected: typeof options) =>
		vaultWorkflow(client(), action === 'join' ? {action, file: ''} : {action, file}, selected);
	return {client, options, local, profile, view, peer, link};
}

async function expectEncrypted(library: string, ...values: string[]) {
	expect(await readdir(library)).toEqual([VAULT_DIRECTORY]);
	const folder = path.join(library, VAULT_DIRECTORY);
	expect(await readdir(folder)).toEqual([vaultDatabaseName]);
	const database = await readFile(path.join(folder, vaultDatabaseName));
	for (const value of [file, base, passphrase, ...values]) expect(database.includes(value)).toBe(false);
}

it('encrypts a root project with active and archived overrides and preserves the old library', async () => {
	await using box = await createSandbox();
	const options = {...box.options(box.worktree), env: {}};
	const origin = 'https://example.invalid/legacy-project.git';
	const archived = 'synthetic archived connection';
	await initRepository(box.worktree);
	await git(box.worktree, 'remote', 'add', 'origin', origin);
	await mkdir(box.library);
	await writeRemoteMarker(box.library, origin);
	await writeFile(path.join(box.library, file), base);
	await writeFile(path.join(box.worktree, file), customized);
	const profiles = ['Development', 'Archive'].map((name, index) => ({
		name,
		id: '00000000-0000-0000-0000-00000000000' + index,
		project: '.',
		active: index === 0,
		archived: index === 1,
	}));
	const original = await config.saveConfig(
		{libraryRoot: box.library, worktreeRoot: box.worktree, projects: ['.'], profiles},
		options,
		null,
	);
	for (const profile of profiles) {
		const folder = profileRoot(original, profile);
		await mkdir(folder, {recursive: true});
		await writeFile(path.join(folder, file), profile.active ? customized : archived);
	}
	const libraryRoot = path.join(box.root, 'encrypted');
	const vaultKeys = new VaultKeyring();
	const migrate = Object.assign(new FakeUi({text: [libraryRoot], confirm: [true]}), {
		vaultKeys,
		secret: async () => passphrase,
	});
	const vault = await vaultWorkflow(migrate, {action: 'encrypt'}, options);
	expect(vault).toBeDefined();
	expect(await config.loadConfig(options)).toEqual({...original, libraryRoot, vault});
	expect(migrate.messagesOf('warning').join(' ')).toMatch(/plaintext/iu);
	expect(await readText(box.worktree, file)).toBe(customized);
	const client = () => Object.assign(new FakeUi({confirm: [true]}), {vaultKeys});
	expect((await repositoryInfoWorkflow(options, undefined, client())).source).toBe(origin);
	await profileWorkflow(client(), {action: 'unarchive', target: 'Archive'}, options);
	await profileWorkflow(client(), {action: 'switch', target: 'Archive'}, options);
	expect(await readText(box.worktree, file)).toBe(archived);
	await profileWorkflow(client(), {action: 'switch', target: 'Shared'}, options);
	expect(await readText(box.worktree, file)).toBe(base);
	expect(await readText(box.library, file)).toBe(base);
	for (const profile of profiles)
		expect(await readText(profileRoot(original, profile), file)).toBe(profile.active ? customized : archived);
	await expectEncrypted(libraryRoot, origin, archived, customized);
});

it('upgrades an encrypted member only on approval and keeps duplicates independent through switches and reset', async () => {
	await using box = await createSandbox();
	const {client, options, local, profile, view} = await fixture(box);
	const original = await config.loadConfig(options);
	expect(original.schemaVersion).toBe(1);
	const create = {action: 'create', name: 'Development'} as const;
	const decline = client(false);
	await expect(profile(create, decline)).rejects.toThrow(/cancel/iu);
	expect(decline.messagesOf('prompt:confirm').join(' ')).toContain('version 2');
	expect(await config.loadConfig(options)).toEqual(original);
	await profile(create);
	expect(await config.loadConfig(options)).toMatchObject({
		schemaVersion: 2,
		vault: original.vault,
		projects: ['project'],
		profiles: [{name: 'Development', active: true}],
	});
	await local(customized);
	await profile({action: 'customize', target: file});
	await expect(vaultWorkflow(client(), {action: 'share', file}, options)).rejects.toThrow(/overrides stay private/iu);
	await profile({action: 'duplicate', name: 'Staging'});
	await local(updated);
	await addWorkflow(client(), [file], options);
	await profile({action: 'switch', target: 'Staging'});
	expect(await readText(options.cwd, file)).toBe(customized);
	expect(await view()).toMatchObject({current: 'Staging', overrides: [file]});
	const reset = {action: 'reset', target: file} as const;
	await expect(profile(reset, client(false))).rejects.toThrow(/cancel/iu);
	expect(await readText(options.cwd, file)).toBe(customized);
	await local('unsaved change');
	await expect(profile(reset)).rejects.toThrow(/unsaved/iu);
	expect(await readText(options.cwd, file)).toBe('unsaved change');
	await local(customized);
	await profile(reset);
	expect(await readText(options.cwd, file)).toBe(base);
	expect(await view()).toMatchObject({current: 'Staging', overrides: [], shared: [file]});
	await profile({action: 'switch', target: 'Development'});
	expect(await readText(options.cwd, file)).toBe(updated);
	await expectEncrypted(box.library, customized, updated);
});

it('can retry a first encrypted profile creation after a failed configuration write', async () => {
	await using box = await createSandbox();
	const {options, profile, view} = await fixture(box);
	const create = {action: 'create', name: 'Development'} as const;
	const save = vi.spyOn(config, 'saveConfig').mockRejectedValueOnce(new Error('synthetic configuration failure'));
	try {
		await expect(profile(create)).rejects.toThrow('synthetic configuration failure');
	} finally {
		save.mockRestore();
	}
	expect((await config.loadConfig(options)).schemaVersion).toBe(1);
	await profile(create);
	expect(await view()).toMatchObject({current: 'Development', overrides: [], shared: [file]});
});

it('retries a failed profile duplicate after an unrelated member commits, with no extra encrypted payload', async () => {
	await using box = await createSandbox();
	const {client, local, profile, options, view, peer} = await fixture(box);
	const other = await peer();
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	const chunks = () => {
		const db = new DatabaseSync(path.join(box.library, VAULT_DIRECTORY, vaultDatabaseName), {readOnly: true});
		try {
			return db.prepare('SELECT COUNT(*) AS total FROM chunks').get()?.total;
		} finally {
			db.close();
		}
	};
	const before = chunks();
	const duplicate = {action: 'duplicate', name: 'Another'} as const;
	const save = vi.spyOn(config, 'saveConfig').mockRejectedValueOnce(new Error('synthetic failure'));
	try {
		await expect(profile(duplicate)).rejects.toThrow('synthetic failure');
	} finally {
		save.mockRestore();
	}
	expect(chunks()).toBe(before);
	expect((await config.loadConfig(options)).profiles).toHaveLength(1);
	// Reformatting the JSON cannot turn the same config into a different owner.
	const registry = await config.loadConfigFile(options);
	if (!('workspaces' in registry)) throw new Error('Missing vault registry');
	const item = registry.workspaces[0]!;
	const {worktreeRoot, ...rest} = item.config;
	item.config = {worktreeRoot, ...rest};
	await writeFile(options.configPath, JSON.stringify(registry, null, 4));
	await writeFile(path.join(other.cwd, file), 'peer version');
	await addWorkflow(client(), [file], other);
	const afterPeer = chunks();
	expect(await view()).toMatchObject({current: 'Development', overrides: [file]});
	await profile({action: 'rename', target: 'Development', name: 'Renamed'});
	await profile({action: 'switch', target: 'Shared'});
	expect(await readText(options.cwd, file)).toBe(base);
	await profile({action: 'switch', target: 'Renamed'});
	expect(await readText(options.cwd, file)).toBe(customized);
	await profile(duplicate);
	expect(chunks()).toBe(afterPeer);
	await local(updated);
	await addWorkflow(client(), [file], options);
	await profile({action: 'switch', target: 'Another'});
	expect(await readText(options.cwd, file)).toBe(customized);
	expect(await readText(other.cwd, file)).toBe('peer version');
});

it('rejects a writer opened between the encrypted profile commit and its config activation', async () => {
	await using box = await createSandbox();
	const {profile, options, client, view} = await fixture(box);
	const initial = await config.loadConfig(options);
	const exclusions = await credentialExclusions(await config.loadConfigFile(options), options);
	const update = config.saveConfig;
	let writer: VaultSession | undefined;
	const activation = vi.spyOn(config, 'saveConfig').mockImplementationOnce(async (...args) => {
		writer = await VaultSession.open(client(), box.library, exclusions, options, {kind: 'library', config: initial});
		return update(...args);
	});
	try {
		await profile({action: 'create', name: 'Selected'});
		expect(writer).toBeDefined();
		await expect(writer!.begin()).rejects.toThrow(/changed/iu);
		expect(writer!.writing).toBe(false);
	} finally {
		activation.mockRestore();
		writer?.close();
	}
	expect(await view()).toMatchObject({current: 'Selected'});
});

it('rolls an interrupted profile switch back even if the desktop locks during shutdown', async () => {
	await using box = await createSandbox();
	const {client, profile, options, local, view} = await fixture(box);
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	const abort = new AbortController();
	const ui = Object.assign(client(), {signal: abort.signal});
	const save = vi.spyOn(config, 'saveConfig').mockImplementationOnce(async () => {
		expect(await readText(options.cwd, file)).toBe(base);
		ui.vaultKeys.clear();
		abort.abort(new Error('shutting down'));
		abort.signal.throwIfAborted();
		throw new Error('unreachable');
	});
	try {
		await expect(profile({action: 'switch', target: 'Shared'}, ui)).rejects.toThrow('shutting down');
	} finally {
		save.mockRestore();
	}
	expect(await readText(options.cwd, file)).toBe(customized);
	await expect(view()).rejects.toThrow(/unlock/iu);
	await inspectProjectWorkflow(Object.assign(client(), {secret: async () => passphrase}), options);
	expect(await view()).toMatchObject({current: 'Development', overrides: [file]});
});

it('recovers the encrypted override and worktree after a failed reset commit', async () => {
	await using box = await createSandbox();
	const {options, profile, local, view} = await fixture(box);
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	const publish = vi.spyOn(VaultDatabase.prototype, 'publish').mockImplementationOnce(async () => {
		expect(await readText(options.cwd, file)).toBe(base);
		throw new Error('synthetic vault publication failure');
	});
	try {
		await expect(profile({action: 'reset', target: file})).rejects.toThrow('synthetic vault publication failure');
	} finally {
		publish.mockRestore();
	}
	expect(await readText(options.cwd, file)).toBe(customized);
	expect(await view()).toMatchObject({current: 'Development', overrides: [file]});
	await profile({action: 'reset', target: file});
	expect(await readText(options.cwd, file)).toBe(base);
});

it('recovers a worktree from its encrypted override if saving the profile selection fails', async () => {
	await using box = await createSandbox();
	const {options, local, profile, view} = await fixture(box);
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	const save = vi.spyOn(config, 'saveConfig').mockImplementationOnce(async () => {
		expect(await readText(options.cwd, file)).toBe(base);
		throw new Error('synthetic configuration failure');
	});
	try {
		await expect(profile({action: 'switch', target: 'Shared'})).rejects.toThrow('synthetic configuration failure');
	} finally {
		save.mockRestore();
	}
	expect(await readText(options.cwd, file)).toBe(customized);
	expect(await view()).toMatchObject({current: 'Development', overrides: [file]});
	await profile({action: 'switch', target: 'Shared'});
	expect(await readText(options.cwd, file)).toBe(base);
});

it('keeps overrides private until a reviewed publication updates a linked base without changing the other checkout', async () => {
	await using box = await createSandbox();
	const {client, options, local, profile, view, peer, link} = await fixture(box);
	const other = await peer();
	const inspect = () => inspectProjectWorkflow(client(), other);
	await link('share', options);
	expect((await inspect()).rows).toEqual([]);
	await link('join', other);
	await writeFile(path.join(other.cwd, file), 'independent edit');
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	const before = await inspect();
	const {signal} = new AbortController();
	expect(before.profile).toMatchObject({current: 'Shared', overrides: [], shared: [file]});
	expect(before.rows).toMatchObject([{file, condition: 'different', linked: true}]);
	expect(await before.read(file, signal)).toMatchObject({kind: 'text', before: 'independent edit', after: base});
	const publish = {action: 'share', target: file} as const;
	const decline = client(false);
	await expect(profile(publish, decline)).rejects.toThrow(/cancel/iu);
	expect(decline.reviews.at(-1)?.notice).toMatch(/every worktree/iu);
	expect(await before.read(file, signal)).toMatchObject({after: base});
	expect(await view()).toMatchObject({overrides: [file]});
	const review: WorkflowUi['reviewSync'] = async (plan, preview) => {
		expect(plan.profileChange?.operation).toBe('share');
		expect(plan.linkedFiles).toEqual([file]);
		expect(plan.notice).toMatch(/every worktree/iu);
		expect(await preview(file, signal)).toMatchObject({kind: 'text', before: base, after: customized});
		return true;
	};
	const desktop = Object.assign(client(), {reviewSync: vi.fn(review)});
	await profile(publish, desktop);
	expect(desktop.reviewSync).toHaveBeenCalledOnce();
	expect(await view()).toMatchObject({overrides: [], shared: [file]});
	await expect(before.read(file, signal)).rejects.toThrow(/changed/iu);
	expect(await (await inspect()).read(file, signal)).toMatchObject({after: customized});
	expect(await readText(other.cwd, file)).toBe('independent edit');
	expect((await config.loadConfig(other)).schemaVersion).toBe(1);
	await expectEncrypted(box.library, customized);
});

it('keeps overrides out of linked sync and records only reviewed base publications and resets', async () => {
	await using box = await createSandbox();
	const {client, options, local, profile, peer, link} = await fixture(box);
	const other = await peer();
	await link('share', options);
	await link('join', other);
	const sync = (name: string) => vaultWorkflow(client(), {action: 'sync', file: name}, options);
	const inspect = async () => (await inspectProjectWorkflow(client(), options)).rows[0];
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	await sync('');
	await expect(sync(file)).rejects.toThrow(/linked base/);
	expect((await inspect())?.linkChange).toBeUndefined();
	expect(await readText(options.cwd, file)).toBe(customized);
	await profile({action: 'share', target: file});
	expect(await inspect()).toMatchObject({condition: 'same', linked: true});
	expect((await inspect())?.linkChange).toBeUndefined();
	await local(updated);
	expect((await inspect())?.linkChange).toBe('local');
	await profile({action: 'customize', target: file});
	await profile({action: 'reset', target: file});
	expect(await readText(options.cwd, file)).toBe(customized);
	expect((await inspect())?.linkChange).toBeUndefined();
});

it('rejects a stale profile publication when another member updates the linked base during review', async () => {
	await using box = await createSandbox();
	const {client, options, local, profile, view, peer, link} = await fixture(box);
	const other = await peer();
	await link('share', options);
	await link('join', other);
	await profile({action: 'create', name: 'Development'});
	await local(customized);
	await profile({action: 'customize', target: file});
	await writeFile(path.join(other.cwd, file), updated);
	const review: WorkflowUi['reviewSync'] = async (_, preview) => {
		const {signal} = new AbortController();
		expect(await preview(file, signal)).toMatchObject({before: base, after: customized});
		await addWorkflow(client(), [file], other);
		await expect(preview(file, signal)).rejects.toThrow(/changed/iu);
		return true;
	};
	const desktop = Object.assign(client(), {reviewSync: vi.fn(review)});
	await expect(profile({action: 'share', target: file}, desktop)).rejects.toThrow(/changed/iu);
	expect(desktop.reviewSync).toHaveBeenCalledOnce();
	expect(await view()).toMatchObject({current: 'Development', overrides: [file]});
	expect(await readText(options.cwd, file)).toBe(customized);
	await profile({action: 'switch', target: 'Shared'});
	expect(await readText(options.cwd, file)).toBe(updated);
	await profile({action: 'switch', target: 'Development'});
	expect(await readText(options.cwd, file)).toBe(customized);
});

it('persists approved restore addresses privately for members with identical project paths', async () => {
	await using box = await createSandbox();
	const origin = 'https://example.invalid/primary-source.git';
	const second = 'https://example.invalid/second-source.git';
	const mirror = 'https://example.invalid/approved-mirror.git';
	const {client, options, peer} = await fixture(box, origin);
	const other = await peer(second);
	await git(options.cwd, 'remote', 'add', 'mirror', mirror);
	const choose = (accept: boolean) =>
		configureRemoteWorkflow(client(accept), 'chooseRemote', options, {remote: 'mirror', address: mirror});
	const source = async (selected: typeof options) =>
		(await repositoryInfoWorkflow(selected, undefined, client())).source;
	expect(await source(options)).toBe(origin);
	await expect(choose(false)).rejects.toThrow(/cancel/iu);
	expect(await source(options)).toBe(origin);
	await choose(true);
	expect(await source(options)).toBe(mirror);
	expect(await source(other)).toBe(second);
	await expect(vaultWorkflow(client(), {action: 'share', file: 'remote-repo.txt'}, options)).rejects.toThrow(
		/reserved/iu,
	);
	expect((await inspectProjectWorkflow(client(), options)).rows.map(row => row.file)).toEqual([file]);
	await expectEncrypted(box.library, origin, second, mirror, 'remote-repo.txt');
});
