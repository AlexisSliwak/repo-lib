import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {createConfig, loadConfig} from '../src/core/config.js';
import {linkDirectory, createSandbox, type Sandbox} from './helpers.js';

let sandbox: Sandbox;
beforeEach(async () => {
	sandbox = await createSandbox();
	await mkdir(path.dirname(sandbox.configPath));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await sandbox.cleanup();
});

it('loads a large project registry without encoding and sorting discarded project keys', async () => {
	const projects = Array.from({length: 5000}, (_, index) => `project-${5000 - index}`);
	const config = {...(await createConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree})), projects};
	const original = JSON.stringify(config);
	await writeFile(sandbox.configPath, original);
	const encoded = vi.spyOn(Buffer, 'from');
	const loaded = await loadConfig(sandbox);
	const knownProjects = new Set(projects);
	const projectEncodings = encoded.mock.calls.filter(
		([value]) => typeof value === 'string' && knownProjects.has(value),
	);
	expect(projectEncodings).toHaveLength(0);
	expect(loaded).toEqual(config);
	expect(await readFile(sandbox.configPath, 'utf8')).toBe(original);
});

it.each([
	['duplicate', ['project', 'project']],
	['unnormalized', ['project/./child']],
	['reserved', ['project/.git']],
] as const)('retains %s project validation on read', async (_label, projects) => {
	const config = {...(await createConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree})), projects};
	await writeFile(sandbox.configPath, JSON.stringify(config));
	await expect(loadConfig(sandbox)).rejects.toMatchObject({code: 'CONFIG_INVALID'});
});

it.each([false, true])('retains canonical root and overlap validation (overlap: %s)', async overlap => {
	await mkdir(sandbox.library);
	const alias = path.join(sandbox.root, 'alias');
	await linkDirectory(overlap ? sandbox.worktree : sandbox.library, alias);
	const config = {
		...(await createConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree})),
		libraryRoot: alias,
	};
	await writeFile(sandbox.configPath, JSON.stringify(config));
	await expect(loadConfig(sandbox)).rejects.toMatchObject({code: overlap ? 'ROOTS_OVERLAP' : 'CONFIG_INVALID'});
});
