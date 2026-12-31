import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {
	addWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	pullWorkflow,
	removeWorkflow,
	restoreWorkflow,
	type ReadReviewFile,
	type SyncReview,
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
import {createProjectPair, registerProjects, savedFiles} from './workflow-fixture.js';

async function fixture(box: Sandbox) {
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const local = path.join(project, '.env');
	const saved = path.join(library, '.env');
	await writeFile(saved, 'saved');
	return {project, library, local, saved, options: box.options(project)};
}

it('limits private previews to changed, untracked files in the inspected project', async () => {
	await using box = await createSandbox();
	const {saved, local, options, library} = await fixture(box);
	await writeFile(local, 'old\n');
	await writeFile(saved, 'new\u202e\r\n');
	await writeFile(path.join(library, 'tracked.txt'), 'never display');
	const ui = new FakeUi();
	const signal = new AbortController().signal;
	const {read} = await inspectProjectWorkflow(ui, options);
	expect(await read('.env', signal)).toMatchObject({kind: 'text', before: 'old\n', after: 'new\u202e\r\n'});
	for (const file of ['tracked.txt', 'unknown']) await expect(read(file, signal)).rejects.toThrow();
	expect(JSON.stringify(ui.messages)).not.toContain('never display');
	await writeFile(saved, 'old\n');
	await expect((await inspectProjectWorkflow(ui, options)).read('.env', signal)).rejects.toThrow();
	await rm(local);
	await writeFile(saved, Buffer.from([0, 1, 2]));
	expect(await (await inspectProjectWorkflow(ui, options)).read('.env', signal)).toMatchObject({kind: 'binary'});
	await writeFile(saved, Buffer.alloc(256 * 1024 + 1));
	expect(await (await inspectProjectWorkflow(ui, options)).read('.env', signal)).toMatchObject({kind: 'large'});
});

it('rechecks file state and the index between browsing and opening a preview', async () => {
	await using box = await createSandbox();
	const {options, project, local, saved} = await fixture(box);
	await writeFile(local, 'local');
	const ui = new FakeUi();
	const signal = new AbortController().signal;
	const first = await inspectProjectWorkflow(ui, options);
	await writeFile(saved, 'changed during review');
	await expect(first.read('.env', signal)).rejects.toThrow(/changed/);
	const second = await inspectProjectWorkflow(ui, options);
	await git(project, 'add', '.env');
	await expect(second.read('.env', signal)).rejects.toThrow(/tracking/);
	expect(ui.messagesOf('info')).toEqual([]);
});

it('restores a missing ignored file offline with dirty tracked files, a detached HEAD and no matching remote', async () => {
	await using box = await createSandbox();
	const {project, library, local, options} = await fixture(box);
	const remote = await publishToBareRemote(box, project);
	await writeFile(path.join(library, 'remote-repo.txt'), remote + '\n');
	await writeFile(path.join(library, 'tracked.txt'), 'keep this too');
	await writeFile(path.join(library, 'other'), 'untouched');
	await writeFile(path.join(project, '.gitignore'), '.env\n');
	await git(project, 'checkout', '--detach');
	const head = await git(project, 'rev-parse', 'HEAD');
	await writeFile(path.join(project, 'tracked.txt'), 'dirty');
	await rename(remote, remote + '-offline');
	const ui = new FakeUi({confirm: [true]});
	await expect(pullWorkflow(ui, options)).rejects.toThrow(/commit|stash/iu);
	await git(project, 'remote', 'remove', 'origin');
	expect(await restoreWorkflow(ui, options, {file: '.env', override: false, linked: false})).toEqual({
		copied: ['.env'],
		removed: [],
		skipped: [],
	});
	expect(await readText(local)).toBe('saved');
	expect(await readText(project, 'tracked.txt')).toBe('dirty');
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	expect(await git(project, 'remote')).toBe('');
	expect(await readText(library, 'remote-repo.txt')).toBe(remote + '\n');
	await expect(readFile(path.join(project, 'other'))).rejects.toMatchObject({code: 'ENOENT'});
	await expect(restoreWorkflow(ui, options, {file: 'unknown', override: false, linked: false})).rejects.toThrow(
		/saved copy changed/,
	);
});

it('reviews only private files, restores the checked subset, and never prunes tracked copies', async () => {
	await using box = await createSandbox();
	const {project, library, local, options} = await fixture(box);
	await writeFile(path.join(library, 'tracked.txt'), 'retained');
	await writeFile(path.join(library, 'other'), 'second');
	await writeFile(local, 'local');
	const ui = Object.assign(new FakeUi(), {
		async reviewSync(plan: SyncReview, read: ReadReviewFile) {
			expect(plan).toMatchObject({direction: 'restore', create: ['other'], replace: ['.env'], removeFromLibrary: []});
			expect(plan.notice).toContain('Git');
			expect(await read('.env', new AbortController().signal)).toMatchObject({before: 'local', after: 'saved'});
			return ['other'];
		},
	});
	expect(await restoreWorkflow(ui, options)).toMatchObject({
		copied: ['other'],
		notSelected: ['.env · Shared'],
		skipped: ['tracked.txt (tracked)'],
	});
	expect(await readText(project, 'other')).toBe('second');
	expect(await readText(local)).toBe('local');
	expect(await readText(library, 'tracked.txt')).toBe('retained');
});

it('requires an existing registration and never creates the mirror or offers a new remote', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	await mkdir(box.library);
	await registerProjects(box, []);
	const ui = new FakeUi();
	for (const job of [
		() => restoreWorkflow(ui, box.options(box.worktree)),
		() => removeWorkflow(ui, '.env', box.options(box.worktree)),
	]) {
		await expect(job()).rejects.toThrow(/not registered/u);
	}
	expect((await loadConfig(box)).projects).toEqual([]);
	expect(ui.messages).toEqual([]);
});

