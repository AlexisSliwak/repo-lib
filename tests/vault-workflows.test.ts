import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {link, mkdir, readFile, readdir, rename, rm, rmdir, symlink, writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {expect, it, vi} from 'vitest';
import {createSandbox, FakeUi, git, initRepository, publishToBareRemote, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects, savedFiles} from './workflow-fixture.js';
import {activeConfig, loadConfig, loadConfigFile, saveConfig, workspaceRegistry} from '../src/core/config.js';
import * as configStore from '../src/core/config.js';
import {getPathType} from '../src/core/filesystem.js';
import {prepareTransfer} from '../src/core/backups.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {maxChunk, VaultDatabase, vaultDatabaseName} from '../src/core/vault-database.js';
import {libraryRead} from '../src/core/vault-io.js';
import {withVault} from '../src/core/vault-session.js';
import {activeVault} from '../src/core/vault-context.js';
import {isVaultRequest} from '../src/core/requests.js';
import {VAULT_DIRECTORY} from '../src/core/path-policy.js';
import {
	addWorkflow,
	checkProjectsWorkflow,
	cloneRepositoryWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	projectWorkflow,
	pullWorkflow,
	pushWorkflow,
	registerWorkflow,
	removeWorkflow,
	restoreWorkflow,
	repositoryInfoWorkflow,
	transferWorkflow,
	vaultWorkflow,
	workspaceWorkflow,
	type ReadReviewFile,
	type SyncReview,
	type WorkflowUi,
} from '../src/core/workflows.js';

const secret = 'isolated fixture — twenty-six';
const name = 'client-only file.txt';
const original = 'isolated sample content';
const database = (root: string) => path.join(root, VAULT_DIRECTORY, vaultDatabaseName);

class Client extends FakeUi {
	calls = 0;
	constructor(
		readonly vaultKeys = new VaultKeyring(),
		text: string[] = [],
		readonly password = secret,
	) {
		super({text, confirm: Array<boolean>(10).fill(true)});
	}
	async secret() {
		this.calls++;
		return this.password;
	}
}

async function fixture(box: Sandbox, extraFiles: string[] = []) {
	const ui = new Client(undefined, [box.library, box.worktree]);
	const a = box.options(path.join(box.worktree, 'app'));
	await initRepository(a.cwd);
	const config = await initWorkflow(ui, a);
	expect(ui.calls).toBe(2);
	expect(config.vault).toBeDefined();
	expect(ui.vaultKeys.has(config.vault!.id)).toBe(true);
	const files = [name, ...extraFiles];
	for (const file of files) await writeFile(path.join(a.cwd, file), original);
	await addWorkflow(ui, files, a);
	const b = {cwd: path.join(box.root, 'other', 'app'), configPath: path.join(box.root, 'other-config.json')};
	const joiner = new Client(ui.vaultKeys, [box.library, path.dirname(b.cwd)]);
	const peer = async () => {
		await initRepository(b.cwd);
		await vaultWorkflow(joiner, {action: 'link'}, b);
		await registerWorkflow(joiner, b);
		expect(joiner.calls).toBe(0);
		expect((await loadConfig(b)).vault?.member).not.toBe(config.vault?.member);
		return b;
	};
	const action = (
		action: 'share' | 'join' | 'detach' | 'sync',
		options: typeof a,
		file = name,
		client: WorkflowUi = ui,
	) => vaultWorkflow(client, action === 'join' ? {action, file: ''} : {action, file}, options);
	return {a, b, ui, peer, action, config, keys: ui.vaultKeys};
}

it('preserves active links on archive and makes an independent verified copy when reconnecting', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, keys, action} = await fixture(box);
	await action('share', a);
	const b = await peer();
	await action('join', b);
	expect((await inspectProjectWorkflow(ui, b)).rows[0]).toMatchObject({linked: true, condition: 'missing'});
	await restoreWorkflow(new Client(keys), b);
	await projectWorkflow(ui, {action: 'archive', target: 'app'}, a);
	expect(await loadConfig(a)).toMatchObject({schemaVersion: 3, archivedProjects: ['app']});
	await expect(registerWorkflow(ui, a)).rejects.toThrow(/archived/);
	await projectWorkflow(ui, {action: 'unarchive', target: 'app'}, a);
	expect((await inspectProjectWorkflow(ui, a)).rows[0]?.linked).toBe(true);
	const moved = box.options(path.join(box.worktree, 'moved'));
	await rename(a.cwd, moved.cwd);
	const request = {action: 'move', target: 'app', destination: 'moved'} as const;
	const fail = vi.spyOn(configStore, 'saveConfig').mockRejectedValueOnce(new Error('cannot save registration'));
	try {
		await expect(projectWorkflow(new Client(keys), request, a)).rejects.toThrow(/verified copy is saved/);
	} finally {
		fail.mockRestore();
	}
	expect((await loadConfig(a)).projects).toEqual(['app']);
	await projectWorkflow(new Client(keys), request, a);
	expect((await inspectProjectWorkflow(ui, moved)).rows[0]).toMatchObject({linked: false, condition: 'same'});
	expect((await inspectProjectWorkflow(ui, b)).rows[0]).toMatchObject({linked: true, condition: 'same'});
	await writeFile(path.join(b.cwd, name), 'peer change');
	await pushWorkflow(new Client(keys), b);
	await rm(path.join(moved.cwd, name));
	await restoreWorkflow(new Client(keys), moved);
	expect(await readText(moved.cwd, name)).toBe(original);
	const backup = path.join(box.root, 'moved-backup');
	const exporting = new Client(keys, [backup]);
	await vaultWorkflow(exporting, {action: 'backup'}, moved);
	expect(exporting.messagesOf('prompt:confirm')[0]).toContain('1 archived project');
	const checkouts = path.join(box.root, 'recovered-projects');
	await initRepository(path.join(checkouts, 'moved'));
	const restoring = new Client(keys, ['Recovered', backup, path.join(box.root, 'new-library'), checkouts]);
	await vaultWorkflow(restoring, {action: 'recover'}, moved);
	const recovered = await loadConfig(moved);
	expect(recovered.projects).toEqual(['moved']);
	expect(recovered.archivedProjects).toBeUndefined();
	expect(await savedFiles(restoring, box.options(path.join(checkouts, 'moved')))).toEqual([name]);
});

it('re-clones from the encrypted saved source without publishing or changing the saved copies', async () => {
	await using box = await createSandbox();
	const {a, keys, ui} = await fixture(box);
	const upstream = path.join(box.root, 'upstream');
	await initRepository(upstream);
	const bare = await publishToBareRemote(box, upstream);
	await git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
	await cloneRepositoryWorkflow(new Client(keys, [pathToFileURL(bare).href, 'site']), await loadConfig(a), a);
	const site = box.options(path.join(box.worktree, 'site'));
	await writeFile(path.join(site.cwd, name), original);
	await addWorkflow(ui, [name], site);
	await rm(site.cwd, {recursive: true});
	const revision = () => withVault(ui, a, async () => activeVault()!.revision);
	const before = await revision();
	await projectWorkflow(new Client(keys), {action: 'reclone', target: 'site'}, a);
	expect(await revision()).toBe(before);
	expect(await readText(site.cwd, 'tracked.txt')).toBe('tracked\n');
	expect((await inspectProjectWorkflow(ui, site)).rows[0]).toMatchObject({condition: 'missing'});
});

it('revalidates encrypted comparisons and discards the reader when the vault locks during approval', async () => {
	await using box = await createSandbox();
	const {a, ui, keys} = await fixture(box);
	await writeFile(path.join(a.cwd, name), 'a private local change');
	const {read} = await inspectProjectWorkflow(ui, a);
	const signal = new AbortController().signal;
	expect(await read(name, signal)).toMatchObject({
		kind: 'text',
		before: 'a private local change',
		after: original,
	});
	keys.clear();
	await expect(read(name, signal)).rejects.toThrow(/lock|changed|unlock/iu);
});

