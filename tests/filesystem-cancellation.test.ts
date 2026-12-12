import {mkdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {removeTrackedLibraryPaths} from '../src/core/filesystem.js';
import {pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const interruption = vi.hoisted(() => ({
	controller: undefined as AbortController | undefined,
	removedPath: '',
	readDirectory: '',
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		rm: async (...args: Parameters<typeof actual.rm>) => {
			await actual.rm(...args);
			if (String(args[0]) === interruption.removedPath) interruption.controller?.abort(new CancelledError());
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			const entries = await actual.readdir(...args);
			if (String(args[0]) === interruption.readDirectory) interruption.controller?.abort(new CancelledError());
			return entries;
		},
	};
});

afterEach(() => {
	interruption.controller = undefined;
	interruption.removedPath = '';
	interruption.readDirectory = '';
});

it.each(['push', 'pull'])('%s stops pruning after cancellation between tracked entries', async command => {
	await using sandbox = await createSandbox();
	const {project, library: stored} = await createProjectPair(sandbox, 'project', {commit: false});
	for (const name of ['a-tracked', 'b-tracked']) {
		await writeFile(path.join(project, name), 'tracked');
		await writeFile(path.join(stored, name), 'old payload');
	}
	await git(project, 'add', '--', 'a-tracked', 'b-tracked');
	await registerProjects(sandbox, ['project']);
	interruption.controller = new AbortController();
	interruption.removedPath = path.join(stored, 'a-tracked');
	const ui = new FakeUi({confirm: command === 'push' ? [true, true] : [true], signal: interruption.controller.signal});
	const options = sandbox.options(project);
	await expect(
		command === 'push' ? pushWorkflow(ui, false, options) : pullWorkflow(ui, options),
	).rejects.toBeInstanceOf(CancelledError);
	await expect(stat(path.join(stored, 'a-tracked'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(stored, 'b-tracked')).toBe('old payload');
	expect(ui.messagesOf('success')).toEqual([]);
});

it.each(['before cleanup', 'during directory inspection'])(
	'preserves a tracked directory when cancelled %s',
	async timing => {
		await using sandbox = await createSandbox();
		const directory = path.join(sandbox.library, 'tracked');
		await mkdir(directory, {recursive: true});
		await writeFile(path.join(directory, 'payload'), 'keep');
		interruption.controller = new AbortController();
		if (timing === 'before cleanup') interruption.controller.abort(new CancelledError());
		else interruption.readDirectory = directory;
		await expect(
			removeTrackedLibraryPaths(sandbox.library, new Set(['tracked']), [], undefined, interruption.controller.signal),
		).rejects.toBeInstanceOf(CancelledError);
		expect(await readText(directory, 'payload')).toBe('keep');
	},
);
