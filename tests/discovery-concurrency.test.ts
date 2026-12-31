import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {afterEach, expect, it, vi} from 'vitest';
import {assertOutsideGitAdministration, copyFileAtomic} from '../src/core/filesystem.js';
import {discoverGitRepositories, getUntrackedNonIgnoredFiles} from '../src/core/git.js';
import {createSandbox, git, initRepository, linkDirectory} from './helpers.js';

const observed = vi.hoisted(() => ({
	paths: [] as string[],
	denied: '',
	reading: 0,
	peak: 0,
	beforeRead: undefined as ((directory: string) => Promise<void>) | undefined,
	afterCopy: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			observed.paths.push(String(args[0]));
			if (observed.denied === args[0]) throw Object.assign(new Error('fixture denied'), {code: 'EACCES'});
			return actual.lstat(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			observed.peak = Math.max(observed.peak, ++observed.reading);
			try {
				await observed.beforeRead?.(String(args[0]));
				return await actual.readdir(...args);
			} finally {
				observed.reading--;
			}
		},
		copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
			await actual.copyFile(...args);
			observed.afterCopy?.();
		},
	};
});
afterEach(() => {
	Object.assign(observed, {paths: [], denied: '', reading: 0, peak: 0, beforeRead: undefined, afterCopy: undefined});
});

const folders = Array.from({length: 24}, (_, i) => 'folder-' + String(i).padStart(2, '0'));

it('lists sibling folders together and reports in a stable order', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	for (const name of folders) {
		await mkdir(path.join(box.worktree, name, 'nested'), {recursive: true});
		await writeFile(path.join(box.worktree, name, 'nested', 'new'), 'new');
	}
	for (const name of ['folder-03', 'folder-20']) await initRepository(path.join(box.worktree, name), {commit: false});
	await linkDirectory(box.root, path.join(box.worktree, 'folder-05', 'link'));
	await linkDirectory(box.root, path.join(box.worktree, 'folder-11', 'link'));
	// Finish in the opposite order from scheduling.
	observed.beforeRead = directory => delay(directory.endsWith('00') || directory.endsWith('05') ? 40 : 1);
	observed.peak = 0;
	const skipped: string[] = [];
	const links: string[] = [];
	const files = await getUntrackedNonIgnoredFiles({gitRoot: box.worktree}, undefined, {
		libraryRoot: box.library,
		isTracked: file => file === 'tracked.txt',
		isChild: () => false,
		onLink: file => links.push(file),
		skipped,
	});
	const nested = ['folder-03', 'folder-20'];
	expect(files).toEqual(folders.filter(name => !nested.includes(name)).map(name => name + '/nested/new'));
	expect(skipped).toEqual(nested.map(name => name + ' (nested-project)'));
	expect(links).toEqual(['folder-05/link', 'folder-11/link']);
	expect(observed.peak).toBeGreaterThan(8);
	expect(observed.peak).toBeLessThanOrEqual(48);
	expect(observed.paths.some(file => file.startsWith(path.join(box.worktree, 'folder-03', 'nested')))).toBe(false);
});

it('prunes ignored parents with forced tracked children and respects included descendants', async () => {
	await using box = await createSandbox();
	const root = box.worktree;
	await initRepository(root);
	await writeFile(path.join(root, '.gitignore'), 'cache/\n!cache/private\nsettings/*\n!settings/public/\n*.local\n');
	for (const file of [
		'cache/tracked',
		'cache/private',
		'settings/public/keep',
		'settings/private/omit',
		'src/tracked',
	]) {
		await mkdir(path.dirname(path.join(root, file)), {recursive: true});
		await writeFile(path.join(root, file), 'synthetic');
	}
	await git(root, 'add', '-f', '.gitignore', 'cache/tracked', 'src/tracked');
	await linkDirectory(box.root, path.join(root, 'ignored.local'));
	await linkDirectory(box.root, path.join(root, 'shortcut'));
	const visited = new Set<string>();
	observed.beforeRead = async dir => {
		visited.add(dir);
	};
	const links: [string, boolean][] = [];
	const found = await getUntrackedNonIgnoredFiles({gitRoot: root}, undefined, {
		libraryRoot: box.library,
		isChild: () => false,
		isTracked: file => ['tracked.txt', '.gitignore', 'cache/tracked', 'src/tracked'].includes(file),
		onLink: (file, ignored) => links.push([file, ignored]),
		skipped: [],
	});
	expect(found).toEqual(['settings/public/keep']);
	expect(links.sort()).toEqual([
		['ignored.local', true],
		['shortcut', false],
	]);
	for (const folder of ['cache', 'settings/private', 'ignored.local', 'shortcut'])
		expect(visited.has(path.join(root, folder))).toBe(false);
});