it('removes only this member’s linked copy and rejects a peer publication during review', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action} = await fixture(box);
	await action('share', a);
	const b = await peer();
	await action('join', b);
	await restoreWorkflow(ui, b);
	const other = path.join(b.cwd, name);
	expect(await readText(other)).toBe(original);
	const stale = new Client(ui.vaultKeys);
	stale.confirm = async message => {
		expect(message).toMatch(/Other members keep/);
		await writeFile(other, 'newer from peer');
		await pushWorkflow(ui, b);
		return true;
	};
	await expect(removeWorkflow(stale, name, a)).rejects.toThrow(/changed since this review/);
	expect(await savedFiles(ui, a)).toEqual([name]);
	await expect(restoreWorkflow(ui, a, {file: name, override: false, linked: false})).rejects.toThrow(/changed/);
	await removeWorkflow(ui, name, a, {override: false, linked: true});
	expect(await savedFiles(ui, a)).toEqual([]);
	expect(await readText(a.cwd, name)).toBe(original);
	expect(await savedFiles(ui, b)).toEqual([name]);
	await rm(other);
	await restoreWorkflow(ui, b, {file: name, override: false, linked: true});
	expect(await readText(other)).toBe('newer from peer');
	await action('join', a);
	expect((await inspectProjectWorkflow(ui, a)).rows[0]).toMatchObject({linked: true, linkChange: 'unknown'});
});

it('stores ciphertext only and keeps large, empty, ignored and binary files readable after locking', async () => {
	await using box = await createSandbox();
	const {a, ui, keys} = await fixture(box);
	await writeFile(path.join(a.cwd, '.gitignore'), 'secret.bin\n');
	await writeFile(path.join(a.cwd, 'secret.bin'), Buffer.alloc(524321, 249));
	await writeFile(path.join(a.cwd, 'empty'), Buffer.alloc(0));
	expect((await addWorkflow(ui, ['secret.bin', 'empty', 'tracked.txt'], a)).copied).toEqual(['empty', 'secret.bin']);
	expect(await readdir(box.library)).toEqual([VAULT_DIRECTORY]);
	expect(await readdir(path.dirname(database(box.library)))).toEqual([vaultDatabaseName]);
	const db = await readFile(database(box.library));
	for (const value of [secret, box.worktree, name, original, 'secret.bin', Buffer.alloc(64, 249)])
		expect(db.includes(value)).toBe(false);
	for (const value of [secret, name, original]) expect(await readText(box.configPath)).not.toContain(value);
	keys.clear();
	for (const f of ['empty', 'secret.bin']) await rm(path.join(a.cwd, f));
	await expect(savedFiles(new FakeUi(), a)).rejects.toThrow(/Unlock the library|protected/i);
	const wrong = new Client(keys, [], 'incorrect phrase');
	await expect(pullWorkflow(wrong, a)).rejects.toThrow(/authenticate/);
	expect(await readdir(a.cwd)).not.toContain('secret.bin');
	expect((await pullWorkflow(ui, a)).copied).toEqual(['empty', 'secret.bin']);
	expect(ui.calls).toBe(3);
	expect((await readFile(path.join(a.cwd, 'secret.bin'))).equals(Buffer.alloc(524321, 249))).toBe(true);
	expect((await readFile(path.join(a.cwd, 'empty'))).length).toBe(0);
	for (const op of ['export', 'import'] as const)
		await expect(transferWorkflow(ui, op, a)).rejects.toThrow(/encrypted/);
});

it('rechecks the vault after a Git update review before fast-forwarding and restoring a cloned project', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, keys} = await fixture(box);
	const b = await peer();
	const upstream = path.join(box.root, 'source');
	await initRepository(upstream);
	const bare = await publishToBareRemote(box, upstream);
	await git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
	const url = pathToFileURL(bare).href;
	await cloneRepositoryWorkflow(new Client(keys, [url, 'cloned']), await loadConfig(a), a);
	const child = {...a, cwd: path.join(box.worktree, 'cloned')};
	expect(await repositoryInfoWorkflow(child, undefined, ui)).toMatchObject({source: url, ready: true, branch: 'main'});
	const previous = await git(child.cwd, 'rev-parse', 'HEAD');
	const local = path.join(child.cwd, name);
	await writeFile(local, 'saved for the clone');
	await addWorkflow(ui, [name], child);
	await rm(local);
	await writeFile(path.join(upstream, 'tracked.txt'), 'new source');
	await git(upstream, 'commit', '-am', 'update tracked source');
	await git(upstream, 'push', 'origin', 'main');

	const racing = Object.assign(new Client(keys), {reviewSync: async () => true});
	racing.confirm = async prompt => {
		expect(prompt).toContain('Fast-forward');
		await writeFile(path.join(b.cwd, 'peer-file'), 'concurrent change');
		await addWorkflow(new Client(keys), ['peer-file'], b);
		return true;
	};
	await expect(pullWorkflow(racing, child)).rejects.toThrow(/changed since this review/i);
	expect(await git(child.cwd, 'rev-parse', 'HEAD')).toBe(previous);
	await expect(readFile(local)).rejects.toMatchObject({code: 'ENOENT'});
	expect(await savedFiles(ui, b)).toEqual(['peer-file']);

	const fresh = Object.assign(new Client(keys), {reviewSync: async () => true});
	expect((await pullWorkflow(fresh, child)).copied).toEqual([name]);
	expect(await readText(child.cwd, 'tracked.txt')).toBe('new source');
	expect(await readText(local)).toBe('saved for the clone');
	const db = await readFile(database(box.library));
	for (const value of [url, name, 'saved for the clone', 'concurrent change']) expect(db.includes(value)).toBe(false);
}, 60_000);

it('rejects attempts to supply a join path or a workspace name outside the desktop prompts', () => {
	expect(isVaultRequest({action: 'join', file: name})).toBe(false);
	expect(isVaultRequest({action: 'join', file: ''})).toBe(true);
	expect(isVaultRequest({action: 'link', name: 'Injected'})).toBe(false);
});

it('joins only a displayed offer for a registered project and leaves the checkout alone', async () => {
	await using box = await createSandbox();
	const {a, b, ui, keys, action} = await fixture(box);
	await initRepository(b.cwd);
	const address = 'https://example.invalid/peer.git';
	await git(b.cwd, 'remote', 'add', 'origin', address);
	await vaultWorkflow(new Client(keys, [box.library, path.dirname(b.cwd)]), {action: 'link'}, b);
	const version = () => withVault(ui, b, async () => activeVault()!.revision);
	const initial = await version();
	await expect(action('join', b)).rejects.toThrow(/not registered/i);
	expect((await loadConfig(b)).projects).toEqual([]);
	expect(await version()).toBe(initial);
	await registerWorkflow(ui, b);
	await expect(action('join', b)).rejects.toThrow(/no new shared files/iu);
	await action('share', a);

	const before = await readFile(b.configPath);
	const available = await version();
	for (const failure of ['cancel choice', 'invalid choice', 'decline link']) {
		const client = new Client(keys);
		if (failure === 'cancel choice')
			client.select = async () => {
				throw new Error('Selection cancelled');
			};
		if (failure === 'invalid choice') client.selectAnswers.push('not offered');
		client.confirm = async () => false;
		await expect(action('join', b, '', client)).rejects.toThrow(
			failure === 'invalid choice' ? /changed|review/i : /cancel/i,
		);
		expect(await readFile(b.configPath)).toEqual(before);
		expect(await version()).toBe(available);
		expect(await savedFiles(ui, b)).toEqual([]);
		expect(await readdir(b.cwd)).not.toContain(name);
	}
	const accept = new Client(keys);
	await action('join', b, '', accept);
	expect(accept.messagesOf('prompt:select')).toEqual(['Choose a shared file to join']);
	expect(accept.messagesOf('prompt:confirm')).toEqual([expect.stringContaining(name)]);
	expect(await savedFiles(ui, b)).toEqual([name]);
	expect((await repositoryInfoWorkflow(b, undefined, ui)).source).toBe(address);
	expect(await readdir(b.cwd)).not.toContain(name);
});

