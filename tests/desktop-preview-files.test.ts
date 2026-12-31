import path from 'node:path';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import {expect, it} from 'vitest';
import {Operations} from '../desktop/operations.js';
import type {Progress} from '../desktop/contracts.js';
import {
	addWorkflow,
	discoverWorkflow,
	pullWorkflow,
	pushWorkflow,
	type ReadReviewFile,
	type SyncReview,
} from '../src/core/workflows.js';
import {maxReviewBytes} from '../src/core/filesystem.js';
import {createSandbox, FakeUi, git, linkDirectory} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it.each(['store', 'restore'] as const)(
	'previews the actual destination before and after %s, including removed library copies',
	async direction => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		const options = sandbox.options(project);
		await writeFile(path.join(project, 'edit'), 'worktree');
		await writeFile(path.join(library, 'edit'), 'library');
		await writeFile(path.join(direction === 'store' ? project : library, 'new'), '');
		await writeFile(path.join(library, 'tracked.txt'), 'library only');
		const reviews: SyncReview[] = [];
		const reviewSync = async (plan: SyncReview, preview: ReadReviewFile) => {
			reviews.push(plan);
			const signal = new AbortController().signal;
			const old = direction === 'store' ? 'library' : 'worktree';
			const next = direction === 'store' ? 'worktree' : 'library';
			if (plan.replace.length)
				expect(await preview('edit', signal)).toEqual({
					kind: 'text',
					before: old,
					after: next,
					beforeBytes: old.length,
					afterBytes: next.length,
				});
			if (plan.create.length)
				expect(await preview('new', signal)).toEqual({
					kind: 'text',
					before: '',
					after: '',
					beforeBytes: null,
					afterBytes: 0,
				});
			if (plan.removeFromLibrary.length)
				expect(await preview('tracked.txt', signal)).toEqual({
					kind: 'text',
					before: 'library only',
					after: '',
					beforeBytes: 12,
					afterBytes: null,
				});
			for (const other of ['../file', 'remote-repo.txt', '.', '/outside'])
				await expect(preview(other, signal)).rejects.toThrow(/outside the current review/);
			return false;
		};
		const ui = Object.assign(new FakeUi(), {reviewSync});
		if (direction === 'store') await expect(pushWorkflow(ui, options)).rejects.toThrow(/cancelled/i);
		await expect(direction === 'store' ? discoverWorkflow(ui, options) : pullWorkflow(ui, options)).rejects.toThrow(
			/cancelled/i,
		);
		expect(reviews).toMatchObject(
			direction === 'store'
				? [
						{create: [], replace: ['edit'], removeFromLibrary: ['tracked.txt']},
						{create: ['new'], replace: [], removeFromLibrary: []},
					]
				: [{create: ['new'], replace: ['edit'], removeFromLibrary: ['tracked.txt']}],
		);
	},
);

it('shows metadata for binary, invalid UTF-8 and large files, and preserves BOM and literal markup for text', async () => {
	await using sandbox = await createSandbox();
	const {project} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	const text = '\ufeff<notes>\r\n\tRésumé 日本語';
	const entries = {
		binary: Buffer.from([0, 2]),
		verticalTab: Buffer.from('a\vb'),
		escape: Buffer.from('a\u001bb'),
		deleteChar: Buffer.from('a\u007fb'),
		c1: Buffer.from('a\u009fb'),
		invalid: Buffer.from([255]),
		large: Buffer.alloc(maxReviewBytes + 1, 97),
		text: Buffer.from(text),
	};
	for (const [file, data] of Object.entries(entries)) await writeFile(path.join(project, file), data);
	await expect(
		addWorkflow(
			Object.assign(new FakeUi(), {
				reviewSync: async (_plan: SyncReview, preview: ReadReviewFile) => {
					const signal = new AbortController().signal;
					for (const [file, data] of Object.entries(entries)) {
						const result = await preview(file, signal);
						expect(result).toEqual(
							file === 'text'
								? {kind: 'text', before: '', after: text, beforeBytes: null, afterBytes: data.length}
								: {kind: file === 'large' ? 'large' : 'binary', beforeBytes: null, afterBytes: data.length},
						);
					}
					return false;
				},
			}),
			Object.keys(entries),
			sandbox.options(project),
		),
	).rejects.toThrow(/cancelled/i);
});

it.each(['edited bytes', 'registered child', 'bare library child', 'new index entry', 'junction'] as const)(
	'refuses to reveal a planned file after %s appears',
	async change => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		const folder = path.join(project, 'team');
		await mkdir(folder);
		await writeFile(path.join(folder, 'private'), 'safe snapshot');
		const reviewSync = async (_plan: SyncReview, preview: ReadReviewFile) => {
			if (change === 'edited bytes') await writeFile(path.join(folder, 'private'), 'unreviewed bytes');
			if (change === 'registered child') await registerProjects(sandbox, ['project', 'project/team']);
			if (change === 'bare library child') await git(sandbox.root, 'init', '--bare', path.join(library, 'team'));
			if (change === 'new index entry') await git(project, 'add', 'team/private');
			if (change === 'junction') {
				await rename(folder, path.join(sandbox.root, 'outside'));
				await linkDirectory(path.join(sandbox.root, 'outside'), folder);
			}
			await expect(preview('team/private', new AbortController().signal)).rejects.toThrow();
			return false;
		};
		await expect(
			addWorkflow(Object.assign(new FakeUi(), {reviewSync}), ['team'], sandbox.options(project)),
		).rejects.toThrow(/cancelled/i);
	},
);

it('discards outstanding content after a newer selection or an answer and keeps it out of progress events', async () => {
	const events: Progress[] = [];
	const ops = new Operations(e => events.push(e));
	const plan: SyncReview = {
		direction: 'store',
		sourceRoot: '/work',
		destinationRoot: '/lib',
		create: ['a', 'b'],
		replace: [],
		removeFromLibrary: [],
	};
	let finish!: () => void;
	const gate = new Promise<void>(resolve => {
		finish = resolve;
	});
	const op = ops.run(async ui => {
		await ui.reviewSync(plan, async file => {
			if (file === 'a') await gate;
			return {kind: 'text', before: '', after: 'private document', beforeBytes: null, afterBytes: 16};
		});
		return {};
	});
	await Promise.resolve();
	const event = events[0]!;
	if (event.kind !== 'prompt') throw Error('Missing prompt');
	const id = event.prompt.id;
	const first = ops.preview(id, 'a');
	await Promise.resolve();
	const second = ops.preview(id, 'b');
	finish();
	expect(await first).toEqual({kind: 'unavailable'});
	expect(await second).toMatchObject({kind: 'text'});
	const late = ops.preview(id, 'b');
	expect(ops.answer(id, false)).toBe(true);
	expect(await late).toEqual({kind: 'unavailable'});
	expect(await op).toEqual({status: 'completed'});
	expect(await ops.preview(id, 'a')).toEqual({kind: 'unavailable'});
	expect(JSON.stringify(events)).not.toContain('private document');
});
