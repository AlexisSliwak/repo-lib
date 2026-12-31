import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {showDiff} from '../src/ui/diff.js';
import {parseCliArguments} from '../src/core/cli-args.js';
import {loadConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {
	addWorkflow,
	diffWorkflow,
	listWorkflow,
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
import {createProjectPair, registerProjects} from './workflow-fixture.js';

async function fixture(box: Sandbox) {
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const local = path.join(project, '.env');
	const saved = path.join(library, '.env');
	await writeFile(saved, 'saved');
	return {project, library, local, saved, options: box.options(project)};
}

it('parses only explicit saved paths for files-only restore and removal', () => {
	expect(parseCliArguments(['restore'])).toEqual({name: 'restore'});
	expect(parseCliArguments(['restore', '--path', './client/', '--path=.env'])).toEqual({
		name: 'restore',
		paths: ['client', '.env'],
	});
	expect(parseCliArguments(['remove', '--', '-key'])).toEqual({name: 'remove', file: '-key'});
	for (const args of [
		['remove'],
		['remove', '.'],
		['remove', '../file'],
		['remove', 'config/'],
		['remove', '.git/HEAD'],
		['remove', 'x', 'y'],
		['remove', '--all'],
		['restore', 'extra'],
		['restore', '--path', '../x'],
		['pull', '--path', '.env'],
	])
		expect(() => parseCliArguments(args)).toThrow();
});

it('reviews a single exact private diff, escapes directional controls and refuses redirections through usage flags', async () => {
	await using box = await createSandbox();
	const {saved, local, options, library} = await fixture(box);
	await writeFile(local, 'old\n');
	await writeFile(saved, 'new\u202e\r\n');
	const ui = new FakeUi({confirm: [true]});
	expect(parseCliArguments(['diff', '.env'])).toEqual({name: 'diff', file: '.env'});
	expect(() => parseCliArguments(['diff', '--json', '.env'])).toThrow();
	expect(() => parseCliArguments(['diff', '../.env'])).toThrow();
	expect(() => parseCliArguments(['list', '--all-projects'])).toThrow();
	const diff = await diffWorkflow(ui, '.env', options);
	showDiff(ui, diff);
	const report = ui.messagesOf('info').join('');
	expect(report).toContain('-old [LF]');
	expect(report).toContain('+new\\u202e [CRLF]');
	expect(report).not.toContain('\u202e');
	expect(ui.messagesOf('prompt:confirm')[0]).toContain('scrollback');
	await writeFile(path.join(library, 'tracked.txt'), 'never display');
	await expect(diffWorkflow(ui, 'tracked.txt', options)).rejects.toThrow(/tracked/);
	await expect(diffWorkflow(ui, 'unknown', options)).rejects.toThrow(/exact/);
	expect(JSON.stringify(ui.messages)).not.toContain('never display');
	await writeFile(saved, 'old\n');
	expect(await diffWorkflow(ui, '.env', options)).toBeUndefined();
	await rm(local);
	await expect(diffWorkflow(ui, '.env', options)).rejects.toBeInstanceOf(CancelledError);
	await writeFile(saved, Buffer.from([0, 1, 2]));
	expect(await diffWorkflow(new FakeUi({confirm: [true]}), '.env', options)).toMatchObject({kind: 'binary'});
	await writeFile(saved, Buffer.alloc(256 * 1024 + 1));
	expect(await diffWorkflow(ui, '.env', options)).toMatchObject({kind: 'large'});
	// Even equal-size copies over the preview limit should be rejected from metadata alone.
	await writeFile(local, Buffer.alloc(256 * 1024 + 1));
	expect(await diffWorkflow(ui, '.env', options)).toEqual({kind: 'large', beforeBytes: 262145, afterBytes: 262145});
});

it('rechecks file state and index after the terminal preview approval', async () => {
	await using box = await createSandbox();
	const {options, project, local, saved} = await fixture(box);
	await writeFile(local, 'local');
	const ui = new FakeUi();
	ui.confirm = async () => {
		await writeFile(saved, 'changed during review');
		return true;
	};
	await expect(diffWorkflow(ui, '.env', options)).rejects.toThrow(/changed/);
	ui.confirm = async () => {
		await git(project, 'add', '.env');
		return true;
	};
	await expect(diffWorkflow(ui, '.env', options)).rejects.toThrow(/tracking/);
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
	expect(await restoreWorkflow(ui, options, ['.env'])).toEqual({copied: ['.env'], removed: [], skipped: []});
	expect(await readText(local)).toBe('saved');
	expect(await readText(project, 'tracked.txt')).toBe('dirty');
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
	expect(await git(project, 'remote')).toBe('');
	expect(await readText(library, 'remote-repo.txt')).toBe(remote + '\n');
	await expect(readFile(path.join(project, 'other'))).rejects.toMatchObject({code: 'ENOENT'});
	await expect(restoreWorkflow(ui, options, ['unknown'])).rejects.toThrow(/No saved files/);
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
			ui.confirm = async () => {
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
	expect(await listWorkflow(ui, options)).toEqual(['.env']);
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
	expect(ui.messagesOf('prompt:confirm')).toHaveLength(2);
	expect(await readText(library, 'nested', 'secret')).toBe('child');
	expect(await readText(library, 'tracked.txt')).toBe('tracked');
});

it('a deliberate saved removal stops future pulls and leaves the file available to add again', async () => {
	await using box = await createSandbox();
	const {local, saved, options} = await fixture(box);
	const ui = new FakeUi({confirm: [true, true]});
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
