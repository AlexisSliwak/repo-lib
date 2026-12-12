import {mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {pushWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

it.runIf(process.platform === 'win32').each(['existing', 'discovered', 'cross-mirror'])(
	'push rejects distinct native paths with a colliding identity in %s candidates',
	async kind => {
		await using sandbox = await createSandbox();
		await initRepository(sandbox.worktree);
		await mkdir(sandbox.library);
		await registerProjects(sandbox, ['.']);
		await writeFile(path.join(sandbox.worktree, 'K'), 'worktree kelvin');
		if (kind !== 'cross-mirror') await writeFile(path.join(sandbox.worktree, 'k'), 'worktree latin');
		if (kind !== 'discovered') await writeFile(path.join(sandbox.library, 'k'), 'stored latin');
		if (kind === 'existing') await writeFile(path.join(sandbox.library, 'K'), 'stored kelvin');
		if (kind !== 'cross-mirror')
			expect(await realpath(path.join(sandbox.worktree, 'k'))).not.toBe(
				await realpath(path.join(sandbox.worktree, 'K')),
			);
		const ui = new FakeUi({confirm: [true, true, true]});
		await expect(pushWorkflow(ui, kind !== 'existing', sandbox.options(sandbox.worktree))).rejects.toThrow(
			/ambiguous case identity/iu,
		);
		if (kind !== 'discovered') expect(await readText(sandbox.library, 'k')).toBe('stored latin');
		if (kind === 'existing') expect(await readText(sandbox.library, 'K')).toBe('stored kelvin');
		else await expect(readFile(path.join(sandbox.library, 'K'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(ui.messages.some(item => item.kind === 'success' || item.message.startsWith('New untracked files'))).toBe(
			false,
		);
	},
);

it.runIf(process.platform === 'win32').each([
	['k', 'K'],
	['σ', 'Σ'],
])('bulk push recognizes real native aliases %s and %s across mirrors', async (storedName, sourceName) => {
	await using sandbox = await createSandbox();
	await initRepository(sandbox.worktree);
	await mkdir(sandbox.library);
	await registerProjects(sandbox, ['.']);
	await writeFile(path.join(sandbox.library, storedName), 'old');
	await writeFile(path.join(sandbox.worktree, sourceName), 'updated');
	expect(await realpath(path.join(sandbox.worktree, storedName))).toBe(
		await realpath(path.join(sandbox.worktree, sourceName)),
	);
	const ui = new FakeUi({confirm: [true, true]});
	const result = await pushWorkflow(ui, true, sandbox.options(sandbox.worktree));
	expect(result.copied).toEqual([storedName]);
	expect(await readText(sandbox.library, storedName)).toBe('updated');
	expect(ui.messages.some(item => item.message.startsWith('New untracked files'))).toBe(false);
});
