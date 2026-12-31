import {appendFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {assertPullSnapshot, inspectPullPreflight} from '../src/core/git.js';
import {createSandbox, git, initRepository} from './helpers.js';

const measured = vi.hoisted(() => ({commands: [] as string[][], active: 0}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			const child = actual.spawn(...args);
			measured.commands.push([...(args[1] as string[])]);
			measured.active++;
			child.once('close', () => {
				measured.active--;
			});
			return child;
		},
	};
});

afterEach(() => {
	expect(measured.active).toBe(0);
});

async function fixture() {
	const sandbox = await createSandbox();
	try {
		await initRepository(sandbox.worktree);
		await git(sandbox.worktree, 'remote', 'add', 'origin', 'https://example.invalid/selected.git');
		await git(sandbox.worktree, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
		await git(sandbox.worktree, 'branch', '--set-upstream-to=origin/main');
		return sandbox;
	} catch (error) {
		await sandbox.cleanup();
		throw error;
	}
}

it('keeps preflight subprocess work independent of unrelated remote count', async () => {
	const sandbox = await fixture();
	try {
		const measurements: Array<{remotes: number; commands: number; milliseconds: number[]}> = [];
		for (const remotes of [1, 41]) {
			if (remotes > 1)
				await appendFile(
					path.join(sandbox.worktree, '.git', 'config'),
					Array.from(
						{length: 40},
						(_, i) => `\n[remote "unused-${i}"]\n\turl = https://example.invalid/${i}.git\n`,
					).join(''),
				);
			const milliseconds: number[] = [];
			for (let repeat = 0; repeat < (process.env['REPO_LIB_BENCHMARK'] ? 5 : 1); repeat++) {
				measured.commands = [];
				const start = performance.now();
				expect(await inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).toMatchObject({
					remoteName: 'origin',
					upstream: 'origin/main',
					mergeRef: 'refs/heads/main',
				});
				milliseconds.push(performance.now() - start);
			}
			measurements.push({remotes, commands: measured.commands.length, milliseconds});
		}
		if (process.env['REPO_LIB_BENCHMARK']) console.log(JSON.stringify(measurements));
		expect(measurements[1]!.commands).toBe(measurements[0]!.commands);
	} finally {
		await sandbox.cleanup();
	}
});

it('ignores malformed unrelated URLs but rejects malformed selected URLs', async () => {
	const sandbox = await fixture();
	try {
		await git(sandbox.worktree, 'config', 'remote.unused.url', 'bad\nurl');
		await expect(inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).resolves.toMatchObject(
			{remoteName: 'origin'},
		);
		await git(sandbox.worktree, 'config', 'remote.origin.url', 'bad\nurl');
		await expect(inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).rejects.toThrow(
			/one non-empty.*line/u,
		);
	} finally {
		await sandbox.cleanup();
	}
});

it('reads the selected remote freshly on each preflight and still prioritizes tracked dirtiness', async () => {
	const sandbox = await fixture();
	try {
		await expect(inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).resolves.toBeDefined();
		await git(sandbox.worktree, 'config', 'remote.origin.url', 'https://example.invalid/changed.git');
		await expect(inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).rejects.toMatchObject({
			reason: 'remote-url-mismatch',
		});
		await writeFile(path.join(sandbox.worktree, 'tracked.txt'), 'dirty');
		measured.commands = [];
		await expect(inspectPullPreflight(sandbox.worktree, 'https://example.invalid/selected.git')).rejects.toMatchObject({
			reason: 'dirty-worktree',
		});
		expect(measured.commands.some(command => command[0] === 'remote')).toBe(false);
	} finally {
		await sandbox.cleanup();
	}
});

it('checks the commit with its source, and skips both for a dirty checkout', async () => {
	await using box = await fixture();
	const url = 'https://example.invalid/selected.git';
	const snapshot = await inspectPullPreflight(box.worktree, url);
	const head = await git(box.worktree, 'rev-parse', 'HEAD');
	await expect(assertPullSnapshot(snapshot, head)).resolves.toBeUndefined();
	await git(box.worktree, 'commit', '--allow-empty', '-m', 'later');
	await expect(assertPullSnapshot(snapshot, head)).rejects.toThrow(/commit or upstream changed/u);
	await writeFile(path.join(box.worktree, 'tracked.txt'), 'dirty');
	measured.commands = [];
	await expect(assertPullSnapshot(snapshot, head)).rejects.toMatchObject({reason: 'dirty-worktree'});
	expect(measured.commands.some(args => args[0] === 'ls-remote' || args.includes('HEAD^{commit}'))).toBe(false);
});

it('reports a different remote before problems with its transport address', async () => {
	await using box = await fixture();
	// Git would also rewrite this address. The changed remote is the useful explanation.
	await git(box.worktree, 'config', 'url.https://example.invalid/other.insteadOf', 'https://example.invalid/wanted');
	await expect(inspectPullPreflight(box.worktree, 'https://example.invalid/wanted.git')).rejects.toThrow(
		/does not match remote-repo\.txt/u,
	);
});
