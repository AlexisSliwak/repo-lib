import path from 'node:path';
import {mkdir, writeFile} from 'node:fs/promises';
import {expect, it, vi} from 'vitest';
import * as filesystem from '../src/core/filesystem.js';
import {addWorkflow, pushWorkflow, pullWorkflow, type SyncReview} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, publishToBareRemote, readText} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it.each([false, true])('reviews discovery, replacement and pruning together (approved=%s)', async approve => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	await git(project, 'add', '.gitignore');
	for (const [root, name, data] of [
		[project, 'private.env', 'excluded'],
		[project, 'new.txt', 'new'],
		[library, 'tracked.txt', 'private tracked copy'],
		[library, 'known', 'old'],
		[project, 'known', 'updated'],
		[library, 'missing-locally', 'keep'],
	] as const)
		await writeFile(path.join(root, name), data);
	const reviewSync = vi.fn(async (review: SyncReview) => {
		expect(review).toEqual({
			direction: 'store',
			sourceRoot: project,
			destinationRoot: library,
			create: ['new.txt'],
			replace: ['known'],
			removeFromLibrary: ['tracked.txt'],
		});
		expect(await readText(library, 'known')).toBe('old');
		expect(await readText(library, 'tracked.txt')).toBe('private tracked copy');
		await expect(readText(library, 'new.txt')).rejects.toMatchObject({code: 'ENOENT'});
		return approve;
	});
	const result = pushWorkflow(Object.assign(new FakeUi(), {reviewSync}), true, sandbox.options(project));
	if (approve) {
		expect(await result).toMatchObject({copied: ['known', 'new.txt'], removed: ['tracked.txt']});
		expect(await readText(library, 'known')).toBe('updated');
		expect(await readText(library, 'new.txt')).toBe('new');
		await expect(readText(library, 'tracked.txt')).rejects.toMatchObject({code: 'ENOENT'});
	} else {
		await expect(result).rejects.toThrow(/cancelled/i);
		expect(await readText(library, 'known')).toBe('old');
		expect(await readText(library, 'tracked.txt')).toBe('private tracked copy');
		await expect(readText(library, 'new.txt')).rejects.toMatchObject({code: 'ENOENT'});
	}
	expect(reviewSync).toHaveBeenCalledTimes(1);
	await expect(readText(library, 'private.env')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(library, 'missing-locally')).toBe('keep');
});

it('reviews explicitly selected ignored files, skips identical files, and reviews a prune-only restore', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	await writeFile(path.join(project, 'notes.env'), 'personal');
	const reviewSync = vi.fn(async (_review: SyncReview) => true);
	const ui = Object.assign(new FakeUi(), {reviewSync});
	const options = sandbox.options(project);
	await addWorkflow(ui, ['notes.env'], options);
	expect(reviewSync.mock.calls[0]?.[0]).toMatchObject({create: ['notes.env'], replace: [], removeFromLibrary: []});
	await addWorkflow(ui, ['notes.env'], options);
	await writeFile(path.join(library, 'tracked.txt'), 'stale copy');
	expect(await pullWorkflow(ui, options)).toMatchObject({copied: [], removed: ['tracked.txt']});
	expect(reviewSync).toHaveBeenCalledTimes(2);
	expect(reviewSync.mock.calls[1]?.[0]).toEqual({
		direction: 'restore',
		sourceRoot: library,
		destinationRoot: project,
		create: [],
		replace: [],
		removeFromLibrary: ['tracked.txt'],
	});
	expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
});

it.each(['prune content', 'index', 'new destination', 'nested registration', 'ignore rules'])(
	'preserves all files when %s changes during desktop review',
	async kind => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(library, 'tracked.txt'), 'keep');
		await mkdir(path.join(project, 'sub'));
		await writeFile(path.join(project, 'sub', 'new'), 'private');
		const ui = Object.assign(new FakeUi(), {
			reviewSync: async () => {
				if (kind === 'prune content') await writeFile(path.join(library, 'tracked.txt'), 'updated');
				if (kind === 'index') await git(project, 'rm', '--cached', 'tracked.txt');
				if (kind === 'nested registration') await registerProjects(sandbox, ['project', 'project/sub']);
				if (kind === 'ignore rules') await writeFile(path.join(project, '.gitignore'), 'sub/\n');
				if (kind === 'new destination') {
					await mkdir(path.join(library, 'sub'));
					await writeFile(path.join(library, 'sub', 'new'), 'external');
				}
				return true;
			},
		});
		await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toThrow(/changed|nested project|ignored/i);
		expect(await readText(library, 'tracked.txt')).toBe(kind === 'prune content' ? 'updated' : 'keep');
		if (kind === 'new destination') expect(await readText(library, 'sub', 'new')).toBe('external');
		else await expect(readText(library, 'sub', 'new')).rejects.toMatchObject({code: 'ENOENT'});
	},
);

