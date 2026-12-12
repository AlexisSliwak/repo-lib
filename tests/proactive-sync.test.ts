import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {discoverWorkflow, pullWorkflow, type SyncReview} from '../src/core/workflows.js';
import {lockWorkspace} from '../src/core/config.js';
import {writeRemoteMarker} from '../src/core/markers.js';
import {createSandbox, FakeUi, git, initRepository, publishToBareRemote, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

async function setup(sandbox: Sandbox) {
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	const remote = await publishToBareRemote(sandbox, project);
	await writeRemoteMarker(library, remote);
	const peer = path.join(sandbox.root, 'peer');
	await git(sandbox.root, 'clone', '-b', 'main', remote, peer);
	return {project, library, peer, options: sandbox.options(project)};
}

it.each(['current', 'ahead'])('skips Git approval and still reviews payload when %s', async state => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	if (state === 'ahead') await git(project, 'commit', '--allow-empty', '-m', 'local only');
	const head = await git(project, 'rev-parse', 'HEAD');
	await writeFile(path.join(library, '.env'), 'payload');
	const reviewSync = vi.fn(async (review: SyncReview) => {
		expect(review.create).toEqual(['.env']);
		return true;
	});
	const ui = Object.assign(new FakeUi(), {reviewSync});
	await pullWorkflow(ui, options);
	await pullWorkflow(ui, options);
	expect(reviewSync).toHaveBeenCalledTimes(1);
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(ui.messagesOf('info').join(' ')).toContain(state === 'ahead' ? 'ahead' : 'already up to date');
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	expect(await readText(project, '.env')).toBe('payload');
});

it('checks the live upstream even when the tracking ref is stale, and only prompts once for the real update', async () => {
	await using sandbox = await createSandbox();
	const {project, peer, options} = await setup(sandbox);
	const head = await git(project, 'rev-parse', 'HEAD');
	await writeFile(path.join(peer, 'new.txt'), 'new');
	await git(peer, 'add', 'new.txt');
	await git(peer, 'commit', '-m', 'remote');
	await git(peer, 'push');
	expect(await git(project, 'rev-parse', '@{upstream}')).toBe(head);
	const tip = await git(peer, 'rev-parse', 'HEAD');
	const ui = Object.assign(new FakeUi({confirm: [true]}), {reviewSync: vi.fn(async () => true)});
	await pullWorkflow(ui, options);
	await pullWorkflow(ui, options);
	const prompts = ui.messagesOf('prompt:confirm');
	expect(prompts).toHaveLength(1);
	for (const item of ['1 incoming commit', 'new.txt', tip.slice(0, 10), head.slice(0, 10)])
		expect(prompts[0]).toContain(item);
	expect(ui.reviewSync).not.toHaveBeenCalled();
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(tip);
});

