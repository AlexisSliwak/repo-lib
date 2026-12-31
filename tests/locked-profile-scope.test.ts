import {mkdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {addWorkflow, initWorkflow, profileWorkflow, pushWorkflow, vaultWorkflow} from '../src/core/workflows.js';
import type {ProfileRequest} from '../src/core/requests.js';
import {createSandbox, FakeUi, git, initRepository, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const observed = vi.hoisted(() => ({
	indexReads: 0,
	copies: 0,
	afterCopy: undefined as ((count: number) => Promise<void>) | undefined,
}));
vi.mock('node:child_process', async importOriginal => {
	const actual = await importOriginal<typeof import('node:child_process')>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			if (args[1]?.includes('--stage')) observed.indexReads++;
			return actual.spawn(...args);
		},
	};
});
vi.mock('../src/core/filesystem.js', async importOriginal => {
	const actual = await importOriginal<typeof import('../src/core/filesystem.js')>();
	return {
		...actual,
		copyFileAtomic: async (...args: Parameters<typeof actual.copyFileAtomic>) => {
			await actual.copyFileAtomic(...args);
			await observed.afterCopy?.(++observed.copies);
		},
	};
});
afterEach(() => {
	observed.afterCopy = undefined;
	observed.copies = 0;
	observed.indexReads = 0;
});

const files = ['secret/a.env', 'secret/b.env', 'secret/c.env', 'secret/d.env'];
async function fixture(box: Sandbox, kind: 'directory' | 'linked worktree' = 'directory') {
	const {project: main} = await createProjectPair(box, 'project');
	let name = 'project';
	if (kind === 'linked worktree') {
		name = 'linked';
		await git(main, 'worktree', 'add', '-b', 'topic', path.join(box.worktree, name));
	}
	const project = path.join(box.worktree, name);
	await registerProjects(box, [name]);
	const options = box.options(project);
	const run = (request: ProfileRequest, signal?: AbortSignal) =>
		profileWorkflow(new FakeUi({confirm: [true, true], ...(signal && {signal})}), request, options);
	await run({action: 'create', name: 'Dev'});
	await mkdir(path.join(project, 'secret'));
	for (const file of files) await writeFile(path.join(project, file), 'dev ' + file);
	await addWorkflow(new FakeUi({confirm: [true]}), ['secret'], options);
	const active = async () => (await loadConfig(options)).profiles?.find(item => item.active)?.name ?? 'Shared';
	const present = async () => {
		const found = [];
		for (const file of files) {
			try {
				await stat(path.join(project, file));
				found.push(file);
			} catch {}
		}
		return found;
	};
	observed.copies = 0;
	return {project, options, run, active, present};
}

it('reads the Git index a fixed number of times however many files a profile change covers', async () => {
	await using box = await createSandbox();
	const {project, run, active, present} = await fixture(box);
	const measure = async (request: ProfileRequest) => {
		observed.indexReads = 0;
		await run(request);
		return observed.indexReads;
	};
	// Opening the project, the review, the locked check and the final check.
	expect(await measure({action: 'duplicate', name: 'Copy'})).toBeLessThanOrEqual(5);
	expect(await measure({action: 'switch', target: 'Shared'})).toBeLessThanOrEqual(5);
	expect(await present()).toEqual([]);
	expect(await measure({action: 'switch', target: 'Copy'})).toBeLessThanOrEqual(5);
	expect(await active()).toBe('Copy');
	for (const file of files) expect(await readText(project, file)).toBe('dev ' + file);
});

it.each(['directory', 'linked worktree'] as const)(
	'rejects a file staged between two profile writes in a %s checkout and undoes the first write',
	async kind => {
		await using box = await createSandbox();
		const {project, run, active, present} = await fixture(box, kind);
		await run({action: 'switch', target: 'Shared'});
		observed.copies = 0;
		observed.afterCopy = async count => {
			if (count !== 1) return;
			// Track the next path without creating it in the checkout.
			const blob = await git(project, 'rev-parse', 'HEAD:tracked.txt');
			await git(project, 'update-index', '--add', '--cacheinfo', `100644,${blob},${files[1]}`);
		};
		await expect(run({action: 'switch', target: 'Dev'})).rejects.toThrow(/reserved or tracked/u);
		expect(observed.copies).toBe(1);
		expect(await present()).toEqual([]);
		expect(await active()).toBe('Shared');
	},
);

