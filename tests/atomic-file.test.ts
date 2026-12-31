import {mkdir, readFile, readdir, rename, rm, rmdir, stat, utimes, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {captureCopyState, copyFileAtomic} from '../src/core/filesystem.js';
import {initWorkflow, profileWorkflow} from '../src/core/workflows.js';
import {loadConfig} from '../src/core/config.js';
import {profileRoot} from '../src/core/profiles.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';
import {FakeUi} from './helpers.js';
import {replaceFileAtomic} from '../src/core/atomic-file.js';
import {createSandbox, type Sandbox} from './helpers.js';

const failures = vi.hoisted(() => ({
	rename: false,
	noHardLinks: false,
	initializationRename: false,
	afterCopy: undefined as ((source: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
			await actual.copyFile(...args);
			await failures.afterCopy?.(String(args[0]));
		},
		link: async (...args: Parameters<typeof actual.link>) => {
			if (failures.noHardLinks) throw Object.assign(new Error('hard links unsupported'), {code: 'EPERM'});
			return actual.link(...args);
		},
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (failures.rename || (failures.initializationRename && String(args[0]).includes('.repo-lib-init-')))
				throw Object.assign(new Error('replacement denied'), {code: 'EPERM'});
			return actual.rename(...args);
		},
	};
});

describe('atomic replacement failure safety', () => {
	let sandbox: Sandbox;
	beforeEach(async () => {
		sandbox = await createSandbox();
		await mkdir(sandbox.library);
	});
	afterEach(async () => {
		failures.rename = false;
		failures.noHardLinks = false;
		failures.initializationRename = false;
		failures.afterCopy = undefined;
		await sandbox.cleanup();
	});

	it('keeps a competing creation even after the final staging check when publishing a new file', async () => {
		const destination = path.join(sandbox.library, 'new-file');
		await expect(
			replaceFileAtomic(
				destination,
				async temporary => {
					await writeFile(temporary, 'reviewed');
					await writeFile(destination, 'arrived at publication', {flag: 'wx'});
				},
				'create',
			),
		).rejects.toThrow(/appeared|exist/i);
		expect(await readFile(destination, 'utf8')).toBe('arrived at publication');
		expect(await readdir(sandbox.library)).toEqual(['new-file']);
	});

	it('does not fall back to overwrite when a filesystem refuses exclusive publication', async () => {
		failures.noHardLinks = true;
		const destination = path.join(sandbox.library, 'new-file');
		await expect(replaceFileAtomic(destination, temp => writeFile(temp, 'sensitive'), 'create')).rejects.toThrow(
			/hard link support/i,
		);
		expect(await readdir(sandbox.library)).toEqual([]);
	});

	it('publishes the complete staged file with only its final name', async () => {
		const destination = path.join(sandbox.library, 'new-file');
		await replaceFileAtomic(
			destination,
			async temporary => {
				await writeFile(temporary, 'complete');
				await expect(stat(destination)).rejects.toMatchObject({code: 'ENOENT'});
			},
			'create',
		);
		expect(await readFile(destination, 'utf8')).toBe('complete');
		expect((await stat(destination)).nlink).toBe(1);
		expect(await readdir(sandbox.library)).toEqual(['new-file']);
	});

	it.each(['source', 'destination'])('preserves the destination if the %s changes during staging', async side => {
		const source = path.join(sandbox.worktree, 'payload');
		const destination = path.join(sandbox.library, 'payload');
		await writeFile(source, 'source');
		await writeFile(destination, 'original');
		failures.afterCopy = async () => {
			await writeFile(side === 'source' ? source : destination, 'concurrent edit');
		};
		await expect(copyFileAtomic(source, destination, sandbox.library)).rejects.toThrow(/changed/u);
		expect(await readFile(destination, 'utf8')).toBe(side === 'source' ? 'original' : 'concurrent edit');
		expect(await readFile(source, 'utf8')).toBe(side === 'source' ? 'concurrent edit' : 'source');
		expect(await readdir(sandbox.library)).toEqual(['payload']);
	});

	it.each(syncCommands)('stops %s if a checkout takes over the library root during staging', async command => {
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(project, 'local'), 'unsaved');
		await writeFile(path.join(library, 'local'), 'saved');
		failures.afterCopy = async () => {
			await mkdir(path.join(sandbox.library, '.git'));
		};
		const ui = new FakeUi({confirm: [true, true]});
		await expect(runSync(command, ui, sandbox.options(project), ['local'])).rejects.toThrow(/Git metadata/u);
		expect(await readFile(path.join(project, 'local'), 'utf8')).toBe('unsaved');
		expect(await readFile(path.join(library, 'local'), 'utf8')).toBe('saved');
		expect(await readdir(library)).toEqual(['local']);
		expect((await readdir(project)).some(name => name.endsWith('.tmp'))).toBe(false);
	});

	it('stops a profile override if the library becomes a checkout during staging', async () => {
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		const options = sandbox.options(project);
		const ui = new FakeUi({confirm: [true, true]});
		await writeFile(path.join(project, 'local'), 'unsaved');
		await writeFile(path.join(library, 'local'), 'shared');
		await profileWorkflow(ui, {action: 'create', name: 'Private'}, options);
		const config = await loadConfig(options);
		const root = profileRoot(config, config.profiles![0]!);
		failures.afterCopy = async () => {
			await mkdir(path.join(sandbox.library, '.git'));
		};
		await expect(profileWorkflow(ui, {action: 'customize', target: 'local'}, options)).rejects.toThrow(/Git metadata/u);
		expect(await readdir(root)).toEqual([]);
		expect(await readFile(path.join(library, 'local'), 'utf8')).toBe('shared');
		expect(await readFile(path.join(project, 'local'), 'utf8')).toBe('unsaved');
	});

	it.each(['file', 'directory'].flatMap(kind => [false, true].map(existing => ({kind, existing}))))(
		'rejects a nested Git $kind boundary created while copying to staging (existing: $existing)',
		async ({kind, existing}) => {
			const source = path.join(sandbox.worktree, 'payload');
			const folder = path.join(sandbox.library, 'nested');
			await mkdir(folder);
			const destination = path.join(folder, 'payload');
			await writeFile(source, 'incoming');
			if (existing) await writeFile(destination, 'preserve');
			failures.afterCopy = async () => {
				if (kind === 'directory') await mkdir(path.join(folder, '.git'));
				else await writeFile(path.join(folder, '.git'), 'gitdir: elsewhere');
			};
			await expect(copyFileAtomic(source, destination, sandbox.library)).rejects.toThrow(/nested Git/u);
			if (existing) expect(await readFile(destination, 'utf8')).toBe('preserve');
			else await expect(readFile(destination)).rejects.toMatchObject({code: 'ENOENT'});
			expect((await readdir(folder)).sort()).toEqual(existing ? ['.git', 'payload'] : ['.git']);
		},
	);

	it.each(
		['source', 'destination'].flatMap(side =>
			['removed', 'replaced', 'same-size edit'].map(change => ({side, change})),
		),
	)('refuses a planned copy after its $side is $change', async ({side, change}) => {
		const source = path.join(sandbox.worktree, 'payload');
		const destination = path.join(sandbox.library, 'payload');
		await writeFile(source, 'source');
		await writeFile(destination, 'stored');
		const expected = await captureCopyState(source, destination);
		const changed = side === 'source' ? source : destination;
		if (change === 'removed') await rm(changed);
		else if (change === 'replaced') {
			const replacement = path.join(sandbox.root, 'replacement');
			await writeFile(replacement, 'edited');
			await rename(replacement, changed);
		} else {
			const before = await stat(changed);
			await writeFile(changed, 'edited');
			await utimes(changed, before.atime, before.mtime);
		}
		await expect(copyFileAtomic(source, destination, sandbox.library, expected)).rejects.toThrow(
			/changed|does not exist/u,
		);
		if (side === 'destination' && change === 'removed') {
			await expect(stat(destination)).rejects.toMatchObject({code: 'ENOENT'});
		} else {
			expect(await readFile(destination, 'utf8')).toBe(side === 'destination' ? 'edited' : 'stored');
		}
		expect((await readdir(sandbox.library)).some(name => name.endsWith('.tmp'))).toBe(false);
	});

	it('keeps the original when Windows refuses replacement and cleans staging', async () => {
		const source = path.join(sandbox.worktree, 'payload');
		const destination = path.join(sandbox.library, 'payload');
		await writeFile(source, 'new');
		await writeFile(destination, 'original');
		failures.rename = true;
		await expect(copyFileAtomic(source, destination, sandbox.library)).rejects.toThrow('replacement denied');
		expect(await readFile(destination, 'utf8')).toBe('original');
		expect(await readdir(sandbox.library)).toEqual(['payload']);
	});

	it('cleans an incomplete staging file without changing the original', async () => {
		const destination = path.join(sandbox.library, 'payload');
		await writeFile(destination, 'original');
		await expect(
			replaceFileAtomic(destination, async temporary => {
				await writeFile(temporary, 'partial');
				throw new Error('disk full');
			}),
		).rejects.toThrow('disk full');
		expect(await readFile(destination, 'utf8')).toBe('original');
		expect(await readdir(sandbox.library)).toEqual(['payload']);
	});
	it('copies a supported long filename without exceeding the temporary filename limit', async () => {
		const name = 'a'.repeat(240);
		const source = path.join(sandbox.worktree, name);
		const destination = path.join(sandbox.library, name);
		await writeFile(source, 'new');
		await writeFile(destination, 'original');
		await copyFileAtomic(source, destination, sandbox.library);
		expect(await readFile(destination, 'utf8')).toBe('new');
		expect(await readdir(sandbox.library)).toEqual([name]);
	});
	it('cleans unpublished staging when a new library initialization rename fails', async () => {
		await rmdir(sandbox.library);
		failures.initializationRename = true;
		const ui = new FakeUi({confirm: [true], select: ['empty'], text: [sandbox.library, sandbox.worktree]});
		await expect(initWorkflow(ui, sandbox.options(sandbox.root))).rejects.toThrow('replacement denied');
		await expect(stat(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(stat(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		expect((await readdir(sandbox.root)).some(name => name.startsWith('.repo-lib-init-'))).toBe(false);
	});

	it('initializes an existing empty directory without replacing it', async () => {
		const original = await stat(sandbox.library, {bigint: true});
		failures.initializationRename = true;
		const ui = new FakeUi({confirm: [true], select: ['empty'], text: [sandbox.library, sandbox.worktree]});
		await initWorkflow(ui, sandbox.options(sandbox.root));
		expect((await stat(sandbox.library, {bigint: true})).ino).toBe(original.ino);
		expect(await readdir(sandbox.library)).toEqual([]);
	});
});
