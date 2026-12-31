import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {CancelledError} from '../src/core/errors.js';
import {initWorkflow} from '../src/core/workflows.js';
import {linkDirectory, createSandbox, FakeUi, initRepository} from './helpers.js';

it.each(['directory', 'junction', 'ancestor'].flatMap(change => [false, true].map(cancel => ({change, cancel}))))(
	'preserves redirected/replaced staging ($change, cancel=$cancel)',
	async ({change, cancel}) => {
		await using sandbox = await createSandbox();
		await initRepository(path.join(sandbox.worktree, 'project'), {commit: false});
		const parent = path.join(sandbox.root, 'parent');
		const library = path.join(parent, 'library');
		let preservedSentinel = '';
		let staging = '';
		const ui = new FakeUi({select: ['existing'], text: [library, sandbox.worktree]});
		ui.confirm = async message => {
			if (message.startsWith('Create your local library')) return true;
			const name = (await readdir(parent)).find(value => value.startsWith('.repo-lib-init-'))!;
			staging = path.join(parent, name);
			if (change === 'ancestor') {
				const relocated = path.join(sandbox.root, 'original-parent');
				await rename(parent, relocated);
				await linkDirectory(relocated, parent);
				preservedSentinel = path.join(relocated, name, 'sentinel');
			} else {
				await rename(staging, path.join(sandbox.root, 'original-stage'));
				if (change === 'directory') await mkdir(staging);
				else {
					const external = path.join(sandbox.root, 'external-stage');
					await mkdir(external);
					await linkDirectory(external, staging);
				}
				preservedSentinel = path.join(staging, 'sentinel');
			}
			await writeFile(preservedSentinel, 'external contents');
			if (cancel) throw new CancelledError();
			return true;
		};
		await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow();
		expect(await readFile(preservedSentinel, 'utf8')).toBe('external contents');
		expect(await readdir(staging)).toEqual(['sentinel']);
		await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readdir(library)).rejects.toMatchObject({code: 'ENOENT'});
		expect(
			ui.messages.some(
				message =>
					message.kind === 'warning' && message.message.includes('staging') && message.message.includes('preserved'),
			),
		).toBe(true);
		expect(ui.messagesOf('success')).toEqual([]);
	},
);