it('requires explicit sharing in both directions and keeps a detached copy after overwrite and tracked cleanup', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	expect(await savedFiles(ui, b)).toEqual([]);
	await vaultWorkflow(ui, {action: 'info'}, b);
	expect(ui.messagesOf('info').join('\n')).toContain(name);
	await expect(action('join', b, name, new FakeUi())).rejects.toThrow(/protected|prompt/);
	const no = new Client(ui.vaultKeys);
	no.confirm = async () => false;
	await expect(action('join', b, name, no)).rejects.toThrow(/cancel/i);
	expect(await savedFiles(ui, b)).toEqual([]);
	await action('join', b, '');
	expect(await readdir(b.cwd)).not.toContain(name);
	expect((await pullWorkflow(ui, b)).copied).toEqual([name]);
	await writeFile(path.join(b.cwd, name), 'updated by peer');
	await pushWorkflow(ui, b);
	expect(await readText(a.cwd, name)).toBe(original);
	expect((await inspectProjectWorkflow(ui, a)).rows).toMatchObject([
		{file: name, condition: 'different', linked: true},
	]);
	await action('detach', a);
	await writeFile(path.join(b.cwd, name), 'independent revision');
	await pushWorkflow(ui, b);
	await pullWorkflow(ui, a);
	expect(await readText(a.cwd, name)).toBe('updated by peer');
	await expect(action('join', a)).rejects.toThrow(/no new shared files/i);
	await git(b.cwd, 'add', '--', name);
	const cleanup = new Client(ui.vaultKeys);
	expect((await pushWorkflow(cleanup, b)).removed).toEqual([name]);
	expect(cleanup.reviews.at(-1)?.notice).toContain('other members');
	expect(await savedFiles(ui, b)).toEqual([]);
	expect(await savedFiles(ui, a)).toEqual([name]);
	expect((await inspectProjectWorkflow(ui, a)).rows[0]?.linked).toBe(false);
}, 45000);

it('syncs just joined files in both directions without changing the other checkout', async () => {
	await using box = await createSandbox();
	const second = 'second file';
	const {a, peer, action, keys} = await fixture(box, [second, 'private']);
	const b = await peer();
	for (const file of [name, second]) {
		await action('share', a, file);
		await action('join', b, file);
	}
	const client = new Client(keys);
	await action('sync', b, '', client);
	expect(await readText(b.cwd, name)).toBe(original);
	expect(await readdir(b.cwd)).not.toContain('private');
	await writeFile(path.join(a.cwd, name), 'from A');
	await writeFile(path.join(b.cwd, second), 'from B');
	await writeFile(path.join(a.cwd, 'private'), 'never send');
	await action('sync', b, second, client);
	expect(await readText(a.cwd, second)).toBe(original);
	const {rows} = await inspectProjectWorkflow(client, a);
	expect(rows).toContainEqual(expect.objectContaining({file: name, linkChange: 'local'}));
	expect(rows).toContainEqual(expect.objectContaining({file: second, linkChange: 'incoming'}));
	expect(rows.find(row => row.file === 'private')?.linkChange).toBeUndefined();
	const review = vi.fn(async (plan: SyncReview, read: ReadReviewFile) => {
		expect(plan).toMatchObject({
			direction: 'linked',
			publish: [name],
			replace: [second],
			create: [],
			removeFromLibrary: [],
		});
		for (const [file, after] of [
			[name, 'from A'],
			[second, 'from B'],
		] as const)
			expect(await read(file, new AbortController().signal)).toMatchObject({before: original, after});
		await expect(read('private', new AbortController().signal)).rejects.toThrow(/outside/);
		return [name];
	});
	await action('sync', a, '', Object.assign(new Client(keys), {reviewSync: review}));
	expect(review).toHaveBeenCalledOnce();
	expect(await readText(a.cwd, second)).toBe(original);
	expect(await readText(b.cwd, name)).toBe(original);
	await action('sync', a, '', client);
	await action('sync', b, '', client);
	expect(await readText(a.cwd, second)).toBe('from B');
	expect(await readText(b.cwd, name)).toBe('from A');
	expect((await inspectProjectWorkflow(client, a)).rows.find(row => row.file === 'private')?.condition).toBe(
		'different',
	);
	expect((await inspectProjectWorkflow(client, b)).rows.every(row => row.condition === 'same')).toBe(true);
});

it('never guesses a winner for conflicting edits and requires a separate confirmation after choosing a side', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	const client = new Client(keys);
	await pullWorkflow(client, b);
	await writeFile(path.join(b.cwd, name), 'save from B');
	await pushWorkflow(client, b);
	await writeFile(path.join(a.cwd, name), 'save from A');
	const {rows} = await inspectProjectWorkflow(client, a);
	expect(rows[0]).toMatchObject({linkChange: 'conflict'});
	const blocked = new Client(keys);
	await action('sync', a, '', blocked);
	expect(blocked.messagesOf('warning').join(' ')).toContain('Both copies changed');
	expect(blocked.messagesOf('prompt:select')).toEqual([]);
	await action('sync', a, name, blocked);
	expect(blocked.messagesOf('prompt:select')).toHaveLength(1);
	expect(blocked.messagesOf('prompt:confirm')).toEqual([]);
	for (const choice of ['local', 'incoming']) {
		const cancel = new Client(keys);
		cancel.selectAnswers.push(choice);
		cancel.reviewSync = async () => false;
		await expect(action('sync', a, name, cancel)).rejects.toThrow(/cancel/i);
	}
	expect(await readText(a.cwd, name)).toBe('save from A');
	expect((await inspectProjectWorkflow(client, b)).rows[0]?.condition).toBe('same');
	const reviewer = Object.assign(new Client(keys), {
		reviewSync: async (plan: SyncReview) => {
			expect(plan.atRisk).toEqual([name]);
			return false;
		},
	});
	await expect(pushWorkflow(reviewer, a)).rejects.toThrow(/cancel/i);
	await expect(pullWorkflow(reviewer, a)).rejects.toThrow(/cancel/i);
	const winner = new Client(keys);
	winner.selectAnswers.push('local');
	await action('sync', a, name, winner);
	expect((await inspectProjectWorkflow(client, b)).rows[0]?.linkChange).toBe('incoming');
	expect(await readText(b.cwd, name)).toBe('save from B');
	await action('sync', b, name, client);
	expect(await readText(b.cwd, name)).toBe('save from A');
});

