import {appendFile, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {getRemotes, runGit} from '../src/core/git.js';
import {initWorkflow, repositoryInfoWorkflow} from '../src/core/workflows.js';
import {registerProjects} from './workflow-fixture.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';

const measured = vi.hoisted(() => ({
	active: 0,
	peak: 0,
	total: 0,
	expanded: false,
	cancel: undefined as AbortController | undefined,
}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			const child = actual.spawn(...args);
			measured.total++;
			measured.peak = Math.max(measured.peak, ++measured.active);
			child.once('close', () => {
				measured.active--;
			});
			if (
				measured.expanded ? args[1]?.[0] === 'remote' && args[1]?.[1] === 'get-url' : args[1]?.includes('--get-regexp')
			) {
				child.once('close', () => measured.cancel?.abort());
			}
			return child;
		},
	};
});

afterEach(() => {
	measured.cancel = undefined;
	measured.expanded = false;
});

it('bounds remote discovery processes while preserving all URL choices and order', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree, {commit: false});
	const expected = Array.from({length: 40}, (_, index) => ({
		name: `remote-${String(index).padStart(2, '0')}`,
		url: `https://example.invalid/project-${index}.git`,
	}));
	await appendFile(
		path.join(sandbox.worktree, '.git', 'config'),
		expected.map(({name, url}) => `\n[remote "${name}"]\n\turl = ${url}\n`).join(''),
	);
	Object.assign(measured, {active: 0, peak: 0, total: 0});
	expect(await getRemotes(sandbox.worktree)).toEqual(expected);
	expect(measured.active).toBe(0);
	expect(measured.peak).toBeLessThanOrEqual(4);
	expect(measured.total).toBeLessThanOrEqual(4);
});

it('keeps literal URL order, mixed-case names and Git expansion when switching between discovery paths', async () => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	const set = (...args: string[]) => git(sandbox.worktree, 'config', ...args);
	await set('remote.Team.west.url', 'short:repo ');
	await set('--add', 'remote.Team.west.url', 'https://example.invalid/second');
	await set('remote.zeta.url', 'relative/folder');
	const expected = [
		{name: 'Team.west', url: 'short:repo '},
		{name: 'Team.west', url: 'https://example.invalid/second'},
		{name: 'zeta', url: 'relative/folder'},
	];
	expect(await getRemotes(sandbox.worktree)).toEqual(expected);
	await set('url.https://example.invalid/base/.insteadOf', 'short:');
	expected[0]!.url = 'https://example.invalid/base/repo ';
	expect(await getRemotes(sandbox.worktree)).toEqual(expected);
	await set('--unset', 'url.https://example.invalid/base/.insteadOf');
	await set('remote.zeta.url', 'invalid\nsecond line');
	await expect(getRemotes(sandbox.worktree)).rejects.toThrow(/one non-empty/u);
});

it('reads branch and remote information once per view and checks fresh settings on the next view', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	await registerProjects(box, ['.']);
	const url = 'https://example.invalid/selected.git';
	await git(box.worktree, 'remote', 'add', 'origin', url);
	await git(box.worktree, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	await git(box.worktree, 'branch', '--set-upstream-to=origin/main');
	await mkdir(box.library);
	await writeFile(path.join(box.library, 'remote-repo.txt'), url + '\n');
	measured.total = 0;
	expect((await repositoryInfoWorkflow(box.options(box.worktree))).ready).toBe(true);
	expect(measured.total).toBeLessThanOrEqual(10);
	await git(box.worktree, 'config', 'remote.origin.url', url + '/changed');
	expect((await repositoryInfoWorkflow(box.options(box.worktree))).ready).toBe(false);
});

it.each(['malformed', 'cancelled', 'cancelled during expansion'])(
	'drains active subprocesses and stops queued remotes after %s discovery',
	async kind => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree, {commit: false});
		await appendFile(
			path.join(sandbox.worktree, '.git', 'config'),
			Array.from(
				{length: 20},
				(_, index) =>
					`\n[remote "remote-${String(index).padStart(2, '0')}"]\n\turl = ${kind === 'malformed' && index === 0 ? '"bad\\nurl"' : 'https://example.invalid/repo.git'}\n`,
			).join(''),
		);
		measured.expanded = kind === 'cancelled during expansion';
		if (measured.expanded) await git(sandbox.worktree, 'config', 'url.short:.insteadOf', 'https://example.invalid/');
		Object.assign(measured, {active: 0, peak: 0, total: 0});
		if (kind !== 'malformed') measured.cancel = new AbortController();
		await expect(getRemotes(sandbox.worktree, measured.cancel?.signal)).rejects.toThrow();
		if (measured.cancel) expect(measured.cancel.signal.aborted).toBe(true);
		expect(measured.active).toBe(0);
		expect(measured.peak).toBeLessThanOrEqual(4);
		expect(measured.total).toBeLessThan(42);
	},
);

it('does not start Git for already-cancelled discovery', async () => {
	const controller = new AbortController();
	controller.abort();
	const before = measured.total;
	await expect(getRemotes('unused', controller.signal)).rejects.toThrow();
	expect(measured.total).toBe(before);
});

it('settles spawn failures only after the child closes', async () => {
	await using sandbox = await createSandbox();
	await expect(runGit(path.join(sandbox.root, 'missing'), ['status'])).rejects.toMatchObject({code: 'ENOENT'});
	expect(measured.active).toBe(0);
});

it.each([false, true])('bounds initialization across repositories and drains cancellation=%s', async cancelled => {
	await using sandbox = await createSandbox();
	const projects = Array.from({length: 6}, (_, index) => `project-${index}`);
	for (const name of projects) {
		const repository = path.join(sandbox.worktree, name);
		await initRepository(repository, {commit: false});
		await appendFile(
			path.join(repository, '.git', 'config'),
			Array.from(
				{length: 6},
				(_, index) => `\n[remote "remote-${index}"]\n\turl = https://example.invalid/${name}-${index}.git\n`,
			).join(''),
		);
	}
	Object.assign(measured, {active: 0, peak: 0, total: 0});
	if (cancelled) measured.cancel = new AbortController();
	const ui = Object.assign(
		new FakeUi({confirm: [true], select: ['existing'], text: [sandbox.library, sandbox.worktree]}),
		measured.cancel === undefined ? {} : {signal: measured.cancel.signal},
	);
	const result = initWorkflow(ui, {configPath: sandbox.configPath});
	if (cancelled) {
		await expect(result).rejects.toThrow();
		await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readdir(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
		expect((await readdir(sandbox.root)).filter(name => name.startsWith('.repo-lib-init-'))).toEqual([]);
	} else {
		expect((await result).projects).toEqual(projects);
		for (const name of projects) {
			expect(await readText(sandbox.library, name, 'remote-repo.txt')).toBe(`https://example.invalid/${name}-0.git\n`);
		}
	}
	expect(measured.active).toBe(0);
	expect(measured.peak).toBeLessThanOrEqual(16);
});
