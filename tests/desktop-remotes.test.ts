import {lstat, mkdir, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {expect, it, vi} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {readRemoteMarker, writeRemoteMarker} from '../src/core/markers.js';
import {connectionAddress, displayRemoteAddress} from '../src/core/remote-url.js';
import {
	cloneRepositoryWorkflow,
	configureRemoteWorkflow,
	pullWorkflow,
	repositoryInfoWorkflow,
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

async function setup(sandbox: Sandbox) {
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	return {project, library, options: sandbox.options(project)};
}
async function source(sandbox: Sandbox) {
	const upstream = path.join(sandbox.root, 'upstream');
	await initRepository(upstream);
	const remote = await publishToBareRemote(sandbox, upstream);
	await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
	return remote;
}
function clone(sandbox: Sandbox, ui: FakeUi) {
	return cloneRepositoryWorkflow(ui, {worktreeRoot: sandbox.worktree, libraryRoot: sandbox.library}, sandbox);
}

it('clones two independent projects, associates each origin and imports only tracked source', async () => {
	await using sandbox = await createSandbox();
	await setup(sandbox);
	const upstream = await source(sandbox);
	for (const folder of ['first clone', 'second']) {
		const url = pathToFileURL(upstream).href;
		const ui = new FakeUi({text: [url, folder], confirm: [true]});
		expect(await clone(sandbox, ui)).toBe(folder);
		const checkout = path.join(sandbox.worktree, folder);
		expect(ui.messagesOf('prompt:confirm')[0]).toContain(checkout);
		expect(await readText(checkout, 'tracked.txt')).toBe('tracked\n');
		const mirror = path.join(sandbox.library, folder);
		expect(await readdir(mirror)).toEqual(['remote-repo.txt']);
		expect(await readRemoteMarker(mirror)).toBe(url);
		expect(await repositoryInfoWorkflow(sandbox.options(checkout))).toMatchObject({
			branch: 'main',
			upstream: 'origin/main',
			distance: {ahead: 0, behind: 0},
			source: url,
			ready: true,
			remotes: [{name: 'origin', address: url, selected: true}],
		});
	}
	expect((await loadConfig(sandbox)).projects).toEqual(expect.arrayContaining(['project', 'first clone', 'second']));
});

it('requires clone confirmation and preserves occupied directories and library payload', async () => {
	await using sandbox = await createSandbox();
	const {library} = await setup(sandbox);
	await writeFile(path.join(library, 'only-copy.txt'), 'preserve');
	const address = path.join(sandbox.root, 'missing.git');
	for (const folder of ['../other', 'folder/inside', 'CON.txt', '.git', 'remote-repo.txt', 'trailing.']) {
		await expect(clone(sandbox, new FakeUi({text: [address, folder]}))).rejects.toThrow(/portable folder/);
	}
	await expect(clone(sandbox, new FakeUi({text: [address, 'project']}))).rejects.toThrow(/registered project/);
	await mkdir(path.join(sandbox.worktree, 'occupied'));
	await expect(clone(sandbox, new FakeUi({text: [address, 'occupied']}))).rejects.toThrow(/destination already exists/);
	await mkdir(path.join(sandbox.library, 'other'));
	await expect(clone(sandbox, new FakeUi({text: [address, 'other']}))).rejects.toThrow(/library folder/);
	await expect(clone(sandbox, new FakeUi({text: [address, 'new'], confirm: [false]}))).rejects.toThrow(/cancel/i);
	await expect(clone(sandbox, new FakeUi({text: [address, 'new'], confirm: [true]}))).rejects.toThrow();
	for (const dir of [sandbox.library, sandbox.worktree])
		await expect(lstat(path.join(dir, 'new'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(library, 'only-copy.txt')).toBe('preserve');
});

it('refuses nested ownership, links, a library source and a late destination', async () => {
	await using sandbox = await createSandbox();
	await setup(sandbox);
	const address = path.join(sandbox.root, 'upstream');
	await initRepository(address);
	await registerProjects(sandbox, ['project', 'parent/child']);
	await expect(clone(sandbox, new FakeUi({text: [address, 'parent']}))).rejects.toThrow(/registered project/);
	await linkDirectory(address, path.join(sandbox.worktree, 'linked'));
	await expect(clone(sandbox, new FakeUi({text: [address, 'linked']}))).rejects.toThrow();
	await expect(clone(sandbox, new FakeUi({text: [pathToFileURL(sandbox.library).href, 'new']}))).rejects.toThrow(
		/outside the private library/,
	);
	const ui = new FakeUi({text: [address, 'late']});
	ui.confirm = async () => {
		await mkdir(path.join(sandbox.worktree, 'late'));
		await writeFile(path.join(sandbox.worktree, 'late', 'only.txt'), 'preserve');
		return true;
	};
	await expect(clone(sandbox, ui)).rejects.toThrow();
	expect(await readText(sandbox.worktree, 'late', 'only.txt')).toBe('preserve');
	await initRepository(sandbox.worktree);
	await mkdir(path.join(sandbox.worktree, 'indexed'));
	await writeFile(path.join(sandbox.worktree, 'indexed', 'source.txt'), 'index');
	await git(sandbox.worktree, 'add', 'indexed');
	await rm(path.join(sandbox.worktree, 'indexed'), {recursive: true});
	await expect(clone(sandbox, new FakeUi({text: [address, 'indexed'], confirm: [true]}))).rejects.toThrow(
		/index already owns/,
	);
});

it('adds named remotes, repairs a stale source, and connects the current branch without merging', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const remote = await source(sandbox);
	const url = pathToFileURL(remote).href;
	await git(project, 'remote', 'add', 'upstream', path.join(sandbox.root, 'old.git'));
	await writeRemoteMarker(library, 'https://example.invalid/missing.git');
	const initial = await repositoryInfoWorkflow(options);
	expect(initial.status).toMatch(/missing from Git/);
	const add = (name: string, confirm: boolean) =>
		configureRemoteWorkflow(new FakeUi({text: [name, url], confirm: [confirm]}), 'addRemote', options);
	await expect(add('backup', false)).rejects.toThrow(/cancel/i);
	expect(await git(project, 'remote')).toBe('upstream');
	await add('backup', true);
	await expect(add('backup', true)).rejects.toThrow(/already exists/);
	const choose = (confirm: boolean) =>
		configureRemoteWorkflow(new FakeUi({select: ['0'], confirm: [confirm]}), 'chooseRemote', options);
	await expect(choose(false)).rejects.toThrow(/cancel/i);
	expect(await readRemoteMarker(library)).toBe(initial.source);
	await choose(true);
	expect(await readRemoteMarker(library)).toBe(url);
	expect(await repositoryInfoWorkflow(options)).toMatchObject({source: url, upstream: null, ready: false});
	const head = await git(project, 'rev-parse', 'HEAD');
	await git(project, 'config', 'branch.main.remote', 'backup');
	await git(project, 'config', 'branch.main.merge', 'refs/heads/main'); // Configured but unfetched.
	const setUpstream = (branch: string, confirm: boolean) =>
		configureRemoteWorkflow(new FakeUi({text: [branch], confirm: [confirm]}), 'setUpstream', options);
	await expect(setUpstream('main', false)).rejects.toThrow(/cancel/i);
	await expect(setUpstream('absent', true)).rejects.toThrow();
	expect((await repositoryInfoWorkflow(options)).upstream).toBeNull();
	await setUpstream('main', true);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	expect(await repositoryInfoWorkflow(options)).toMatchObject({upstream: 'backup/main', ready: true});
	await writeFile(path.join(project, 'tracked.txt'), 'edited');
	expect((await repositoryInfoWorkflow(options)).status).toMatch(/committed or stashed/);
	await git(project, 'checkout', '--detach', '-q');
	expect((await repositoryInfoWorkflow(options)).branch).toBeNull();
	await expect(setUpstream('main', true)).rejects.toThrow(/local branch/);
});

it('revalidates the exact fetch row before approval and publication without changing Git', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const old = 'https://example.invalid/origin.git';
	const address = 'https://example.invalid/mirror.git';
	await git(project, 'remote', 'add', 'origin', old);
	await git(project, 'remote', 'add', 'backup', address);
	await writeRemoteMarker(library, old);
	const choice = {remote: 'backup', address};
	const use = (ui: FakeUi, request = choice) => configureRemoteWorkflow(ui, 'chooseRemote', options, request);
	const stale = new FakeUi({confirm: [true]});
	await expect(use(stale, {...choice, remote: 'origin'})).rejects.toThrow(/remote changed/i);
	await expect(use(stale, {...choice, address: old})).rejects.toThrow(/remote changed/i);
	expect(stale.messagesOf('prompt:confirm')).toHaveLength(0);
	const no = new FakeUi({confirm: [false]});
	await expect(use(no)).rejects.toThrow(/cancel/i);
	expect(no.messagesOf('prompt:confirm')[0]).toContain(address);
	const changed = new FakeUi();
	changed.confirm = async () => {
		await git(project, 'remote', 'set-url', 'backup', old);
		return true;
	};
	await expect(use(changed)).rejects.toThrow(/remote changed/i);
	expect(await readRemoteMarker(library)).toBe(old);
	await git(project, 'remote', 'set-url', 'backup', address);
	await use(new FakeUi({confirm: [true]}));
	expect(await readRemoteMarker(library)).toBe(address);
	expect((await repositoryInfoWorkflow(options)).upstream).toBeNull();
	await expect(configureRemoteWorkflow(new FakeUi(), 'setUpstream', options, choice)).rejects.toThrow(
		/restore source/i,
	);
});

it('keeps missing promised commits offline while checking and choosing an upstream', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	await publishToBareRemote(sandbox, project);
	await writeRemoteMarker(library, await git(project, 'remote', 'get-url', 'origin'));
	await git(project, 'config', 'remote.origin.promisor', 'true');
	const commit = await git(project, 'rev-parse', 'HEAD');
	await rename(
		path.join(project, '.git', 'objects', commit.slice(0, 2), commit.slice(2)),
		path.join(sandbox.root, 'missing'),
	);
	const objects = await git(project, 'count-objects', '-v');
	const info = await repositoryInfoWorkflow(options);
	expect(info.ready).toBe(false);
	expect(info.distance).toBeUndefined();
	expect(info.upstreamHint).toMatch(/local commit/);
	const ui = new FakeUi();
	await expect(configureRemoteWorkflow(ui, 'setUpstream', options)).rejects.toThrow(/needs a commit/);
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(await git(project, 'count-objects', '-v')).toBe(objects);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(commit);
	expect(await git(project, 'rev-parse', 'refs/remotes/origin/main')).toBe(commit);
});

it('distinguishes the exact branch remote, its first fetch URL and each matching restore address offline', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const primary = 'https://example.invalid/source.git';
	const mirror = 'https://example.invalid/mirror.git';
	await git(project, 'remote', 'add', 'team', mirror);
	// Git 2.56+ rejects `remote add` when another remote shares a slash prefix,
	// while existing repositories can still carry both entries in .git/config.
	await git(project, 'config', 'remote.team/review.url', primary);
	await git(project, 'config', 'remote.team/review.fetch', '+refs/heads/*:refs/remotes/team/review/*');
	await git(project, 'config', '--add', 'remote.team/review.url', mirror);
	await git(project, 'config', 'branch.main.remote', 'team/review');
	await git(project, 'config', 'branch.main.merge', 'refs/heads/main');
	await writeRemoteMarker(library, mirror);
	const info = await repositoryInfoWorkflow(options);
	expect(info.upstream).toBeNull();
	expect(info.remotes).toMatchObject([
		{name: 'team', address: mirror, selected: true, branchRemote: false, primary: true},
		{name: 'team/review', address: primary, selected: false, branchRemote: true, primary: true},
		{name: 'team/review', address: mirror, selected: true, branchRemote: true, primary: false},
	]);
	await git(project, 'checkout', '--detach', '-q');
	const detached = await repositoryInfoWorkflow(options);
	expect(detached.remotes.every(remote => !remote.branchRemote)).toBe(true);
	expect(await readRemoteMarker(library)).toBe(mirror);
});