it('requires a choice for a pre-existing checkout and remembers matching bytes only after approval', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await writeFile(path.join(b.cwd, name), 'independent');
	await action('join', b);
	const client = new Client(keys);
	const change = async () => (await inspectProjectWorkflow(client, b)).rows[0]?.linkChange;
	expect(await change()).toBe('unknown');
	await action('sync', b, '', client);
	expect(await readText(b.cwd, name)).toBe('independent');
	await writeFile(path.join(b.cwd, name), original);
	expect(await change()).toBe('match');
	const matchReview = vi.fn(async (plan: SyncReview) => {
		expect(plan.remember).toEqual([name]);
		expect(plan.replace).toEqual([]);
		return false;
	});
	await expect(action('sync', b, '', Object.assign(new Client(keys), {reviewSync: matchReview}))).rejects.toThrow(
		/cancel/i,
	);
	expect(await change()).toBe('match');
	await action('sync', b, name, client);
	expect(await change()).toBeUndefined();
	await action('sync', b, '', client);
	expect(client.messagesOf('success').at(-1)).toMatch(/nothing to sync/i);
	await writeFile(path.join(b.cwd, name), 'after match');
	expect(await change()).toBe('local');
	await writeFile(path.join(a.cwd, name), 'new peer edit');
	await action('sync', a, name, client);
	client.selectAnswers.push('incoming');
	await action('sync', b, name, client);
	expect(await readText(b.cwd, name)).toBe('new peer edit');
	expect(await change()).toBeUndefined();
	await action('detach', b, name, client);
	await expect(action('sync', b, name, client)).rejects.toThrow(/linked base/i);
});

it('rejects a stale linked preview and approval after a peer publishes under another configuration', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	const client = new Client(keys);
	await action('sync', b, name, client);
	await writeFile(path.join(a.cwd, name), 'unpublished');
	const review = vi.fn(async (_plan: SyncReview, read: ReadReviewFile) => {
		expect(await read(name, new AbortController().signal)).toMatchObject({before: original, after: 'unpublished'});
		await writeFile(path.join(b.cwd, name), 'competing change');
		await action('sync', b, name, client);
		await expect(read(name, new AbortController().signal)).rejects.toThrow(/changed since this review/i);
		return [name];
	});
	await expect(action('sync', a, name, Object.assign(new Client(keys), {reviewSync: review}))).rejects.toThrow(
		/changed since this review/i,
	);
	expect(review).toHaveBeenCalledOnce();
	expect(await readText(a.cwd, name)).toBe('unpublished');
	expect((await inspectProjectWorkflow(client, a)).rows[0]?.linkChange).toBe('conflict');
	expect((await inspectProjectWorkflow(client, b)).rows[0]?.condition).toBe('same');
});

it('publishes exactly one of two simultaneous linked updates and leaves the losing edit in conflict', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	await action('sync', b);
	const reviewSync = concurrentApprovals();
	const work = [a, b];
	const edits = ['client A', 'client B'];
	const results = await Promise.allSettled(
		work.map(async (options, index) => {
			await writeFile(path.join(options.cwd, name), edits[index]!);
			await action('sync', options, name, Object.assign(new Client(keys), {reviewSync}));
		}),
	);
	expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
	for (const [index, result] of results.entries()) {
		const options = work[index]!;
		expect(await readText(options.cwd, name)).toBe(edits[index]);
		const {rows} = await inspectProjectWorkflow(new Client(keys), options);
		if (result.status === 'fulfilled') expect(rows[0]?.condition).toBe('same');
		else {
			expect(result.reason).toBeInstanceOf(Error);
			expect(rows[0]?.linkChange).toBe('conflict');
		}
	}
});

it('reports ordinary restores already on disk when the encrypted match cannot be committed', async () => {
	await using box = await createSandbox();
	const {a, ui, action} = await fixture(box);
	await action('share', a);
	await rm(path.join(a.cwd, name));
	const publish = vi.spyOn(VaultDatabase.prototype, 'publish').mockRejectedValueOnce(new Error('failed commit'));
	try {
		await expect(pullWorkflow(ui, a)).rejects.toThrow('failed commit');
	} finally {
		publish.mockRestore();
	}
	expect(await readText(a.cwd, name)).toBe(original);
	expect(ui.messagesOf('warning').some(line => line.includes('Already copied') && line.includes(name))).toBe(true);
	expect((await pullWorkflow(ui, a)).copied).toEqual([]);
});

it('redacts private override paths that become unsafe while a linked sync is open', async () => {
	await using box = await createSandbox();
	const {a, ui, keys, action} = await fixture(box);
	await action('share', a);
	await profileWorkflow(ui, {action: 'create', name: 'Local'}, a);
	const hidden = path.join(a.cwd, 'hidden-folder');
	await mkdir(hidden);
	await writeFile(path.join(hidden, 'hidden-name'), 'private');
	await addWorkflow(ui, ['hidden-folder/hidden-name'], a);
	await writeFile(path.join(a.cwd, name), 'edited');
	const client = Object.assign(new Client(keys), {
		reviewSync: async () => {
			await initRepository(hidden);
			return true;
		},
	});
	await expect(action('sync', a, '', client)).rejects.toThrow(/^Cannot safely check linked files/);
	expect(JSON.stringify(client.messages)).not.toMatch(/hidden-folder|hidden-name/);
	expect(await readText(a.cwd, name)).toBe('edited');
});

it('yields between encrypted chunks so pending cancellation can interrupt an in-memory copy', async () => {
	await using box = await createSandbox();
	const {a, ui} = await fixture(box);
	await writeFile(path.join(a.cwd, name), Buffer.alloc(maxChunk * 4, 42));
	await addWorkflow(ui, [name], a);
	const controller = new AbortController();
	const cancelled = new Error('stop during copy');
	let read = 0;
	const stream = withVault(ui, a, async () => {
		for await (const part of libraryRead(path.join(box.library, 'app', name), controller.signal)) {
			read += part.length;
			if (read === maxChunk) setImmediate(() => controller.abort(cancelled));
		}
	});
	await expect(stream).rejects.toBe(cancelled);
	expect(read).toBe(maxChunk);
});

it('reports encrypted byte progress before a large backup file finishes and cancels before publication', async () => {
	await using box = await createSandbox();
	const {a, ui, keys} = await fixture(box);
	await writeFile(path.join(a.cwd, name), Buffer.alloc(maxChunk * 4, 17));
	await addWorkflow(ui, [name], a);
	const controller = new AbortController();
	const backup = path.join(box.root, 'partial-backup');
	const client = Object.assign(new Client(keys, [backup], 'synthetic backup secret'), {
		signal: controller.signal,
		progress: (label: string) => {
			if (/^Copying.*0 of 1 file.*256\.0 KiB/.test(label)) controller.abort(new Error('stopped mid-file'));
		},
	});
	await expect(vaultWorkflow(client, {action: 'backup'}, a)).rejects.toThrow('stopped mid-file');
	expect(client.messagesOf('success')).toEqual([]);
	expect(client.messagesOf('warning').join(' ')).toContain(backup);
	const incomplete = new DatabaseSync(database(backup), {readOnly: true});
	try {
		expect(incomplete.prepare('SELECT count(*) AS remaining FROM chunks').get()).toMatchObject({remaining: 0});
	} finally {
		incomplete.close();
	}
	expect(await savedFiles(ui, a)).toEqual([name]);
	expect((await loadConfig(a)).libraryRoot).toBe(box.library);
});

it('reports completed local replacements if the encrypted batch rolls back, then recovers without another overwrite', async () => {
	await using box = await createSandbox();
	const incoming = 'other file';
	const {a, peer, keys, action} = await fixture(box, [incoming]);
	const b = await peer();
	for (const file of [name, incoming]) {
		await action('share', a, file);
		await action('join', b, file);
	}
	const client = new Client(keys);
	await action('sync', b, '', client);
	await writeFile(path.join(a.cwd, name), 'A edit');
	await writeFile(path.join(b.cwd, incoming), 'B edit');
	await action('sync', b, incoming, client);
	const publish = vi.spyOn(VaultDatabase.prototype, 'publish').mockRejectedValueOnce(new Error('failed commit'));
	try {
		await expect(action('sync', a, '', client)).rejects.toThrow('failed commit');
	} finally {
		publish.mockRestore();
	}
	expect(await readText(a.cwd, incoming)).toBe('B edit');
	expect(client.messagesOf('warning').join(' ')).toContain(incoming);
	expect((await inspectProjectWorkflow(client, b)).rows.every(row => row.condition === 'same')).toBe(true);
	const {rows} = await inspectProjectWorkflow(client, a);
	expect(rows.find(row => row.file === name)?.linkChange).toBe('local');
	expect(rows.find(row => row.file === incoming)?.linkChange).toBe('match');
	await action(
		'sync',
		a,
		'',
		Object.assign(new Client(keys), {
			reviewSync: async (plan: SyncReview) => {
				expect(plan).toMatchObject({remember: [incoming], publish: [name], replace: [], create: []});
				return true;
			},
		}),
	);
	expect((await inspectProjectWorkflow(client, a)).rows.every(row => !row.linkChange)).toBe(true);
});

