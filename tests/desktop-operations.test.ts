import path from 'node:path';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {expect, it} from 'vitest';
import {Operations} from '../desktop/operations.js';
import type {Progress, Prompt} from '../desktop/contracts.js';
import {registerWorkflow, pushWorkflow, listWorkflow} from '../src/core/workflows.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

function session() {
	const messages: Progress[] = [];
	const operations = new Operations(event => messages.push(event));
	const question = (): Prompt => {
		const last = messages.at(-1);
		if (last?.kind !== 'prompt') throw new Error('Expected a workflow prompt');
		return last.prompt;
	};
	return {messages, operations, question};
}

it('accepts only unique files named in the pending review and rejects stale submissions', async () => {
	const {operations, question} = session();
	const plan = {
		direction: 'store' as const,
		sourceRoot: '/work',
		destinationRoot: '/lib',
		create: ['a'],
		replace: ['b'],
		removeFromLibrary: ['c'],
	};
	const result = operations.run(async ui => {
		const answer = await ui.reviewSync!(plan, async () => {
			throw new Error('No preview requested');
		});
		return {files: Array.isArray(answer) ? answer : []};
	});
	await Promise.resolve();
	const id = question().id;
	const sparse: string[] = [];
	sparse.length = 1;
	for (const invalid of [true, 'a', [], ['a', 'a'], ['../a'], ['B'], [3], sparse, {}]) {
		expect(operations.answer(id, invalid)).toBe(false);
	}
	expect(operations.answer(id + 1, ['a'])).toBe(false);
	expect(operations.answer(id, ['c', 'a'])).toBe(true);
	expect(operations.answer(id, ['b'])).toBe(false);
	expect(await result).toEqual({status: 'completed', files: ['c', 'a']});
});

it('only accepts responses to the current prompt and permits declining an optional action', async () => {
	const {operations, question} = session();
	const completed = operations.run(async ui => {
		const choice = await ui.select('Project', [{label: 'Project A', value: 'a'}]);
		const add = await ui.confirm('Register?');
		return {files: [choice, String(add)]};
	});
	await Promise.resolve();
	const select = question();
	expect(operations.answer(select.id, 'outside')).toBe(false);
	expect(operations.answer(select.id, 'a')).toBe(true);
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(operations.answer(select.id, 'a')).toBe(false);
	expect(operations.answer(question().id, 'true')).toBe(false);
	expect(operations.answer(question().id, false)).toBe(true);
	expect(await completed).toEqual({status: 'completed', files: ['a', 'false']});
});

it('drains cancellation before admitting a new operation and preserves cleanup diagnostics', async () => {
	const {operations, question} = session();
	const done = operations.run(async ui => {
		try {
			await ui.text('Directory');
		} catch (error) {
			throw new AtomicCleanupError('/fixture.tmp', error, new Error('cleanup failed'));
		}
		return {};
	});
	await Promise.resolve();
	const id = question().id;
	expect(operations.isDirectoryQuestion(id)).toBe(true);
	expect(operations.answer(id, '  ')).toBe(false);
	const draining = operations.cancel();
	expect(() => operations.run(async () => ({}))).toThrow(/already running/u);
	const result = await done;
	expect(await draining).toEqual(result);
	expect(result.status).toBe('cancelled');
	expect(result.message).toContain('cleanup failed');
	expect(operations.answer(id, 'late')).toBe(false);
	expect(await operations.run(async () => ({}))).toEqual({status: 'completed'});
});

it('forwards warnings, reports failure, and omits per-file log messages on read-only listings', async () => {
	const {operations, messages} = session();
	const result = await operations.run(async ui => {
		ui.info('a-file');
		ui.warn('original warning');
		await ui.busy('Listing', async () => {
			throw new Error('unavailable');
		});
		return {};
	}, true);
	expect(result).toEqual({status: 'failed', message: 'unavailable'});
	expect(messages).toEqual([
		{kind: 'message', level: 'warn', message: 'original warning'},
		{kind: 'busy', message: 'Listing'},
		{kind: 'busy', message: ''},
	]);
});

it('registers a selected local checkout without copying untracked or tracked files', async () => {
	await using sandbox = await createSandbox();
	const checkout = path.join(sandbox.worktree, 'selected');
	await initRepository(checkout);
	await mkdir(sandbox.library);
	await writeFile(path.join(checkout, 'notes'), 'local');
	await registerProjects(sandbox, []);
	const ui = new FakeUi();
	const options = {
		...sandbox.options(checkout),
		selectedProject: {root: checkout, worktreeRoot: sandbox.worktree, libraryRoot: sandbox.library},
	};
	expect(await registerWorkflow(ui, options)).toBe('selected');
	expect(ui.messagesOf('warning').join(' ')).toContain('tracked source');
	expect(await listWorkflow(new FakeUi(), options)).toEqual([]);
	expect(await readFile(path.join(checkout, 'notes'), 'utf8')).toBe('local');
});

it.each(['register', 'list', 'push'] as const)(
	'rejects an enclosing Git checkout for a stale desktop %s selection',
	async command => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		const selected = path.join(sandbox.worktree, 'child');
		await mkdir(selected);
		await registerProjects(sandbox, ['.', 'child']);
		await writeFile(path.join(sandbox.library, 'tracked.txt'), 'unchanged library copy');
		const ui = new FakeUi({confirm: [true]});
		const options = {
			...sandbox.options(selected),
			selectedProject: {root: selected, worktreeRoot: sandbox.worktree, libraryRoot: sandbox.library},
		};
		const result =
			command === 'register'
				? registerWorkflow(ui, options)
				: command === 'list'
					? listWorkflow(ui, options)
					: pushWorkflow(ui, false, options);
		await expect(result).rejects.toThrow(/workspace changed/u);
		expect(await readFile(path.join(sandbox.library, 'tracked.txt'), 'utf8')).toBe('unchanged library copy');
		await expect(stat(path.join(sandbox.library, 'child'))).rejects.toMatchObject({code: 'ENOENT'});
	},
);