it.each(['diverged', 'dirty', 'detached', 'offline'])('never offers an impossible fast-forward when %s', async kind => {
	await using sandbox = await createSandbox();
	const {project, peer, library, options} = await setup(sandbox);
	await writeFile(path.join(library, 'secret'), 'stored');
	await git(peer, 'commit', '--allow-empty', '-m', 'remote');
	await git(peer, 'push');
	if (kind === 'diverged') await git(project, 'commit', '--allow-empty', '-m', 'local');
	if (kind === 'dirty') await writeFile(path.join(project, 'tracked.txt'), 'dirty');
	if (kind === 'detached') await git(project, 'checkout', '--detach');
	if (kind === 'offline') await rm(path.join(sandbox.root, 'remote.git'), {recursive: true});
	const head = await git(project, 'rev-parse', 'HEAD');
	const ui = Object.assign(new FakeUi(), {reviewSync: vi.fn(async () => true)});
	await expect(pullWorkflow(ui, options)).rejects.toThrow();
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(ui.reviewSync).not.toHaveBeenCalled();
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	await expect(readText(project, 'secret')).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['Git approval', 'file review'])('rejects a new local commit during %s', async when => {
	await using sandbox = await createSandbox();
	const {project, library, peer, options} = await setup(sandbox);
	await writeFile(path.join(library, 'secret'), 'stored');
	if (when === 'Git approval') {
		await git(peer, 'commit', '--allow-empty', '-m', 'remote');
		await git(peer, 'push');
	}
	const change = async () => {
		await git(project, 'commit', '--allow-empty', '-m', 'unexpected change');
		return true;
	};
	const ui = Object.assign(new FakeUi(), {confirm: change, reviewSync: change});
	await expect(pullWorkflow(ui, options)).rejects.toThrow(/changed/);
	await expect(readText(project, 'secret')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await git(project, 'log', '-1', '--format=%s')).toBe('unexpected change');
});

it('offers only new non-ignored untracked files, without refreshing or pruning existing copies', async () => {
	await using sandbox = await createSandbox();
	const {project, library, options} = await setup(sandbox);
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	for (const file of ['staged', 'missing', 'private.env', 'known.txt', 'fresh.txt', 'other.txt'])
		await writeFile(path.join(project, file), file);
	await git(project, 'add', '.gitignore', 'staged', 'missing');
	await rm(path.join(project, 'missing'));
	await writeFile(path.join(library, 'tracked.txt'), 'keep');
	await writeFile(path.join(library, 'known.txt'), 'previous');
	await initRepository(path.join(project, 'child'));
	await writeFile(path.join(project, 'child', 'local'), 'nested');
	const ui = Object.assign(new FakeUi(), {
		reviewSync: vi.fn(async (plan: SyncReview) => {
			expect(plan).toMatchObject({create: ['fresh.txt', 'other.txt'], replace: [], removeFromLibrary: []});
			return ['fresh.txt'];
		}),
	});
	expect(await discoverWorkflow(ui, options)).toMatchObject({
		copied: ['fresh.txt'],
		removed: [],
		notSelected: ['other.txt'],
	});
	expect(await readText(library, 'tracked.txt')).toBe('keep');
	expect(await readText(library, 'known.txt')).toBe('previous');
	for (const file of ['staged', 'missing', 'private.env', 'other.txt', 'child/local'])
		await expect(readFile(path.join(library, file))).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['stage', 'ignore', 'register child', 'create destination'])(
	'rechecks discovery after review if another writer can %s',
	async kind => {
		await using sandbox = await createSandbox();
		const {project, library, options} = await setup(sandbox);
		await mkdir(path.join(project, 'dir'));
		await writeFile(path.join(project, 'dir', 'file'), 'new');
		const ui = Object.assign(new FakeUi(), {
			reviewSync: async () => {
				if (kind === 'stage') await git(project, 'add', 'dir/file');
				if (kind === 'ignore') await writeFile(path.join(project, '.gitignore'), 'dir/\n');
				if (kind === 'register child') await registerProjects(sandbox, ['project', 'project/dir']);
				if (kind === 'create destination') {
					await mkdir(path.join(library, 'dir'));
					await writeFile(path.join(library, 'dir/file'), 'concurrent');
				}
				return true;
			},
		});
		await expect(discoverWorkflow(ui, options)).rejects.toThrow();
		if (kind === 'create destination') expect(await readText(library, 'dir/file')).toBe('concurrent');
		else await expect(readText(library, 'dir/file')).rejects.toMatchObject({code: 'ENOENT'});
	},
);

it('keeps a competing profile writer from racing a reviewed fast-forward', async () => {
	await using box = await createSandbox();
	const {project, peer, options} = await setup(box);
	const before = await git(project, 'rev-parse', 'HEAD');
	await git(peer, 'commit', '--allow-empty', '-m', 'remote change');
	await git(peer, 'push');
	const ui = Object.assign(new FakeUi({confirm: [true, true]}), {reviewSync: vi.fn(async () => true)});
	{
		await using _busy = await lockWorkspace(options);
		await expect(pullWorkflow(ui, options)).rejects.toThrow(/still be writing/);
		expect(await git(project, 'rev-parse', 'HEAD')).toBe(before);
	}
	await pullWorkflow(ui, options);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(await git(peer, 'rev-parse', 'HEAD'));
});

it.each(['ignored', 'ordinary', 'directory', 'ancestor', 'during approval'] as const)(
	'protects a conflicting untracked path (%s) and asks only while an update is still possible',
	async kind => {
		await using box = await createSandbox();
		const {project, peer, options, library} = await setup(box);
		const head = await git(project, 'rev-parse', 'HEAD');
		const target = kind === 'ancestor' ? '.env/value' : '.env';
		const privateFile = kind === 'directory' ? '.env/secret' : '.env';
		if (kind === 'directory') await mkdir(path.join(project, '.env'));
		if (kind === 'ancestor') await mkdir(path.join(peer, '.env'));
		if (kind !== 'ordinary') await writeFile(path.join(project, '.gitignore'), '.env\n');
		if (kind !== 'during approval') await writeFile(path.join(project, privateFile), 'local data');
		await writeFile(path.join(library, 'pending'), 'not restored');
		await writeFile(path.join(peer, target), 'incoming data');
		await git(peer, 'add', '-f', target);
		await git(peer, 'commit', '-m', 'incoming path');
		await git(peer, 'push');
		const confirm = vi.fn(async () => {
			if (kind === 'during approval') await writeFile(path.join(project, privateFile), 'local data');
			return true;
		});
		const ui = Object.assign(new FakeUi(), {confirm, reviewSync: vi.fn(async () => true)});
		await expect(pullWorkflow(ui, options)).rejects.toThrow(/untracked.*\.env/);
		expect(confirm).toHaveBeenCalledTimes(kind === 'during approval' ? 1 : 0);
		expect(ui.reviewSync).not.toHaveBeenCalled();
		expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
		expect(await readText(project, privateFile)).toBe('local data');
		await expect(readText(project, 'pending')).rejects.toMatchObject({code: 'ENOENT'});
	},
);

it('allows reviewed Git file and directory transitions when all disappearing paths are tracked', async () => {
	await using box = await createSandbox();
	const {project, peer, options} = await setup(box);
	const ui = Object.assign(new FakeUi({confirm: [true, true, true]}), {reviewSync: vi.fn(async () => true)});
	for (const target of ['config', 'config/v1/child', 'config']) {
		const file = path.join(peer, target);
		await rm(path.join(peer, 'config'), {recursive: true, force: true});
		await mkdir(path.dirname(file), {recursive: true});
		await writeFile(file, target);
		await git(peer, 'add', '-A');
		await git(peer, 'commit', '-m', target);
		await git(peer, 'push');
		await pullWorkflow(ui, options);
		expect(await readText(project, target)).toBe(target);
	}
	expect(ui.messagesOf('prompt:confirm')).toHaveLength(3);
});