it('explains the available next step when every fetch URL is unusable', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const local = await repositoryInfoWorkflow(options);
	expect(local.status).toContain('Local only');
	expect(local.upstreamHint).toContain('Add a remote');
	await git(project, 'remote', 'add', 'origin', 'https://user:fixture@example.invalid/old.git?ticket=private');
	const blocked = await repositoryInfoWorkflow(options);
	expect(blocked.status).toMatch(/update.*Git.*add a remote/i);
	expect(blocked.upstreamHint).toContain('usable fetch URL');
	expect(blocked.ready).toBe(false);
	expect(JSON.stringify(blocked)).not.toMatch(/fixture|ticket/);
	await git(project, 'remote', 'add', 'other', 'https://example.invalid/current.git');
	const available = await repositoryInfoWorkflow(options);
	expect(available.status).toMatch(/upstream.*unchanged/i);
	expect(available.upstreamHint).toMatch(/choose a restore source/i);
	expect(await readRemoteMarker(library)).toBeUndefined();
});

it('shows each fetch URL, hides credentials and prevents saving them to a new marker', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const safe = 'https://example.invalid/source.git';
	const sensitive = 'https://user:fixture@example.invalid/old.git?ticket=private';
	await git(project, 'remote', 'add', 'origin', safe);
	await git(project, 'config', '--add', 'remote.origin.url', sensitive);
	const info = await repositoryInfoWorkflow(options);
	expect(info.remotes.map(item => item.address)).toEqual([safe, 'https://example.invalid/old.git']);
	expect(info.remotes.map(item => item.selectable)).toEqual([true, false]);
	const hidden = new FakeUi({confirm: [true]});
	await expect(
		configureRemoteWorkflow(hidden, 'chooseRemote', options, {remote: 'origin', address: sensitive}),
	).rejects.toThrow(/credentials/);
	expect(hidden.messagesOf('prompt:confirm')).toHaveLength(0);
	expect(JSON.stringify([info, hidden.messages])).not.toMatch(/fixture|ticket/);
	const ui = new FakeUi({select: ['1'], confirm: [true]});
	await expect(configureRemoteWorkflow(ui, 'chooseRemote', options)).rejects.toThrow(/credentials/);
	expect(JSON.stringify(ui.messages)).not.toMatch(/fixture|ticket/);
	expect(await readRemoteMarker(library)).toBeUndefined();
	await git(project, 'config', '--unset-all', 'remote.origin.url');
	await git(project, 'config', '--add', 'remote.origin.url', safe);
	const other = pathToFileURL(sandbox.root).href;
	await git(project, 'config', '--add', 'remote.origin.url', other);
	await configureRemoteWorkflow(new FakeUi({select: ['1'], confirm: [true]}), 'chooseRemote', options);
	expect(await readRemoteMarker(library)).toBe(other);
	expect((await repositoryInfoWorkflow(options)).upstreamHint).toMatch(/separate remote name/);
	const rejected = new FakeUi({text: ['main'], confirm: [true]});
	await expect(configureRemoteWorkflow(rejected, 'setUpstream', options)).rejects.toThrow(/separate remote name/);
	expect(rejected.messagesOf('prompt:confirm')).toEqual([]);
	await git(project, 'remote', 'add', 'dedicated', other);
	expect((await repositoryInfoWorkflow(options)).upstreamHint).toBeUndefined();
	const eligible = new FakeUi({text: ['main'], confirm: [false]});
	await expect(configureRemoteWorkflow(eligible, 'setUpstream', options)).rejects.toThrow(/cancel/i);
	expect(eligible.messagesOf('prompt:confirm')[0]).toContain('dedicated/main');
	expect(eligible.messagesOf('prompt:select')).toEqual([]);
});