it('rejects a file edited, staged, replaced with a symlink or redirected into a nested project after approval', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	const file = 'folder/item';
	await mkdir(path.join(a.cwd, 'folder'));
	await writeFile(path.join(a.cwd, file), original);
	await addWorkflow(new Client(keys), [file], a);
	await action('share', a, file);
	await action('join', b, file);
	const local = path.join(b.cwd, file);
	const changed = async (edit: () => Promise<unknown>) => {
		const reviewSync = vi.fn(async () => {
			await edit();
			return [file];
		});
		await expect(action('sync', b, file, Object.assign(new Client(keys), {reviewSync}))).rejects.toThrow(
			/changed|nested|tracked|symbolic/i,
		);
		expect(reviewSync).toHaveBeenCalledOnce();
	};
	await mkdir(path.dirname(local));
	await changed(() => writeFile(local, 'new local file'));
	expect(await readText(local)).toBe('new local file');
	await rm(local);
	await changed(async () => {
		await writeFile(local, 'staged');
		await git(b.cwd, 'add', '--', file);
		await rm(local);
	});
	await git(b.cwd, 'rm', '--cached', '-f', '--', file);
	const external = path.join(box.root, 'external');
	await mkdir(external);
	await writeFile(path.join(external, 'item'), 'outside');
	await changed(async () => {
		await rmdir(path.dirname(local));
		await symlink(external, path.dirname(local), process.platform === 'win32' ? 'junction' : 'dir');
	});
	expect(await readText(external, 'item')).toBe('outside');
	await rm(path.dirname(local));
	await changed(() => initRepository(path.dirname(local)));
	await expect(readFile(local)).rejects.toMatchObject({code: 'ENOENT'});
});

function concurrentApprovals() {
	let arrivals = 0;
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	return async () => {
		if (++arrivals === 2) release();
		await gate;
		return true;
	};
}

it('allows just one configuration to link the same worktree after simultaneous approvals', async () => {
	await using box = await createSandbox();
	const {a, b, keys, ui} = await fixture(box);
	await initRepository(b.cwd);
	const configs = [b, {...b, configPath: path.join(box.root, 'competing.json')}];
	const approve = concurrentApprovals();
	const client = () => new Client(keys, [box.library, path.dirname(b.cwd)]);
	const attempts = await Promise.allSettled(
		configs.map(async options => {
			const runner = client();
			runner.confirm = approve;
			return vaultWorkflow(runner, {action: 'link'}, options);
		}),
	);
	expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
	const loser = attempts.findIndex(result => result.status === 'rejected');
	expect(attempts[loser]).toMatchObject({reason: {message: expect.stringMatching(/changed since this review|busy/)}});
	const winner = configs[1 - loser]!;
	const rejected = configs[loser]!;
	await expect(readFile(rejected.configPath)).rejects.toMatchObject({code: 'ENOENT'});
	for (const options of configs)
		await expect(readdir(options.configPath + '.sync-lock')).rejects.toMatchObject({code: 'ENOENT'});
	const retry = client();
	await expect(vaultWorkflow(retry, {action: 'link'}, rejected)).rejects.toThrow(/overlap/i);
	expect(retry.messagesOf('prompt:confirm')).toEqual([]);
	await registerWorkflow(ui, winner);
	expect(await savedFiles(ui, winner)).toEqual([]);
	expect(await savedFiles(ui, a)).toEqual([name]);
}, 45_000);

it('confines each operation to one member during overlapping async work and handles two simultaneous approvals', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action, keys} = await fixture(box);
	const b = await peer();
	await writeFile(path.join(b.cwd, name), 'B independent');
	await addWorkflow(ui, [name], b);
	await action('share', a);
	await expect(action('join', b)).rejects.toThrow(/no new shared files/i);
	const clients = [a, b, a, b, a, b];
	const results = await Promise.all(
		clients.map(async options => {
			const {rows} = await inspectProjectWorkflow(ui, options);
			return [rows[0]?.condition, rows[0]?.linked];
		}),
	);
	expect(results).toEqual(clients.map(client => ['same', client === a]));
	for (const option of [a, b])
		await writeFile(path.join(option.cwd, name), 'revised ' + path.basename(option.configPath));
	const approve = concurrentApprovals();
	const racing = () =>
		Object.assign(new Client(keys), {
			reviewSync: async (plan: SyncReview) => {
				expect(plan.replace).toEqual([name]);
				return approve();
			},
		});
	const attempts = await Promise.allSettled([pushWorkflow(racing(), a), pushWorkflow(racing(), b)]);
	expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1);
	const other = attempts.findIndex(item => item.status === 'rejected');
	expect(attempts[other]).toMatchObject({reason: {message: expect.stringMatching(/changed since this review|busy/)}});
	expect((await inspectProjectWorkflow(ui, other ? b : a)).rows[0]?.condition).toBe('different');
	expect((await inspectProjectWorkflow(ui, other ? a : b)).rows[0]?.condition).toBe('same');
}, 45000);

it('rejects a stale comparison, sharing approval, and desktop batch after member, owner or key changes', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action, keys} = await fixture(box);
	const b = await peer();
	await writeFile(path.join(a.cwd, name), 'new local bytes');
	const {signal} = new AbortController();
	const comparison = await inspectProjectWorkflow(ui, a);
	expect(await comparison.read(name, signal)).toMatchObject({after: original});
	const before = new Client(keys);
	before.confirm = async () => {
		await writeFile(path.join(b.cwd, 'other'), 'peer');
		await addWorkflow(ui, ['other'], b);
		return true;
	};
	await expect(action('share', a, name, before)).rejects.toThrow(/changed since this review/);
	await expect(comparison.read(name, signal)).rejects.toThrow(/changed since this review/);
	expect((await inspectProjectWorkflow(ui, a)).rows[0]?.linked).toBe(false);
	const current = await loadConfig(a);
	const wrong = {...current, vault: (await loadConfig(b)).vault!};
	await expect(
		checkProjectsWorkflow(
			ui,
			wrong,
			() => {
				throw new Error('stale results released');
			},
			a,
		),
	).rejects.toThrow(/workspace changed/);
	const ready = await inspectProjectWorkflow(ui, a);
	keys.clear();
	await expect(ready.read(name, signal)).rejects.toThrow(/changed since this review/);
	await vaultWorkflow(ui, {action: 'info'}, a);
	await expect(ready.read(name, signal)).rejects.toThrow(/changed since this review/);
});

