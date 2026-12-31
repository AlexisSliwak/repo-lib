import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {initWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, initRepository, linkDirectory} from './helpers.js';

const publication = vi.hoisted(() => ({afterRename: undefined as ((to: string) => Promise<void>) | undefined}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			await actual.rename(...args);
			await publication.afterRename?.(String(args[1]));
		},
	};
});
afterEach(() => {
	publication.afterRename = undefined;
});

it.each(['replaced', 'redirected'].flatMap(change => [false, true].map(existing => ({change, existing}))))(
	'stops before publishing registrations for a $change worktree (existing library: $existing)',
	async ({change, existing}) => {
		await using sandbox = await createSandbox();
		await initRepository(path.join(sandbox.worktree, 'project'), {commit: false});
		if (existing) await mkdir(sandbox.library);
		await mkdir(path.dirname(sandbox.configPath));
		const ui = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]});
		ui.confirm = async message => {
			if (message.startsWith('Create your local library')) return true;
			await writeFile(sandbox.configPath, 'previous configuration');
			const original = path.join(sandbox.root, 'original');
			await rename(sandbox.worktree, original);
			if (change === 'replaced') await mkdir(sandbox.worktree);
			else await linkDirectory(original, sandbox.worktree);
			return true;
		};

		await expect(initWorkflow(ui, sandbox)).rejects.toThrow(/changed during initialization|links and junctions/u);
		expect(await readFile(sandbox.configPath, 'utf8')).toBe('previous configuration');
		if (existing) expect(await readdir(sandbox.library)).toEqual([]);
		else await expect(readdir(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
		expect((await readdir(sandbox.root)).filter(name => name.startsWith('.repo-lib-init-'))).toEqual([]);
		expect(ui.messagesOf('success')).toEqual([]);
	},
);

it('preserves the published library and previous configuration if the worktree changes at publication', async () => {
	await using sandbox = await createSandbox();
	await initRepository(path.join(sandbox.worktree, 'project'), {commit: false});
	await mkdir(path.dirname(sandbox.configPath));
	publication.afterRename = async to => {
		if (to === sandbox.library) {
			await writeFile(sandbox.configPath, 'previous configuration');
			await rename(sandbox.worktree, path.join(sandbox.root, 'original'));
			await mkdir(sandbox.worktree);
		}
	};
	const ui = new FakeUi({select: ['existing'], confirm: [true, true], text: [sandbox.library, sandbox.worktree]});
	await expect(initWorkflow(ui, sandbox)).rejects.toThrow(/worktree directory changed/iu);
	expect(await readFile(sandbox.configPath, 'utf8')).toBe('previous configuration');
	expect(await readdir(sandbox.library)).toEqual(['project']);
	expect(ui.messagesOf('warning').some(message => message.includes('was preserved'))).toBe(true);
});