it('requires a separate Git decision before a remote restore, then preserves private files on decline', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	const remote = await publishToBareRemote(sandbox, project);
	const peer = path.join(sandbox.root, 'peer');
	await git(sandbox.root, 'clone', '-b', 'main', remote, peer);
	await writeFile(path.join(peer, 'tracked.txt'), 'upstream change');
	await git(peer, 'commit', '-am', 'advance');
	await git(peer, 'push');
	await writeFile(path.join(library, 'private'), 'restore me');
	const reviewSync = vi.fn(async (review: SyncReview) => {
		expect(review.create).toEqual(['private']);
		expect(await readText(project, 'tracked.txt')).toBe('upstream change');
		return false;
	});
	const ui = Object.assign(new FakeUi({confirm: [false, true]}), {reviewSync});
	const options = sandbox.options(project);
	await expect(pullWorkflow(ui, options)).rejects.toThrow(/before updating Git/i);
	expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
	expect(reviewSync).not.toHaveBeenCalled();
	await expect(pullWorkflow(ui, options)).rejects.toThrow(/cancelled/i);
	expect(reviewSync).toHaveBeenCalledTimes(1);
	expect(await readText(project, 'tracked.txt')).toBe('upstream change');
	await expect(readText(project, 'private')).rejects.toMatchObject({code: 'ENOENT'});
});

it('requires a new review when an unlisted library copy becomes tracked', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, 'draft'), 'store this file');
	for (const root of [project, library]) await writeFile(path.join(root, 'known'), 'same');
	const ui = Object.assign(new FakeUi(), {
		reviewSync: async (review: SyncReview) => {
			expect(review.removeFromLibrary).toEqual([]);
			await git(project, 'add', 'known');
			return true;
		},
	});
	await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toThrow(/changed during review/u);
	expect(await readText(library, 'known')).toBe('same');
	await expect(readText(library, 'draft')).rejects.toMatchObject({code: 'ENOENT'});
});

it('rechecks the index after applying a reviewed cleanup and before copying a new file', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, 'draft'), 'do not store once indexed');
	await writeFile(path.join(library, 'tracked.txt'), 'approved removal');
	const remove = filesystem.removeTrackedLibraryPaths;
	const spy = vi.spyOn(filesystem, 'removeTrackedLibraryPaths').mockImplementation(async (...args) => {
		const result = await remove(...args);
		await git(project, 'add', 'draft');
		return result;
	});
	try {
		const ui = Object.assign(new FakeUi(), {reviewSync: async () => true});
		await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toThrow(/became tracked/u);
		await expect(readText(library, 'draft')).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readText(library, 'tracked.txt')).rejects.toMatchObject({code: 'ENOENT'});
	} finally {
		spy.mockRestore();
	}
});

it.each(['store', 'restore'] as const)(
	'applies checked creations, replacements and removals during %s',
	async direction => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		const [source, destination] = direction === 'store' ? [project, library] : [library, project];
		for (const suffix of ['now', 'later']) {
			await writeFile(path.join(source, 'new-' + suffix), 'new document');
			await writeFile(path.join(source, 'edit-' + suffix), 'new version');
			await writeFile(path.join(destination, 'edit-' + suffix), 'old version');
			await writeFile(path.join(project, 'tracked-' + suffix), 'tracked source');
			await git(project, 'add', '--', 'tracked-' + suffix);
			await writeFile(path.join(library, 'tracked-' + suffix), 'private original');
		}
		const options = sandbox.options(project);
		const run = (ui: FakeUi) => (direction === 'store' ? pushWorkflow(ui, true, options) : pullWorkflow(ui, options));
		const selected = ['tracked-now', 'new-now', 'edit-now'];
		const result = await run(Object.assign(new FakeUi(), {reviewSync: async () => selected}));
		expect(result).toMatchObject({
			copied: ['edit-now', 'new-now'],
			removed: ['tracked-now'],
			notSelected: ['new-later', 'edit-later', 'tracked-later'],
		});
		expect(await readText(destination, 'edit-now')).toBe('new version');
		expect(await readText(destination, 'new-now')).toBe('new document');
		await expect(readText(library, 'tracked-now')).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readText(project, 'tracked-now')).toBe('tracked source');
		expect(await readText(destination, 'edit-later')).toBe('old version');
		await expect(readText(destination, 'new-later')).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readText(library, 'tracked-later')).toBe('private original');
		const next = vi.fn(async (plan: SyncReview) => {
			expect(plan).toMatchObject({
				create: ['new-later'],
				replace: ['edit-later'],
				removeFromLibrary: ['tracked-later'],
			});
			return false;
		});
		await expect(run(Object.assign(new FakeUi(), {reviewSync: next}))).rejects.toThrow(/cancelled/i);
		expect(next).toHaveBeenCalledOnce();
	},
);