it('refuses changed Git ownership and unsafe join paths, without replacing a private saved slot', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action, keys} = await fixture(box);
	const b = await peer();
	for (const file of [
		'.GiT/HEAD',
		'remote-repo.txt',
		'../a',
		'./name',
		'/absolute',
		'a//b',
		'.repo-lib-profiles/hidden',
		'.REPO-LIB-VAULT/test',
	]) {
		await expect(action('share', a, file)).rejects.toThrow(/project-relative|reserved/);
	}
	const edited = new Client(keys);
	edited.confirm = async () => {
		await git(a.cwd, 'add', '--', name);
		return true;
	};
	await expect(action('share', a, name, edited)).rejects.toThrow(/tracked/i);
	await git(a.cwd, 'reset', '--', name);
	await action('share', a);
	await writeFile(path.join(b.cwd, name), 'new source');
	await git(b.cwd, 'add', '--', name);
	await expect(action('join', b)).rejects.toThrow(/tracked/i);
	expect(await savedFiles(ui, b)).toEqual([]);
});

it('protects another configuration’s worktree against credentials, config files and backup destinations', async () => {
	await using box = await createSandbox();
	const {a, ui, keys, peer} = await fixture(box);
	const other = await peer();
	const root = path.dirname(other.cwd);
	const backup = path.join(root, 'backup');
	await expect(vaultWorkflow(new Client(keys, [backup]), {action: 'backup'}, a)).rejects.toThrow(/other worktree/iu);
	expect(await readdir(root)).toEqual(['app']);
	const otherConfig = path.join(root, 'other-config.json');
	await writeFile(otherConfig, await readFile(a.configPath));
	await expect(savedFiles(ui, {...a, configPath: otherConfig})).rejects.toThrow(/config/iu);
	const key = path.join(root, 'automation.txt');
	await writeFile(key, secret, {mode: 0o600});
	// A warm key cache must not allow this placement even without another read.
	await expect(savedFiles(ui, {...a, env: {REPO_LIB_KEY_FILE: key}})).rejects.toThrow(/key file|REPO_LIB_KEY_FILE/iu);
	if (process.platform !== 'win32') {
		keys.clear();
		await expect(savedFiles(ui, {...a, env: {REPO_LIB_KEY_FILE: key}})).rejects.toThrow(/key file|REPO_LIB_KEY_FILE/iu);
	}
	expect(await savedFiles(ui, a)).toEqual([name]);
});

it('refuses to move a linked file into a separately registered child project', async () => {
	await using box = await createSandbox();
	const {a, ui, action} = await fixture(box);
	const child = path.join(a.cwd, 'child');
	await mkdir(child);
	await writeFile(path.join(child, name), original);
	await addWorkflow(ui, ['child/' + name], a);
	await action('share', a, 'child/' + name);
	await initRepository(child);
	await expect(registerWorkflow(ui, {...a, cwd: child})).rejects.toThrow(/linked file.*different project/iu);
	expect((await loadConfig(a)).projects).toEqual(['app']);
	expect(await readText(child, name)).toBe(original);
});

it.each(['linked', 'detached'])(
	'discards a stale %s reader when a peer commits between authenticated chunks',
	async membership => {
		await using box = await createSandbox();
		const {a, ui, peer, action, keys} = await fixture(box);
		const b = await peer();
		const before = Buffer.concat([Buffer.alloc(maxChunk, 1), Buffer.alloc(maxChunk, 2), Buffer.of(3)]);
		const after = Buffer.alloc(before.length, 4);
		const local = path.join(a.cwd, name);
		await writeFile(local, before);
		await addWorkflow(ui, [name], a);
		await action('share', a);
		await action('join', b);
		const detached = membership === 'detached';
		if (detached) await action('detach', a);

		const received: Buffer[] = [];
		const read = withVault(ui, a, async () => {
			for await (const part of libraryRead(path.join(box.library, 'app', name))) {
				received.push(part);
				if (received.length === 1) {
					await writeFile(path.join(b.cwd, name), after);
					await addWorkflow(new Client(keys), [name], b);
				}
			}
		});
		await expect(read).rejects.toThrow(/changed since this review/i);
		// Only the detached reader retains access to the old tail. Even then
		// the final guard discards the completed read from the stale review.
		expect(received.length).toBe(detached ? 3 : 1);
		expect(Buffer.concat(received).equals(detached ? before : before.subarray(0, maxChunk))).toBe(true);
		expect((await readFile(local)).equals(before)).toBe(true);
		await rm(local);
		await pullWorkflow(ui, a);
		expect((await readFile(local)).equals(detached ? before : after)).toBe(true);
	},
	45_000,
);

it('identifies a stale backup when a peer replaces the last reference to a reviewed chunk', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action, keys} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	const previous = await readFile(a.configPath);
	const target = path.join(box.root, 'interrupted-backup');
	const backup = new Client(keys, [target]);
	let updated = false;
	backup.busy = async <T>(message: string, operation: () => Promise<T>) => {
		const result = await operation();
		if (message.startsWith('Encrypting')) {
			await writeFile(path.join(b.cwd, name), 'saved during the backup');
			await addWorkflow(new Client(keys), [name], b);
			updated = true;
		}
		return result;
	};
	await expect(vaultWorkflow(backup, {action: 'backup'}, a)).rejects.toThrow(/changed since this review/i);
	expect(updated).toBe(true);
	expect(backup.messagesOf('success')).toEqual([]);
	expect(backup.messagesOf('warning').join(' ')).toContain(target);
	expect(await readFile(a.configPath)).toEqual(previous);
	expect(await readText(a.cwd, name)).toBe(original);
	await pullWorkflow(ui, a);
	expect(await readText(a.cwd, name)).toBe('saved during the backup');
}, 45_000);

it('publishes a checked snapshot into an independent encrypted backup, omitting private peers and live links', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, action, keys} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	await writeFile(path.join(b.cwd, 'private-peer'), 'never in A');
	await addWorkflow(ui, ['private-peer'], b);
	const large = Buffer.alloc(464871, 52);
	await writeFile(path.join(a.cwd, 'large'), large);
	await addWorkflow(ui, ['large'], a);
	const backup = path.join(box.root, 'backup');
	const destination = path.join(box.root, 'recovered');
	const worktree = path.join(box.root, 'recovery-checkouts');
	const recovery = box.options(path.join(worktree, 'app'));
	await initRepository(recovery.cwd);
	await writeFile(path.join(recovery.cwd, name), 'preexisting local bytes');
	const backupProgress: string[] = [];
	const exporting = Object.assign(new Client(keys, [backup], 'synthetic backup secret'), {
		progress: (text: string) => backupProgress.push(text),
	});
	await vaultWorkflow(exporting, {action: 'backup'}, a);
	expect(backupProgress.join(' ')).toMatch(/Verifying encrypted copy.*2 of 2 files.*Rechecking source.*2 of 2 files/u);
	await expect(vaultWorkflow(new Client(keys, ['Wrong', backup, worktree]), {action: 'link'}, a)).rejects.toThrow(
		/authenticate/,
	);
	const recoveryProgress: string[] = [];
	const restore = Object.assign(new Client(keys, ['Recovered', backup, destination, worktree]), {
		progress: (text: string) => recoveryProgress.push(text),
		secret: async (message: string) =>
			message.startsWith('Unlock') ? 'synthetic backup secret' : 'new independent library secret',
	});
	await vaultWorkflow(restore, {action: 'recover'}, recovery);
	expect(recoveryProgress.join(' ')).toMatch(
		/Verifying encrypted copy.*2 of 2 files.*Rechecking source.*2 of 2 files/u,
	);
	const registry = workspaceRegistry(await loadConfigFile(a));
	expect(registry.workspaces).toHaveLength(2);
	expect(activeConfig(registry).vault?.id).not.toBe(registry.workspaces[0]!.config.vault?.id);
	expect(await readText(recovery.cwd, name)).toBe('preexisting local bytes');
	expect(await savedFiles(restore, recovery)).toEqual([name, 'large']);
	expect((await inspectProjectWorkflow(restore, recovery)).rows.map(row => row.linked)).toEqual([false, false]);
	await pullWorkflow(restore, recovery);
	expect(await readText(recovery.cwd, name)).toBe(original);
	expect((await readFile(path.join(recovery.cwd, 'large'))).equals(large)).toBe(true);
	await workspaceWorkflow(ui, {action: 'switch', target: 'Default'}, a);
	expect((await loadConfig(a)).libraryRoot).toBe(box.library);
	expect(await savedFiles(ui, b)).toEqual([name, 'private-peer']);
}, 60000);

