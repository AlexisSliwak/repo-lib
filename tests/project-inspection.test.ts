import path from 'node:path';
import {mkdir, readFile, rename, rm, truncate, writeFile} from 'node:fs/promises';
import {it, expect} from 'vitest';
import {createSandbox, FakeUi, git, linkDirectory, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';
import {inspectProjectWorkflow, profileWorkflow} from '../src/core/workflows.js';
import {loadConfig} from '../src/core/config.js';
import {profileRoot} from '../src/core/profiles.js';

async function fixture(box: Sandbox) {
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	const check = (full = false) => inspectProjectWorkflow(new FakeUi(), options, full);
	const pair = async (file: string, saved: string, local?: string) => {
		await writeFile(path.join(library, file), saved);
		if (local !== undefined) await writeFile(path.join(project, file), local);
	};
	return {project, library, options, check, pair};
}

it('compares exact bytes without storing new files, fetching Git, cleaning tracked copies or exposing contents', async () => {
	await using box = await createSandbox();
	const {project, library, check, pair} = await fixture(box);
	await pair('remote-repo.txt', 'https://invalid.invalid/fixture.git\n');
	await pair('empty', '', '');
	await pair('.env', 'ABC', 'XYZ');
	await pair('larger', 'abcd', 'abc');
	await pair('missing', 'only in library');
	await pair('index', 'old', 'new');
	await pair('staged', 'stale', 'new');
	await writeFile(path.join(project, '.gitignore'), '.env\n');
	await writeFile(path.join(project, 'untracked.txt'), 'not adopted');
	await git(project, 'add', 'index', 'staged', '.gitignore');
	await rm(path.join(project, 'index'));
	const index = path.join(project, '.git', 'index');
	const original = await readFile(index);
	const {rows, profile, read} = await check();
	const entry = Object.fromEntries(rows.map(row => [row.file, row]));
	expect(Object.keys(entry).sort()).toEqual(['.env', 'empty', 'index', 'larger', 'missing', 'staged']);
	expect(entry['.env']).toEqual({file: '.env', condition: 'different', storedBytes: 3, localBytes: 3});
	expect(entry.empty).toMatchObject({condition: 'same', storedBytes: 0, localBytes: 0});
	expect(entry.larger).toMatchObject({condition: 'different', storedBytes: 4, localBytes: 3});
	expect(entry.missing).toEqual({file: 'missing', condition: 'missing', storedBytes: 15});
	expect(entry.index).toEqual({file: 'index', condition: 'tracked'});
	expect(entry.staged).toEqual({file: 'staged', condition: 'tracked'});
	expect(JSON.stringify({profile, rows})).not.toContain('XYZ');
	const {signal} = new AbortController();
	expect(await read('.env', signal)).toMatchObject({kind: 'text', before: 'XYZ', after: 'ABC'});
	expect(await read('missing', signal)).toMatchObject({
		kind: 'text',
		before: '',
		after: 'only in library',
		beforeBytes: null,
	});
	for (const file of [
		'staged',
		'index',
		'empty',
		'.git/index',
		'remote-repo.txt',
		'../.env',
		'untracked.txt',
		'./.env',
		'__proto__',
	])
		await expect(read(file, signal)).rejects.toThrow(/outside the current review/u);
	expect(await readFile(path.join(library, 'staged'), 'utf8')).toBe('stale');
	await expect(readFile(path.join(library, 'untracked.txt'))).rejects.toMatchObject({code: 'ENOENT'});
	await expect(readFile(path.join(project, 'missing'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readFile(index)).toEqual(original);
});

it('restricts automatic comparison I/O and permits an explicit complete check with bounded previews', async () => {
	await using box = await createSandbox();
	const {library, project, check, pair} = await fixture(box);
	await pair('large.bin', '', '');
	for (const root of [project, library]) await truncate(path.join(root, 'large.bin'), 32 * 1024 * 1024 + 1);
	await pair('data', '\0x', 'ab');
	await pair('bigger', 'text', 'short');
	await truncate(path.join(library, 'bigger'), 262145);
	const quick = await check();
	expect(quick.rows.find(row => row.file === 'large.bin')?.condition).toBe('unchecked');
	expect((await check(true)).rows.find(row => row.file === 'large.bin')?.condition).toBe('same');
	const {signal} = new AbortController();
	expect(await quick.read('data', signal)).toEqual({kind: 'binary', beforeBytes: 2, afterBytes: 2});
	expect(await quick.read('bigger', signal)).toEqual({kind: 'large', beforeBytes: 5, afterBytes: 262145});
});

it('reports unsafe paths separately, excludes nested projects and never crosses a directory link', async () => {
	await using box = await createSandbox();
	const {project, library, check, pair} = await fixture(box);
	await pair('directory', 'cannot overwrite');
	await mkdir(path.join(project, 'directory'));
	await pair('regular', 'visible', 'visible');
	const outside = path.join(box.root, 'outside');
	await mkdir(outside);
	await writeFile(path.join(outside, 'private'), 'not part of this workspace');
	await mkdir(path.join(library, 'folder'));
	await writeFile(path.join(library, 'folder', 'private'), 'private');
	await writeFile(path.join(outside, 'never-list'), 'outside');
	await linkDirectory(outside, path.join(project, 'folder'));
	await linkDirectory(outside, path.join(library, 'link'));
	const child = await createProjectPair(box, 'project/child');
	await writeFile(path.join(child.library, '.env'), 'child');
	await registerProjects(box, ['project', 'project/child']);
	const {rows, read} = await check();
	expect(rows.map(row => [row.file, row.condition])).toEqual([
		['directory', 'blocked'],
		['folder/private', 'blocked'],
		['regular', 'same'],
	]);
	for (const file of ['directory', 'folder/private', 'folder/never-list', 'child/.env', 'link/private'])
		await expect(read(file, new AbortController().signal)).rejects.toThrow();
});

it.each(['worktree', 'library', 'tracked', 'nested', 'checkout', 'cancel'] as const)(
	'invalidates a comparison when %s changes',
	async change => {
		await using box = await createSandbox();
		const {project, library, check, pair} = await fixture(box);
		await pair('local', 'private 1', 'private 2');
		const {read} = await check();
		const controller = new AbortController();
		if (change === 'worktree' || change === 'library')
			await writeFile(path.join(change === 'worktree' ? project : library, 'local'), 'edited');
		if (change === 'tracked') await git(project, 'add', 'local');
		if (change === 'nested') {
			await rm(path.join(project, 'local'));
			await mkdir(path.join(project, 'local'));
			await git(path.join(project, 'local'), 'init', '-q');
		}
		if (change === 'checkout') await rename(project, project + '-old');
		if (change === 'cancel') controller.abort();
		await expect(read('local', controller.signal)).rejects.toThrow();
	},
);

it('compares the effective override and rejects a stale shared preview when a new override appears', async () => {
	await using box = await createSandbox();
	const {project, library, check, pair, options} = await fixture(box);
	await pair('.env', 'shared', 'shared');
	await pair('notes', 'hello', 'hello');
	const ui = Object.assign(new FakeUi({confirm: [true, true, true, true]}), {reviewSync: async () => true});
	await profileWorkflow(ui, {action: 'create', name: 'Development'}, options);
	await writeFile(path.join(project, '.env'), 'local');
	await profileWorkflow(ui, {action: 'customize', target: '.env'}, options);
	await writeFile(path.join(project, 'notes'), 'new');
	const {rows, read, profile} = await check();
	expect(profile.current).toBe('Development');
	expect(profile.overrides).toEqual(['.env']);
	expect(rows.find(row => row.file === '.env')?.condition).toBe('same');
	expect(await readFile(path.join(library, '.env'), 'utf8')).toBe('shared');
	const config = await loadConfig(options);
	await writeFile(path.join(profileRoot(config, config.profiles![0]!), 'notes'), 'override');
	await expect(read('notes', new AbortController().signal)).rejects.toThrow(/separate copy/u);
	const newer = await check();
	expect(await newer.read('notes', new AbortController().signal)).toMatchObject({before: 'new', after: 'override'});
	await profileWorkflow(ui, {action: 'rename', target: 'Development', name: 'Dev'}, options);
	await expect(newer.read('notes', new AbortController().signal)).rejects.toThrow(/profiles changed/u);
});

it('assigns the comparison budget in filename order and still checks smaller files that fit', async () => {
	await using box = await createSandbox();
	const {library, project, check, pair} = await fixture(box);
	for (const [file, size] of [
		['c', 1],
		['b', 2],
		['a', 32 * 1024 * 1024 - 1],
	] as const) {
		await pair(file, '', '');
		for (const root of [project, library]) await truncate(path.join(root, file), size);
	}
	await pair('d', 'changed', 'local');
	await pair('e', '', '');
	const result = await check();
	expect(result.rows.map(({file, condition}) => [file, condition])).toEqual([
		['a', 'same'],
		['b', 'unchecked'],
		['c', 'same'],
		['d', 'different'],
		['e', 'same'],
	]);
	await expect(result.read('b', new AbortController().signal)).rejects.toThrow(/outside the current review/u);
});
