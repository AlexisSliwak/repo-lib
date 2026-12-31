import {mkdir, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {initWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, initRepository} from './helpers.js';

const publication = vi.hoisted(() => ({destination: ''}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			// POSIX rename replaces an existing empty directory. Model that behavior
			// on Windows too, where native rename instead returns EEXIST/EPERM.
			if (process.platform === 'win32' && String(args[1]) === publication.destination) {
				try {
					await actual.rmdir(args[1]);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
			}
			return actual.rename(...args);
		},
	};
});
afterEach(() => {
	publication.destination = '';
});

it.each(['empty', 'nonempty'])(
	'preserves a destination that appears %s while initialization waits for choices',
	async contents => {
		const sandbox = await createSandbox();
		try {
			await initRepository(path.join(sandbox.worktree, 'project'), {commit: false});
			let identity: Awaited<ReturnType<typeof stat>> | undefined;
			const ui = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]});
			ui.confirm = async message => {
				if (message.startsWith('Create your local library')) return true;
				await mkdir(sandbox.library);
				if (contents === 'nonempty') await writeFile(path.join(sandbox.library, 'external'), 'preserve');
				identity = await stat(sandbox.library);
				publication.destination = sandbox.library;
				return true;
			};
			await expect(initWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow(/destination.*appeared/iu);
			expect((await stat(sandbox.library)).ino).toBe(identity!.ino);
			expect(await readdir(sandbox.library)).toEqual(contents === 'empty' ? [] : ['external']);
			await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
			expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
			expect(ui.messagesOf('success')).toEqual([]);
		} finally {
			publication.destination = '';
			await sandbox.cleanup();
		}
	},
);
