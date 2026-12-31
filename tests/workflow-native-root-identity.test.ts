import {savedFiles} from './workflow-fixture.js';
import {mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {saveConfig} from '../src/core/config.js';
import {addWorkflow, pullWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';

const execFileAsync = promisify(execFile);

it
	.runIf(process.platform === 'win32')
	.each(
		['add', 'push', 'pull', 'list'].flatMap(command => ['unicode', 'case-sensitive'].map(mode => ({command, mode}))),
	)('$command rejects a distinct $mode sibling before using its index or library mapping', async ({command, mode}) => {
	await using sandbox = await createSandbox();
	if (mode === 'case-sensitive') {
		// Alter only the isolated fixture, never an existing user directory.
		await execFileAsync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sandbox.worktree, 'enable'], {
			windowsHide: true,
		});
	}
	const inside = path.join(sandbox.worktree, mode === 'unicode' ? 'k' : 'a');
	const outside = path.join(sandbox.worktree, mode === 'unicode' ? '\u212A' : 'A');
	await initRepository(inside);
	await initRepository(outside);
	// Native identity distinguishes these names even though JavaScript
	// lowercasing aliases them. Index and payload must refer to one project.
	expect(await realpath(inside)).not.toBe(await realpath(outside));
	await writeFile(path.join(inside, 'secret.source'), 'original tracked source');
	await git(inside, 'add', 'secret.source');
	await git(inside, 'commit', '-m', 'track protected source');
	await writeFile(path.join(outside, 'secret.source'), 'outside untracked payload');
	await mkdir(sandbox.library);
	await writeFile(path.join(sandbox.library, 'secret.source'), 'stored library payload');
	await saveConfig(
		{worktreeRoot: inside, libraryRoot: sandbox.library, projects: ['.']},
		{configPath: sandbox.configPath},
	);
	const configBefore = await readFile(sandbox.configPath);
	const ui = new FakeUi({confirm: [true, true]});
	const options = sandbox.options(outside);
	const operation =
		command === 'add'
			? addWorkflow(ui, ['secret.source'], options)
			: command === 'push'
				? pushWorkflow(ui, options)
				: command === 'pull'
					? pullWorkflow(ui, options)
					: savedFiles(ui, options);
	await expect(operation).rejects.toThrow();
	expect(await readText(inside, 'secret.source')).toBe('original tracked source');
	expect(await readText(outside, 'secret.source')).toBe('outside untracked payload');
	expect(await readText(sandbox.library, 'secret.source')).toBe('stored library payload');
	expect(await readFile(sandbox.configPath)).toEqual(configBefore);
	expect(ui.messages).toEqual([]);
});