async function interruptSelection(action: () => Promise<unknown>) {
	const save = vi
		.spyOn(configStore, 'saveWorkspaceRegistry')
		.mockRejectedValueOnce(new Error('synthetic selection failure'));
	try {
		await expect(action()).rejects.toThrow(/repeat the same setup/iu);
	} finally {
		save.mockRestore();
	}
}

it('resumes only a matching enrollment after an interrupted setup and never replays approval', async () => {
	await using box = await createSandbox();
	const a = box.options(path.join(box.worktree, 'app'));
	await initRepository(a.cwd);
	const start = (ui = new Client(undefined, [box.library, box.worktree]), options = a) =>
		vaultWorkflow(ui, {action: 'create'}, options);
	await interruptSelection(() => start());
	await expect(loadConfig(a)).rejects.toThrow();
	const before = await readFile(database(box.library));
	await expect(
		start(new Client(undefined, [box.library, box.worktree]), {
			...a,
			configPath: path.join(box.root, 'different.json'),
		}),
	).rejects.toThrow(/does not match/iu);
	const declined = new Client(undefined, [box.library, box.worktree]);
	declined.confirm = async () => false;
	await expect(start(declined)).rejects.toThrow(/cancel/iu);
	expect(await readFile(database(box.library))).toEqual(before);
	const ui = new Client(undefined, [box.library, box.worktree]);
	await start(ui);
	expect(ui.messagesOf('prompt:confirm').join(' ')).toMatch(/finish the earlier setup/iu);
	expect((await loadConfig(a)).libraryRoot).toBe(box.library);
	await expect(prepareTransfer(await loadConfigFile(a), path.join(box.root, 'plain'))).rejects.toThrow(
		/encrypted backup/iu,
	);
});

it('recovers the original private link when its first selection failed before another member wrote', async () => {
	await using box = await createSandbox();
	const {a, b, ui, keys} = await fixture(box);
	await initRepository(b.cwd);
	const originalWorktree = path.join(box.root, 'original');
	const originalLibrary = path.join(box.root, 'original-files');
	await mkdir(originalWorktree);
	await mkdir(originalLibrary);
	await saveConfig({worktreeRoot: originalWorktree, libraryRoot: originalLibrary, projects: []}, b);
	const connect = (alias = 'Secondary') =>
		vaultWorkflow(new Client(keys, [alias, box.library, path.dirname(b.cwd)]), {action: 'link'}, b);
	await interruptSelection(() => connect());
	await writeFile(path.join(a.cwd, name), 'new saved version');
	await addWorkflow(ui, [name], a);
	await expect(connect('Another')).rejects.toThrow(/overlap/iu);
	await connect();
	await registerWorkflow(ui, b);
	expect(await savedFiles(ui, b)).toEqual([]);
	const read = await inspectProjectWorkflow(ui, a);
	expect(read.rows).toMatchObject([{file: name, condition: 'same'}]);
});

it('finishes interrupted recovery with the separate backup and working-library passphrases', async () => {
	await using box = await createSandbox();
	const {a, keys} = await fixture(box);
	const backup = path.join(box.root, 'independent');
	const restored = path.join(box.root, 'restored');
	const root = path.join(box.root, 'other-worktree');
	const options = {cwd: path.join(root, 'app'), configPath: path.join(box.root, 'restore.json')};
	await initRepository(options.cwd);
	const sourceSecret = 'different backup credentials';
	const librarySecret = 'different library credentials';
	await vaultWorkflow(new Client(keys, [backup], sourceSecret), {action: 'backup'}, a);
	const prompts: string[] = [];
	const recover = () =>
		vaultWorkflow(
			Object.assign(new Client(undefined, [backup, restored, root]), {
				secret: async (question: string) => {
					prompts.push(question);
					return question.includes('backup') ? sourceSecret : librarySecret;
				},
			}),
			{action: 'recover'},
			options,
		);
	await interruptSelection(recover);
	await expect(loadConfig(options)).rejects.toThrow();
	prompts.length = 0;
	await recover();
	expect(prompts).toEqual(['Unlock encrypted library', 'Unlock encrypted backup']);
	await expect(savedFiles(new Client(undefined, [], sourceSecret), options)).rejects.toThrow(/authenticate/iu);
	expect(await savedFiles(new Client(undefined, [], librarySecret), options)).toEqual([name]);
	await expect(readFile(path.join(options.cwd, name))).rejects.toMatchObject({code: 'ENOENT'});
	await pullWorkflow(new Client(undefined, [], librarySecret), options);
	expect(await readText(options.cwd, name)).toBe(original);
}, 60_000);

it('keeps excluded archived associations with the original plaintext library when encrypting a workspace', async () => {
	await using box = await createSandbox();
	const active = await createProjectPair(box);
	const retired = await createProjectPair(box, 'retired');
	await registerProjects(box, ['project', 'retired']);
	await writeFile(path.join(active.library, name), original);
	await writeFile(path.join(retired.library, name), 'excluded');
	const ui = new Client();
	await profileWorkflow(ui, {action: 'create', name: 'Retained'}, box.options(retired.project));
	await projectWorkflow(ui, {action: 'archive', target: 'retired'}, box);
	await rm(retired.project, {recursive: true});
	const previous = await loadConfig(box);
	const destination = path.join(box.root, 'encrypted');
	const client = new Client(undefined, [destination]);
	const options = box.options(active.project);
	await vaultWorkflow(client, {action: 'encrypt'}, options);
	expect(client.messagesOf('prompt:confirm').join(' ')).toContain('Archived files remain in the plaintext library');
	const backup = (await readdir(path.dirname(box.configPath))).filter(item => item.startsWith('before-encryption-'));
	expect(backup).toHaveLength(1);
	const originalOptions = {...options, configPath: path.join(path.dirname(box.configPath), backup[0]!)};
	expect(await loadConfig(originalOptions)).toEqual(previous);
	expect(await loadConfig(options)).toMatchObject({libraryRoot: destination, projects: ['project'], schemaVersion: 1});
	expect((await loadConfig(options)).archivedProjects).toBeUndefined();
	expect(await savedFiles(client, options)).toEqual([name]);
	await withVault(client, options, async () => {
		expect(await getPathType(path.join(destination, 'retired'))).toBe('missing');
	});
	await projectWorkflow(ui, {action: 'unarchive', target: 'retired'}, originalOptions);
	expect((await loadConfig(originalOptions)).profiles).toEqual(previous.profiles);
	expect(await readText(retired.library, name)).toBe('excluded');
});

it('resumes an encrypted migration only with the same verified plaintext input', async () => {
	await using box = await createSandbox();
	const a = box.options(box.worktree);
	await initRepository(a.cwd);
	await mkdir(box.library);
	const previous = await saveConfig({worktreeRoot: box.worktree, libraryRoot: box.library, projects: ['.']}, a);
	await writeFile(path.join(box.library, name), original);
	const destination = path.join(box.root, 'migrated');
	const run = () => vaultWorkflow(new Client(undefined, [destination]), {action: 'encrypt'}, a);
	await interruptSelection(run);
	expect(await loadConfig(a)).toEqual(previous);
	const before = await readFile(database(destination));
	await writeFile(path.join(box.library, name), 'changed');
	await expect(run()).rejects.toThrow(/does not match/iu);
	expect(await readFile(database(destination))).toEqual(before);
	await writeFile(path.join(box.library, name), original);
	await run();
	expect((await loadConfig(a)).libraryRoot).toBe(destination);
	expect(await readText(box.library, name)).toBe(original);
	await pullWorkflow(new Client(), a);
	expect(await readText(a.cwd, name)).toBe(original);
});