it('drains folder listings and starts no deeper level after cancellation', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	for (const name of folders) await mkdir(path.join(box.worktree, name, 'nested'), {recursive: true});
	const controller = new AbortController();
	const reason = new Error('Stopped discovery');
	const deeper: string[] = [];
	observed.beforeRead = async directory => {
		if (path.basename(directory) === 'nested') deeper.push(directory);
		if (path.basename(directory) === 'folder-04') controller.abort(reason);
		await delay(5);
	};
	await expect(getUntrackedNonIgnoredFiles({gitRoot: box.worktree}, controller.signal)).rejects.toBe(reason);
	expect(observed.reading).toBe(0);
	expect(deeper).toEqual([]);
});

it('never lists a folder replaced by a link while its siblings are read', async () => {
	await using box = await createSandbox();
	await initRepository(box.worktree);
	await mkdir(path.join(box.library, 'nested'), {recursive: true});
	await writeFile(path.join(box.library, 'nested', 'outside'), 'private');
	await mkdir(path.join(box.worktree, 'child', 'nested'), {recursive: true});
	const child = path.join(box.worktree, 'child');
	observed.beforeRead = async directory => {
		if (directory !== child) return;
		observed.beforeRead = undefined;
		await rename(child, path.join(box.root, 'moved'));
		await linkDirectory(box.library, child);
		observed.paths = [];
	};
	await expect(getUntrackedNonIgnoredFiles({gitRoot: box.worktree})).rejects.toThrow(/links and junctions/u);
	expect(observed.paths.some(file => file.startsWith(child + path.sep))).toBe(false);
});

it('keeps four discovery slots busy below a wide folder', async () => {
	await using box = await createSandbox();
	for (const name of folders) await mkdir(path.join(box.worktree, name, 'deep'), {recursive: true});
	await git(path.join(box.worktree, 'folder-07', 'deep'), 'init', '-b', 'main');
	let deep = 0;
	let peak = 0;
	observed.beforeRead = async directory => {
		if (path.basename(directory) !== 'deep') return;
		peak = Math.max(peak, ++deep);
		await delay(10);
		deep--;
	};
	observed.peak = 0;
	expect(await discoverGitRepositories(box.worktree)).toEqual([path.join(box.worktree, 'folder-07', 'deep')]);
	expect(observed.peak).toBeLessThanOrEqual(4);
	expect(peak).toBeGreaterThan(1);
});

it('inspects each directory once before staging a copy and again before publishing it', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'project');
	await mkdir(project);
	await mkdir(path.join(box.library, 'project'), {recursive: true});
	await writeFile(path.join(project, 'file'), 'private');
	observed.paths = [];
	let staged = 0;
	observed.afterCopy = () => {
		staged = observed.paths.length;
	};
	const destination = path.join(box.library, 'project', 'file');
	await copyFileAtomic(path.join(project, 'file'), destination, path.dirname(destination), undefined, project, {
		libraryRoot: box.library,
	});
	const directories = (paths: string[]) => paths.filter(file => path.basename(file) !== 'file');
	const before = directories(observed.paths.slice(0, staged));
	const after = directories(observed.paths.slice(staged));
	expect(new Set(before).size).toBe(before.length);
	expect(before).toContain(path.join(box.library, '.git'));
	expect(before).toContain(path.join(box.root, '.git'));
	expect(after.toSorted()).toEqual(before.toSorted());
});

it('reports a checkout around the library even if its sibling metadata cannot be read', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	observed.denied = path.join(box.root, 'HEAD');
	await expect(assertOutsideGitAdministration(box.library, true)).rejects.toThrow(/fixture denied/u);
	await mkdir(path.join(box.root, '.git'));
	await expect(assertOutsideGitAdministration(box.library, true)).rejects.toThrow(/inside a Git checkout/u);
});