it.each(['restore', 'remove'] as const)(
	'%s fails closed after the approved checkout, saved copy, index or scope changes',
	async action => {
		for (const change of ['local', 'saved', 'index', 'link', 'profile', 'lock']) {
			await using box = await createSandbox();
			const {local, saved, options, project, library} = await fixture(box);
			await writeFile(local, 'local');
			const ui = new FakeUi();
			const changeDuringReview = async () => {
				if (change === 'local') await writeFile(local, 'race');
				if (change === 'saved') await writeFile(saved, 'race');
				if (change === 'index') await git(project, 'add', '.env');
				if (change === 'link') {
					await rename(library, library + '-moved');
					await linkDirectory(library + '-moved', library);
				}
				if (change === 'profile') {
					const creator = new FakeUi({confirm: [true, true]});
					await profileWorkflow(creator, {action: 'create', name: 'New'}, options);
				}
				if (change === 'lock') await mkdir(box.configPath + '.sync-lock');
				return true;
			};
			if (action === 'restore') ui.reviewSync = changeDuringReview;
			else ui.confirm = changeDuringReview;
			await expect(
				action === 'restore' ? restoreWorkflow(ui, options) : removeWorkflow(ui, '.env', options),
			).rejects.toThrow();
			expect(await readText(local)).toBe(change === 'local' ? 'race' : 'local');
			expect(await readText(saved)).toBe(change === 'saved' ? 'race' : 'saved');
		}
	},
);

it('keeps the checkout and any shared fallback when removing an active override', async () => {
	await using box = await createSandbox();
	const {local, saved, options} = await fixture(box);
	const ui = new FakeUi({confirm: Array<boolean>(10).fill(true)});
	await writeFile(local, 'saved');
	await profileWorkflow(ui, {action: 'create', name: 'Dev'}, options);
	await profileWorkflow(ui, {action: 'switch', target: 'Dev'}, options);
	await writeFile(local, 'private');
	await profileWorkflow(ui, {action: 'customize', target: '.env'}, options);
	await writeFile(local, 'newer edit');
	await expect(removeWorkflow(ui, '.env', options, {override: false, linked: false})).rejects.toThrow(/changed/);
	expect((await removeWorkflow(ui, '.env', options)).removed).toEqual(['.env']);
	expect(ui.messagesOf('prompt:confirm').at(-1)).toMatch(/Dev.*\n.*shared version/u);
	expect(await readText(local)).toBe('newer edit');
	expect(await readText(saved)).toBe('saved');
	expect(await savedFiles(ui, options)).toEqual(['.env']);
	await rm(local);
	await restoreWorkflow(ui, options);
	expect(await readText(local)).toBe('saved');
});

it('will not delete on cancel, for tracked or unknown paths, or beyond a project boundary', async () => {
	await using box = await createSandbox();
	const {local, saved, options, project, library} = await fixture(box);
	const ui = new FakeUi();
	await expect(removeWorkflow(ui, '.env', options)).rejects.toBeInstanceOf(CancelledError);
	await expect(restoreWorkflow(ui, options)).rejects.toBeInstanceOf(CancelledError);
	expect(await readText(saved)).toBe('saved');
	await expect(readFile(local)).rejects.toMatchObject({code: 'ENOENT'});
	await mkdir(path.join(library, 'nested'));
	await writeFile(path.join(library, 'nested', 'secret'), 'child');
	await initRepository(path.join(project, 'nested'));
	await writeFile(path.join(library, 'tracked.txt'), 'tracked');
	for (const file of ['.git', 'remote-repo.txt', '../x', 'nested/secret', 'tracked.txt', 'unknown'])
		await expect(removeWorkflow(ui, file, options)).rejects.toThrow();
	expect(ui.messagesOf('prompt:confirm')).toHaveLength(1);
	expect(ui.reviews).toMatchObject([{direction: 'restore', create: ['.env']}]);
	expect(await readText(library, 'nested', 'secret')).toBe('child');
	expect(await readText(library, 'tracked.txt')).toBe('tracked');
});

it('a deliberate saved removal stops future pulls and leaves the file available to add again', async () => {
	await using box = await createSandbox();
	const {local, saved, options} = await fixture(box);
	const ui = new FakeUi({confirm: [true, true, true]});
	await writeFile(local, 'keep');
	await removeWorkflow(ui, '.env', options);
	expect(await readText(local)).toBe('keep');
	await expect(readFile(saved)).rejects.toMatchObject({code: 'ENOENT'});
	await addWorkflow(ui, ['.env'], options);
	await rm(local);
	await removeWorkflow(ui, '.env', options);
	expect(ui.messagesOf('prompt:confirm').at(-1)).toContain('no file in this checkout');
	expect((await pullWorkflow(ui, options)).copied).toEqual([]);
	await expect(readFile(local)).rejects.toMatchObject({code: 'ENOENT'});
});
