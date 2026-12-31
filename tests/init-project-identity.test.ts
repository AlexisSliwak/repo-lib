import {execFile} from 'node:child_process';
import {mkdir, readdir, realpath} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {loadConfig} from '../src/core/config.js';
import {initWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';

const execFileAsync = promisify(execFile);

it.runIf(process.platform === 'win32').each([false, true])(
	'rejects colliding initialization registrations before publication (existing destination: %s)',
	async existing => {
		await using sandbox = await createSandbox();
		await execFileAsync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sandbox.worktree, 'enable'], {
			windowsHide: true,
		});
		for (const name of ['a', 'A']) {
			const repository = path.join(sandbox.worktree, name);
			await initRepository(repository);
			await git(repository, 'remote', 'add', 'origin', `https://example.invalid/${name}`);
		}
		expect(await realpath(path.join(sandbox.worktree, 'a'))).not.toBe(await realpath(path.join(sandbox.worktree, 'A')));
		if (existing) await mkdir(sandbox.library);
		const ui = new FakeUi({confirm: [true], select: ['existing'], text: [sandbox.library, sandbox.worktree]});
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow(/duplicate project/iu);
		if (existing) expect(await readdir(sandbox.library)).toEqual([]);
		else await expect(readdir(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readdir(path.dirname(sandbox.configPath))).rejects.toMatchObject({code: 'ENOENT'});
		expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
	},
);

it.runIf(process.platform === 'win32').each([false, true])(
	'permits declining a colliding local-only registration (existing destination: %s)',
	async existing => {
		await using sandbox = await createSandbox();
		await execFileAsync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sandbox.worktree, 'enable'], {
			windowsHide: true,
		});
		await initRepository(path.join(sandbox.worktree, 'a'));
		await initRepository(path.join(sandbox.worktree, 'A'));
		expect(await realpath(path.join(sandbox.worktree, 'a'))).not.toBe(await realpath(path.join(sandbox.worktree, 'A')));
		if (existing) await mkdir(sandbox.library);
		const ui = new FakeUi({
			select: ['existing'],
			text: [sandbox.library, sandbox.worktree],
			confirm: [true, true, false],
		});
		await initWorkflow(ui, {configPath: sandbox.configPath});
		const config = await loadConfig(sandbox);
		expect(config.projects).toHaveLength(1);
		expect(await readdir(sandbox.library)).toEqual(config.projects);
		expect(await readdir(path.join(sandbox.library, config.projects[0]!))).toEqual([]);
	},
);