it('preserves concurrent changes and rejects custom fetch mappings', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const url = pathToFileURL(sandbox.root).href;
	await git(project, 'remote', 'add', 'origin', url);
	await writeRemoteMarker(library, 'https://example.invalid/stale');
	const ui = new FakeUi();
	ui.confirm = async () => {
		await writeRemoteMarker(library, 'https://example.invalid/new');
		return true;
	};
	await expect(configureRemoteWorkflow(ui, 'chooseRemote', options)).rejects.toThrow(/changed/);
	expect(await readRemoteMarker(library)).toBe('https://example.invalid/new');
	await writeRemoteMarker(library, url);
	await git(project, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
	const set = (branch: string) =>
		configureRemoteWorkflow(new FakeUi({text: [branch], confirm: [true]}), 'setUpstream', options);
	await expect(set('bad..branch')).rejects.toThrow(/valid remote branch/);
	await expect(set('main')).rejects.toThrow(/custom fetch mappings/);
	const changed = new FakeUi({text: ['main']});
	vi.spyOn(changed, 'confirm').mockImplementation(async () => {
		await git(project, 'config', 'branch.main.remote', 'elsewhere');
		return true;
	});
	await expect(configureRemoteWorkflow(changed, 'setUpstream', options)).rejects.toThrow(/upstream changed/);
	expect(await git(project, 'config', '--get', 'branch.main.remote')).toBe('elsewhere');
});

