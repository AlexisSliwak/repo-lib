import {execFile} from 'node:child_process';
import {mkdir, readFile, readdir, realpath, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {addWorkflow, listWorkflow, pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

const execFileAsync = promisify(execFile);

it
	.runIf(process.platform === 'win32')
	.each(['add', 'push', 'pull', 'list'].flatMap(command => [false, true].map(existing => ({command, existing}))))(
	'$command rejects a source alias mapping to a different case-sensitive mirror (exists: $existing)',
	async ({command, existing}) => {
		await using sandbox = await createSandbox();
		const project = path.join(sandbox.worktree, 'A');
		await initRepository(project);
		expect(await realpath(path.join(sandbox.worktree, 'a'))).toBe(await realpath(project));
		await writeFile(path.join(project, 'private'), 'worktree private payload');
		await mkdir(sandbox.library);
		await execFileAsync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sandbox.library, 'enable'], {windowsHide: true});
		const stored = path.join(sandbox.library, 'a', 'private');
		await mkdir(path.dirname(stored));
		await writeFile(stored, 'registered mirror payload');
		const different = path.join(sandbox.library, 'A', 'private');
		if (existing) {
			await mkdir(path.dirname(different));
			await writeFile(different, 'other mirror payload');
		}
		await registerProjects(sandbox, ['a']);
		const before = await readFile(sandbox.configPath);
		const ui = new FakeUi({confirm: [true, true]});
		const options = sandbox.options(project);
		const operation =
			command === 'add'
				? addWorkflow(ui, ['private'], options)
				: command === 'push'
					? pushWorkflow(ui, false, options)
					: command === 'pull'
						? pullWorkflow(ui, options)
						: listWorkflow(ui, options);
		const result: unknown = await operation.catch(error => error);
		expect(await readFile(stored, 'utf8')).toBe('registered mirror payload');
		expect(await readText(project, 'private')).toBe('worktree private payload');
		if (existing) expect(await readFile(different, 'utf8')).toBe('other mirror payload');
		expect((await readdir(sandbox.library)).sort()).toEqual(existing ? ['A', 'a'] : ['a']);
		expect(await readFile(sandbox.configPath)).toEqual(before);
		expect(result).toBeInstanceOf(Error);
		expect((result as Error).message).toContain('Check the library directory casing and correct the registration');
		expect(ui.messages).toEqual([]);
	},
);

it.runIf(process.platform === 'win32').each(['add', 'push', 'pull', 'list'])(
	'%s keeps distinct native projects apart when the library is case-insensitive',
	async command => {
		await using sandbox = await createSandbox();
		await execFileAsync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sandbox.worktree, 'enable'], {
			windowsHide: true,
		});
		const registered = path.join(sandbox.worktree, 'a');
		const distinct = path.join(sandbox.worktree, 'A');
		await initRepository(registered);
		await initRepository(distinct);
		expect(await realpath(registered)).not.toBe(await realpath(distinct));
		const stored = path.join(sandbox.library, 'a', 'private');
		await mkdir(path.dirname(stored), {recursive: true});
		await writeFile(stored, 'registered project private payload');
		await writeFile(path.join(distinct, 'private'), 'distinct project private payload');
		await registerProjects(sandbox, ['a']);
		const before = await readFile(sandbox.configPath);
		const ui = new FakeUi({confirm: [true, true]});
		const options = sandbox.options(distinct);
		const operation =
			command === 'add'
				? addWorkflow(ui, ['private'], options)
				: command === 'push'
					? pushWorkflow(ui, false, options)
					: command === 'pull'
						? pullWorkflow(ui, options)
						: listWorkflow(ui, options);
		const result: unknown = await operation.catch(error => error);
		expect(await readFile(stored, 'utf8')).toBe('registered project private payload');
		expect(await readText(distinct, 'private')).toBe('distinct project private payload');
		expect(await readFile(sandbox.configPath)).toEqual(before);
		expect(result).toBeInstanceOf(Error);
		expect(ui.messages).toEqual([]);
	},
);

it.runIf(process.platform === 'win32').each(['add', 'push', 'pull', 'list'])(
	'%s accepts a registration whose different casing is a genuine native alias',
	async command => {
		await using sandbox = await createSandbox();
		const project = path.join(sandbox.worktree, 'Actual');
		await initRepository(project);
		const stored = path.join(sandbox.library, 'ACTUAL', 'private');
		await mkdir(path.dirname(stored), {recursive: true});
		await writeFile(stored, 'same project payload');
		await writeFile(path.join(project, 'private'), 'same project payload');
		await registerProjects(sandbox, ['ACTUAL']);
		const ui = new FakeUi({confirm: [true]});
		const options = sandbox.options(project);
		const result =
			command === 'add'
				? await addWorkflow(ui, ['private'], options)
				: command === 'push'
					? await pushWorkflow(ui, false, options)
					: command === 'pull'
						? await pullWorkflow(ui, options)
						: await listWorkflow(ui, options);
		expect(result).toEqual(command === 'list' ? ['private'] : {copied: [], removed: [], skipped: []});
		expect(await readFile(stored, 'utf8')).toBe('same project payload');
		expect(await readText(project, 'private')).toBe('same project payload');
	},
);
