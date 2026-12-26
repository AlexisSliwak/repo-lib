import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {
	assertCanonicalConfig,
	loadConfig,
	protectedWorkspaceRoots,
	saveConfig,
	withWorkspace,
} from '../src/core/config.js';
import {createSandbox} from './helpers.js';

const special = vi.hoisted(() => ({path: '', offline: '', reads: 0}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const value = await actual.lstat(...args);
			return String(args[0]) === special.path ? Object.assign(value, {isFile: () => false}) : value;
		},
		realpath: async (...args: Parameters<typeof actual.realpath>) => {
			if (String(args[0]) === special.offline)
				throw Object.assign(new Error('Disconnected test drive'), {code: 'ENODEV'});
			return actual.realpath(...args);
		},
		readFile: async (...args: Parameters<typeof actual.readFile>) => {
			if (String(args[0]) === special.path) special.reads++;
			return actual.readFile(...args);
		},
	};
});

afterEach(() => {
	special.path = '';
	special.offline = '';
	special.reads = 0;
});

it('reserves a disconnected drive without requiring it for other workspaces', async () => {
	await using box = await createSandbox();
	const home = await saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, box);
	const remote = {
		...home,
		libraryRoot: path.join(box.root, 'remote-library'),
		worktreeRoot: path.join(box.root, 'remote-worktree'),
	};
	const file = withWorkspace(remote, 'Home', home);
	file.workspaces[0]!.archived = true;
	await writeFile(box.configPath, JSON.stringify(file));
	special.offline = remote.libraryRoot;
	expect(await loadConfig(box)).toEqual(home);
	expect(await protectedWorkspaceRoots(file)).toContain(remote.libraryRoot);
	await expect(assertCanonicalConfig(remote)).rejects.toMatchObject({code: 'CONFIG_PATH_INVALID'});
});

it.each(['load', 'save'])('rejects a special configuration file before %s I/O', async operation => {
	await using sandbox = await createSandbox();
	await mkdir(path.dirname(sandbox.configPath));
	const config = {schemaVersion: 1, libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree, projects: []};
	const original = JSON.stringify(config);
	await writeFile(sandbox.configPath, original);
	// Model a FIFO/device without opening a real blocking stream on Windows.
	special.path = sandbox.configPath;
	await expect(
		operation === 'load' ? loadConfig(sandbox) : saveConfig(config, {configPath: sandbox.configPath}),
	).rejects.toThrow(/regular.*file/u);
	expect(special.reads).toBe(0);
	special.path = '';
	expect(await readFile(sandbox.configPath, 'utf8')).toBe(original);
	expect(await readdir(path.dirname(sandbox.configPath))).toEqual(['config.json']);
});