it('validates concrete connection addresses and preserves clean display spelling', () => {
	for (const address of [
		'https://server',
		'http://server/team.git',
		'ssh://git@server/team.git',
		'git@server:team/repo.git',
		'server:team/repo.git',
	]) {
		expect(connectionAddress(address)).toBe(address);
	}
	for (const address of [
		'remote-helper::path',
		'custom://server/repo',
		'https://user:pass@host/repo',
		'https://host/repo?secret',
		'ssh://git:pass@host/repo',
		'-flag',
		'relative/repo',
		'https://host/repo\nextra',
	]) {
		expect(() => connectionAddress(address)).toThrow();
	}
	expect(displayRemoteAddress('https://server')).toBe('https://server');
	expect(displayRemoteAddress('https://secret@host/repo?ticket=yes#test')).toBe('https://host/repo');
	expect(displayRemoteAddress('tool::opaque')).toBe('(address hidden)');
});

it.each(['source', 'upstream'])('rejects a desktop restore when the approved %s changes', async kind => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	const remote = await publishToBareRemote(sandbox, project);
	await git(project, 'push', 'origin', 'main:other');
	// An actual incoming commit is required for the approval window.
	const peer = path.join(sandbox.root, 'peer');
	await git(sandbox.root, 'clone', '-b', 'main', remote, peer);
	await git(peer, 'commit', '--allow-empty', '-m', 'advance upstream');
	await git(peer, 'push');
	await writeRemoteMarker(library, remote);
	const head = await git(project, 'rev-parse', 'HEAD');
	const ui = Object.assign(new FakeUi(), {reviewSync: vi.fn(async () => true)});
	ui.confirm = async message => {
		expect(message).toContain('origin/main');
		expect(message).toContain(remote);
		if (kind === 'source') await writeRemoteMarker(library, 'https://example.invalid/changed.git');
		else await git(project, 'branch', '--set-upstream-to=origin/other', 'main');
		return true;
	};
	await expect(pullWorkflow(ui, options)).rejects.toThrow(/changed/);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	expect(ui.reviewSync).not.toHaveBeenCalled();
});

