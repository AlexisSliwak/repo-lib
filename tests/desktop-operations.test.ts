import path from 'node:path';
import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import {expect, it} from 'vitest';
import {Operations} from '../desktop/operations.js';
import type {Progress, Prompt} from '../desktop/contracts.js';
import {registerWorkflow, pushWorkflow, listWorkflow} from '../src/core/workflows.js';
import {GitCommandError} from '../src/core/git.js';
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
	let answer: boolean | string[] | undefined;
	const result = operations.run(async ui => {
		answer = await ui.reviewSync!(plan, async () => {
			throw new Error('No preview requested');
		});
		return {};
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
	expect(await result).toEqual({status: 'completed'});
	expect(answer).toEqual(['c', 'a']);
});

it('only accepts responses to the current prompt and permits declining an optional action', async () => {
	const {operations, question} = session();
	const answers: (string | boolean)[] = [];
	const completed = operations.run(async ui => {
		answers.push(await ui.select('Project', [{label: 'Project A', value: 'a'}]));
		answers.push(await ui.confirm('Register?'));
		return {};
	});
	await Promise.resolve();
	const select = question();
	expect(operations.answer(select.id, 'outside')).toBe(false);
	expect(operations.answer(select.id, 'a')).toBe(true);
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(operations.answer(select.id, 'a')).toBe(false);
	expect(operations.answer(question().id, 'true')).toBe(false);
	expect(operations.answer(question().id, false)).toBe(true);
	expect(await completed).toEqual({status: 'completed'});
	expect(answers).toEqual(['a', false]);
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
	expect(operations.directoryQuestion(id)).toMatchObject({id, message: 'Directory'});
	expect(operations.answer(id, '  ')).toBe(false);
	const draining = operations.cancel();
	expect(() => operations.run(async () => ({}))).toThrow(/already running/u);
	const result = await done;
	expect(await draining).toEqual(result);
	expect(result.status).toBe('cancelled');
	expect(result.message).toContain('cleanup failed');
	expect(result.reason).toBe('partial output');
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

it('explains a refused Git overwrite without exposing ignored filenames or offering a blind retry', async () => {
	const {operations} = session();
	const result = await operations.run(async () => {
		throw new GitCommandError('work', ['-c', 'submodule.recurse=false', 'merge', '--no-overwrite-ignore'], {
			exitCode: 1,
			stdout: Buffer.alloc(0),
			stderr: Buffer.from('The following untracked working tree files would be overwritten by merge:\nfixture.env'),
		});
	});
	expect(result).toMatchObject({status: 'failed', reason: 'git conflict'});
	expect(result.message).toMatch(/overwritten.*ignored.*back up/);
	expect(result.message).not.toContain('fixture.env');
	expect(result.retryRemote).toBeUndefined();
});

it.each([
	['ls-remote', 'authentication failed', /SSH agent/u, true],
	['fetch', 'unknown host', /connection/u, true],
	['clone', 'permission denied', /credential helper/u, true],
	['-c', 'local conflict', /repository status/u, false],
	['config', 'cannot lock', /repository status/u, false],
] as const)('redacts Git details and only suggests safe retries after %s', async (command, reason, action, retry) => {
	const {operations, messages} = session();
	const secret = 'https://user:secret@example.invalid/private';
	const result = await operations.run(async () => {
		throw new GitCommandError('/private', [command, secret], {
			exitCode: 128,
			stdout: Buffer.from(secret),
			stderr: Buffer.from(reason + ' ' + secret),
		});
	});
	expect(result.status).toBe('failed');
	expect(result.message).toMatch(action);
	expect(Boolean(result.retryRemote)).toBe(retry);
	expect(JSON.stringify([messages, result])).not.toMatch(/private|secret|example\.invalid/u);
});

it.each([
	['ENOSPC', 'write', /free some space/iu],
	['EACCES', 'read', /permissions/u],
	['EPERM', 'rename', /permissions/u],
	['ENOENT', 'spawn git', /install Git/iu],
] as const)('gives actionable recovery for %s and avoids leaking error paths', async (code, action, advice) => {
	const {operations} = session();
	const result = await operations.run(async () => {
		throw Object.assign(new Error(action + ' /private/.env'), {code});
	});
	expect(result.status).toBe('failed');
	expect(result.message).toMatch(advice);
	expect(result.message).not.toContain('private');
	expect(result.retryRemote).toBeUndefined();
});

it('separates the displayed comparison from prompts and revokes it on navigation, cancellation and new work', async () => {
	const {operations, messages} = session();
	const sample = {kind: 'text' as const, before: 'local', after: 'saved', beforeBytes: 5, afterBytes: 5};
	const unavailable = {kind: 'unavailable'};
	let id = 0;
	const show = () =>
		operations.run(async () => {
			id = operations.presentComparison(async file => {
				if (file !== '.env') throw Error('not listed');
				return sample;
			});
			expect(await operations.compare(id, '.env')).toEqual(unavailable);
			return {};
		});
	await show();
	expect(await operations.compare(id, '.env')).toEqual(sample);
	expect(await operations.compare(id, '../x')).toEqual(unavailable);
	expect(await operations.compare(id, {})).toEqual(unavailable);
	expect(await operations.preview(id, '.env')).toEqual(unavailable);
	expect(operations.answer(id, ['.env'])).toBe(false);
	const old = id;
	await show();
	expect(await operations.compare(old, '.env')).toEqual(unavailable);
	operations.forgetComparison();
	expect(await operations.compare(id, '.env')).toEqual(unavailable);
	await show();
	await operations.cancel();
	expect(await operations.compare(id, '.env')).toEqual(unavailable);
	expect(messages).toEqual([]);
});

it('cancels and drains an in-flight comparison before a sync can change files', async () => {
	const {operations} = session();
	let start!: () => void, finish!: () => void;
	const started = new Promise<void>(resolve => {
		start = resolve;
	});
	const finished = new Promise<void>(resolve => {
		finish = resolve;
	});
	let id = 0;
	await operations.run(async () => {
		id = operations.presentComparison(async (_file, signal) => {
			start();
			await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
			await finished;
			return {kind: 'binary', beforeBytes: 2, afterBytes: 1};
		});
		return {};
	});
	const comparing = operations.compare(id, 'local');
	await started;
	let wrote = false;
	const next = operations.run(async () => {
		wrote = true;
		return {};
	});
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(wrote).toBe(false);
	finish();
	expect(await comparing).toEqual({kind: 'unavailable'});
	expect((await next).status).toBe('completed');
	expect(wrote).toBe(true);
	expect(await operations.compare(id, 'local')).toEqual({kind: 'unavailable'});
});

it('permits folder selection only during an active path or local repository prompt', async () => {
	const {operations, question} = session();
	const result = operations.run(async ui => {
		await ui.text('Profile name', '', {initial: ''});
		await ui.text('Repository address', '', {initial: '', localRepository: true, detail: 'Choose a repository'});
		return {};
	});
	await Promise.resolve();
	const first = question();
	expect(operations.directoryQuestion(first.id)).toBeUndefined();
	operations.answer(first.id, 'Work');
	await new Promise<void>(resolve => setImmediate(resolve));
	const address = question();
	expect(operations.directoryQuestion(first.id)).toBeUndefined();
	expect(operations.directoryQuestion(address.id)).toMatchObject({
		localRepository: true,
		detail: 'Choose a repository',
	});
	await operations.cancel();
	expect(operations.directoryQuestion(address.id)).toBeUndefined();
	expect(await result).toMatchObject({status: 'cancelled'});
});