it('retains the original and rejects a plaintext migration if a saved file changes during approval', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const a = box.options(box.worktree);
	await initRepository(a.cwd);
	await saveConfig({worktreeRoot: box.worktree, libraryRoot: box.library, projects: ['.']}, a);
	await writeFile(path.join(box.library, name), original);
	const previous = await readFile(a.configPath);
	const destination = path.join(box.root, 'new-encrypted');
	const ui = new Client(undefined, [destination]);
	ui.confirm = async () => {
		await writeFile(path.join(box.library, name), 'changed during review');
		return true;
	};
	await expect(vaultWorkflow(ui, {action: 'encrypt'}, a)).rejects.toThrow(/changed/);
	expect((await readFile(a.configPath)).equals(previous)).toBe(true);
	expect(await readText(box.library, name)).toBe('changed during review');
	expect(await readdir(box.root)).not.toContain('new-encrypted');
});

it('rolls back all staged data if the second payload fails, and refuses an already-open review after locking', async () => {
	await using box = await createSandbox();
	const {a, ui, keys} = await fixture(box);
	await writeFile(path.join(a.cwd, 'alpha'), 'new alpha');
	await writeFile(path.join(a.cwd, 'beta'), 'new beta');
	const origin = VaultDatabase.prototype.insert;
	const insert = vi
		.spyOn(VaultDatabase.prototype, 'insert')
		.mockImplementationOnce(origin)
		.mockImplementationOnce(() => {
			throw new Error('synthetic disk error');
		});
	try {
		await expect(addWorkflow(ui, ['alpha', 'beta'], a)).rejects.toThrow('synthetic disk error');
	} finally {
		insert.mockRestore();
	}
	expect(await savedFiles(ui, a)).toEqual([name]);
	await writeFile(path.join(a.cwd, name), 'new local');
	const locked = Object.assign(new Client(keys), {
		reviewSync: async () => {
			keys.clear();
			return true;
		},
	});
	await expect(pushWorkflow(locked, a)).rejects.toThrow(/changed since this review/);
	await pullWorkflow(ui, a);
	expect(await readText(a.cwd, name)).toBe(original);
});

it('rejects noncanonical physical storage, unexpected files, database links and wholesale replacement after review', async () => {
	await using box = await createSandbox();
	const {a, ui, keys} = await fixture(box);
	const db = database(box.library);
	const hard = path.join(box.root, 'hard-copy');
	await link(db, hard);
	await expect(savedFiles(ui, a)).rejects.toThrow(/changed unexpectedly/);
	await rm(hard);
	await writeFile(path.join(box.library, 'leftover'), 'residue');
	await expect(savedFiles(ui, a)).rejects.toThrow(/changed unexpectedly/);
	await rm(path.join(box.library, 'leftover'));
	await writeFile(path.join(a.cwd, name), 'new work');
	const replacement = Object.assign(new Client(keys), {
		reviewSync: async () => {
			// Windows keeps the open SQLite file in place. Check a late
			// unexpected sidecar there, and a whole directory swap on POSIX.
			if (process.platform === 'win32') {
				await writeFile(db + '-unexpected', 'synthetic');
			} else {
				await rename(path.dirname(db), path.join(box.root, 'displaced'));
				await mkdir(path.dirname(db));
			}
			return true;
		},
	});
	await expect(pushWorkflow(replacement, a)).rejects.toThrow(/changed unexpectedly/);
	expect(await readText(a.cwd, name)).toBe('new work');
});

it('verifies just the active member without touching Git, worktree bytes or the saved revision', async () => {
	await using box = await createSandbox();
	const {a, ui, peer, keys, action} = await fixture(box, ['empty']);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	await writeFile(path.join(a.cwd, 'empty'), '');
	await writeFile(path.join(a.cwd, 'binary'), Buffer.alloc(maxChunk * 2 + 1, 37));
	await addWorkflow(ui, ['empty', 'binary'], a);
	const version = () => withVault(ui, a, async () => activeVault()!.revision);
	const before = await version();
	await writeFile(path.join(a.cwd, name), 'unsaved local edit');
	await git(a.cwd, 'add', '--', name);
	const primary = new Client(keys);
	await vaultWorkflow(primary, {action: 'verify'}, a);
	const other = new Client(keys);
	await vaultWorkflow(other, {action: 'verify'}, b);
	expect(primary.messagesOf('success').join(' ')).toMatch(/Verified 3 saved files/);
	expect(other.messagesOf('success').join(' ')).toMatch(/Verified 1 saved file\b/);
	expect(JSON.stringify([primary.messages, other.messages])).not.toContain(name);
	expect(primary.messagesOf('prompt:confirm')).toEqual([]);
	expect(await version()).toBe(before);
	expect(await readText(a.cwd, name)).toBe('unsaved local edit');
	expect(await git(a.cwd, 'diff', '--cached', '--name-only')).toBe(name);
	await expect(readFile(path.join(b.cwd, name))).rejects.toMatchObject({code: 'ENOENT'});
});

it('cancels a vault check and rejects a peer publication during verification without claiming success', async () => {
	await using box = await createSandbox();
	const {a, peer, keys, action} = await fixture(box);
	const b = await peer();
	await action('share', a);
	await action('join', b);
	const abort = new AbortController();
	const cancelled = Object.assign(new Client(keys), {signal: abort.signal, progress: () => abort.abort()});
	await expect(vaultWorkflow(cancelled, {action: 'verify'}, a)).rejects.toMatchObject({name: 'AbortError'});
	expect(cancelled.messagesOf('success')).toEqual([]);
	const reader = new Client(keys);
	reader.busy = async (_, operation) => {
		const result = await operation();
		await writeFile(path.join(b.cwd, 'peer-only'), 'another client');
		await addWorkflow(new Client(keys), ['peer-only'], b);
		return result;
	};
	await expect(vaultWorkflow(reader, {action: 'verify'}, a)).rejects.toThrow(/changed since this review/u);
	expect(reader.messagesOf('success')).toEqual([]);
});

it('fails authentication on missing, substituted or damaged ciphertext and preserves the checkout', async () => {
	await using box = await createSandbox();
	const {a, ui} = await fixture(box);
	const db = database(box.library);
	await writeFile(path.join(a.cwd, name), 'new local bytes');
	const damage = (sql: string) => {
		const store = new DatabaseSync(db);
		try {
			store.exec(sql);
		} finally {
			store.close();
		}
	};
	damage('UPDATE chunks SET sealed=zeroblob(length(sealed))');
	await expect(vaultWorkflow(ui, {action: 'verify'}, a)).rejects.toThrow(/authenticate/);
	await expect(pullWorkflow(ui, a)).rejects.toThrow(/authenticate/);
	await expect(pushWorkflow(ui, a)).rejects.toThrow(/authenticate/);
	expect(await readText(a.cwd, name)).toBe('new local bytes');
	damage('DELETE FROM chunks');
	await expect(vaultWorkflow(ui, {action: 'verify'}, a)).rejects.toThrow(/authenticate/);
	await expect(pullWorkflow(ui, a)).rejects.toThrow(/authenticate/);
	damage('UPDATE head SET sealed=zeroblob(length(sealed))');
	await expect(savedFiles(ui, a)).rejects.toThrow(/authenticate/);
	expect(await readText(a.cwd, name)).toBe('new local bytes');
});