it('preserves a completed checkout when its library path becomes occupied during clone', async () => {
	await using sandbox = await createSandbox();
	await setup(sandbox);
	const remote = await source(sandbox);
	const ui = new FakeUi({text: [remote, 'late'], confirm: [true]});
	ui.busy = async (_message, operation) => {
		const result = await operation();
		await mkdir(path.join(sandbox.library, 'late'));
		await writeFile(path.join(sandbox.library, 'late', 'private.txt'), 'keep');
		return result;
	};
	await expect(clone(sandbox, ui)).rejects.toThrow(/library folder/);
	expect(await readText(sandbox.worktree, 'late', 'tracked.txt')).toBe('tracked\n');
	expect(await readText(sandbox.library, 'late', 'private.txt')).toBe('keep');
	expect(await readRemoteMarker(path.join(sandbox.library, 'late'))).toBeUndefined();
	expect((await loadConfig(sandbox)).projects).toEqual(['project']);
	expect(ui.messagesOf('warning').join(' ')).toMatch(/Add project/);
});

it('keeps linked-worktree source associations independent while sharing named remotes', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await setup(sandbox);
	const peer = path.join(sandbox.worktree, 'linked');
	await git(project, 'worktree', 'add', '-q', '-b', 'topic', peer);
	await mkdir(path.join(sandbox.library, 'linked'));
	await registerProjects(sandbox, ['project', 'linked']);
	const options = sandbox.options(peer);
	const url = 'ssh://git@host.example/team/repo.git';
	await configureRemoteWorkflow(new FakeUi({text: ['upstream', url], confirm: [true]}), 'addRemote', options);
	expect(await git(project, 'remote', 'get-url', 'upstream')).toBe(url);
	await configureRemoteWorkflow(new FakeUi({confirm: [true]}), 'chooseRemote', options);
	expect(await repositoryInfoWorkflow(options)).toMatchObject({branch: 'topic', source: url});
	expect(await readRemoteMarker(library)).toBeUndefined();
});

it('leaves submodule checkouts uninitialized and handles an empty Git origin', async () => {
	await using sandbox = await createSandbox();
	await setup(sandbox);
	const upstream = path.join(sandbox.root, 'super');
	const nested = path.join(sandbox.root, 'child');
	await initRepository(upstream);
	await initRepository(nested);
	await git(upstream, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nested, 'module');
	await git(upstream, 'commit', '-qm', 'add submodule');
	await clone(sandbox, new FakeUi({text: [upstream, 'super'], confirm: [true]}));
	const checkout = path.join(sandbox.worktree, 'super');
	expect(await git(checkout, 'submodule', 'status')).toMatch(/^-/);
	await expect(lstat(path.join(checkout, 'module', 'tracked.txt'))).rejects.toMatchObject({code: 'ENOENT'});
	const empty = path.join(sandbox.root, 'empty.git');
	await git(sandbox.root, 'init', '-q', '-b', 'main', '--bare', empty);
	await clone(sandbox, new FakeUi({text: [empty, 'empty'], confirm: [true]}));
	const options = sandbox.options(path.join(sandbox.worktree, 'empty'));
	expect(await repositoryInfoWorkflow(options)).toMatchObject({branch: 'main', ready: false});
	await expect(configureRemoteWorkflow(new FakeUi(), 'setUpstream', options)).rejects.toThrow(/needs a commit/);
});
