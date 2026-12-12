import {appendFile, readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {getRemotes, runGit} from '../src/core/git.js';
import {initWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, initRepository} from './helpers.js';

const measured = vi.hoisted(() => ({active: 0, peak: 0, total: 0, cancel: undefined as AbortController | undefined}));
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
			if (args[1]?.[0] === 'remote' && args[1]?.[1] === 'get-url') {
				child.once('close', () => measured.cancel?.abort());
			}
			return child;
		},
	};
});

afterEach(() => {
	measured.cancel = undefined;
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
});

it.each(['malformed', 'cancelled'])(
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
		Object.assign(measured, {active: 0, peak: 0, total: 0});
		if (kind === 'cancelled') measured.cancel = new AbortController();
		await expect(getRemotes(sandbox.worktree, measured.cancel?.signal)).rejects.toThrow();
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
		new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]}),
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
