import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {loadConfig, saveConfig} from '../src/core/config.js';
import {createSandbox} from './helpers.js';

const special = vi.hoisted(() => ({path: '', reads: 0}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		stat: async (...args: Parameters<typeof actual.stat>) => {
			const value = await actual.stat(...args);
			return String(args[0]) === special.path ? {...value, isFile: () => false} : value;
		},
		readFile: async (...args: Parameters<typeof actual.readFile>) => {
			if (String(args[0]) === special.path) special.reads++;
			return actual.readFile(...args);
		},
	};
});

afterEach(() => {
	special.path = '';
	special.reads = 0;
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