it('applies an explicit add while an unchecked folder becomes a child project', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await mkdir(path.join(project, 'child'));
	await writeFile(path.join(project, 'child', 'draft'), 'child only');
	await writeFile(path.join(project, 'notes'), 'parent only');
	const reviewSync = async () => {
		await registerProjects(sandbox, ['project', 'project/child']);
		return ['notes'];
	};
	const result = await addWorkflow(
		Object.assign(new FakeUi(), {reviewSync}),
		['child', 'notes'],
		sandbox.options(project),
	);
	expect(result).toMatchObject({copied: ['notes'], notSelected: ['child/draft']});
	await expect(readText(library, 'child', 'draft')).rejects.toMatchObject({code: 'ENOENT'});
});

it('can approve only a removal when unchecked copies and removals change during review', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, 'later'), 'tracked');
	await git(project, 'add', 'later');
	for (const file of ['tracked.txt', 'later']) await writeFile(path.join(library, file), 'old copy');
	await writeFile(path.join(project, 'draft'), 'candidate');
	const reviewSync = async () => {
		await writeFile(path.join(library, 'later'), 'external change');
		await git(project, 'add', 'draft');
		return ['tracked.txt'];
	};
	const result = await pushWorkflow(Object.assign(new FakeUi(), {reviewSync}), true, sandbox.options(project));
	expect(result).toMatchObject({copied: [], removed: ['tracked.txt'], notSelected: ['draft', 'later']});
	expect(await readText(library, 'later')).toBe('external change');
	await expect(readText(library, 'draft')).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['copy', 'removal', 'nested ownership'] as const)(
	'rechecks an approved %s before applying any part of a partial review',
	async kind => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await mkdir(path.join(project, 'team'));
		await writeFile(path.join(project, 'team', 'draft'), 'selected');
		await writeFile(path.join(project, 'later'), 'unchecked');
		await writeFile(path.join(library, 'tracked.txt'), 'old copy');
		const reviewSync = async () => {
			if (kind === 'copy') await writeFile(path.join(project, 'team', 'draft'), 'updated');
			if (kind === 'removal') await git(project, 'rm', '--cached', 'tracked.txt');
			if (kind === 'nested ownership') await registerProjects(sandbox, ['project', 'project/team']);
			return ['team/draft', 'tracked.txt'];
		};
		await expect(
			pushWorkflow(Object.assign(new FakeUi(), {reviewSync}), true, sandbox.options(project)),
		).rejects.toThrow(/changed|nested project/i);
		expect(await readText(library, 'tracked.txt')).toBe('old copy');
		await expect(readText(library, 'team', 'draft')).rejects.toMatchObject({code: 'ENOENT'});
	},
);

it.each([{answer: []}, {answer: ['picked', 'unknown']}, {answer: ['picked', 'picked']}])(
	'rejects an invalid selection before copying ($answer)',
	async ({answer}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(project, 'picked'), 'expected');
		await writeFile(path.join(project, 'later'), 'unused');
		const ui = Object.assign(new FakeUi(), {reviewSync: async () => answer});
		await expect(addWorkflow(ui, ['picked', 'later'], sandbox.options(project))).rejects.toThrow(/choose files/i);
		await expect(readText(library, 'picked')).rejects.toMatchObject({code: 'ENOENT'});
	},
);