it('checks an index without a dependable witness in full for every file', async () => {
	await using box = await createSandbox();
	const {project, run, active} = await fixture(box);
	await run({action: 'switch', target: 'Shared'});
	await rm(path.join(project, '.git', 'index'));
	observed.indexReads = 0;
	await run({action: 'switch', target: 'Dev'});
	expect(observed.indexReads).toBeGreaterThan(files.length);
	expect(await active()).toBe('Dev');
});

it.each(['nested checkout', 'registration', 'unreadable configuration'])(
	'stops before the next file when a %s appears during a profile switch',
	async kind => {
		await using box = await createSandbox();
		const {project, run, present} = await fixture(box);
		await run({action: 'switch', target: 'Shared'});
		const original = await readFile(box.configPath, 'utf8');
		observed.copies = 0;
		observed.afterCopy = async count => {
			if (count !== 1) return;
			if (kind === 'nested checkout') await mkdir(path.join(project, 'secret', '.git'));
			else if (kind === 'registration') {
				const config = JSON.parse(original);
				config.projects.push('project/secret');
				await writeFile(box.configPath, JSON.stringify(config));
			} else await writeFile(box.configPath, '{');
		};
		await expect(run({action: 'switch', target: 'Dev'})).rejects.toThrow();
		expect(observed.copies).toBe(1);
		// Ownership is uncertain now, so recovery must leave the first file alone.
		expect(await present()).toEqual([files[0]]);
	},
);

it('rejects a file staged while duplicating a profile without registering the copy', async () => {
	await using box = await createSandbox();
	const {project, options, run} = await fixture(box);
	observed.afterCopy = async count => {
		if (count === 1) await git(project, 'add', files[2]!);
	};
	await expect(run({action: 'duplicate', name: 'Copy'})).rejects.toThrow(/reserved or tracked/u);
	// The second file is still untracked. The third one stops the copy.
	expect(observed.copies).toBe(2);
	expect((await loadConfig(options)).profiles?.map(item => item.name)).toEqual(['Dev']);
});

it('undoes completed writes after cancellation', async () => {
	await using box = await createSandbox();
	const {run, active, present} = await fixture(box);
	await run({action: 'switch', target: 'Shared'});
	const controller = new AbortController();
	observed.copies = 0;
	observed.afterCopy = async count => {
		if (count === 2) controller.abort(new Error('Stopped switching'));
	};
	await expect(run({action: 'switch', target: 'Dev'}, controller.signal)).rejects.toThrow('Stopped switching');
	expect(await present()).toEqual([]);
	expect(await active()).toBe('Shared');
});

it('reuses the index witness across multiple linked copies and runs a complete check before publishing', async () => {
	await using box = await createSandbox();
	const project = path.join(box.worktree, 'project');
	await initRepository(project);
	const options = box.options(project);
	const vaultKeys = new VaultKeyring();
	const makeUi = (text: string[] = []) =>
		Object.assign(new FakeUi({text, confirm: Array<boolean>(20).fill(true)}), {
			vaultKeys,
			secret: async () => 'isolated fixture — twenty-six',
		});
	await initWorkflow(makeUi([box.library, box.worktree]), options);
	await mkdir(path.join(project, 'secret'));
	for (const file of files) await writeFile(path.join(project, file), 'v1 ' + file);
	await addWorkflow(makeUi(), ['secret'], options);
	for (const file of files) await vaultWorkflow(makeUi(), {action: 'share', file}, options);

	for (const file of files) await writeFile(path.join(project, file), 'v2 ' + file);
	observed.indexReads = 0;
	observed.copies = 0;
	const pushed = await pushWorkflow(makeUi(), options);
	expect(pushed.copied).toEqual(files);
	// Opening, pre-copy boundary check, first linked file, and final check before commit.
	expect(observed.indexReads).toBeLessThanOrEqual(4);

	// Staging a later linked path after the first file is staged aborts before publication.
	for (const file of files) await writeFile(path.join(project, file), 'v3 ' + file);
	observed.copies = 0;
	observed.afterCopy = async count => {
		if (count === 1) await git(project, 'add', files[2]!);
	};
	await expect(pushWorkflow(makeUi(), options)).rejects.toThrow(/reserved or tracked/u);
	expect(observed.copies).toBe(2);
});
