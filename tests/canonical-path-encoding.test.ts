import {registerProjects} from './workflow-fixture.js';
import {mkdir, readFile, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {canonicalizePath, createConfig, getConfigPath, saveConfig} from '../src/core/config.js';
import {findGitRoot} from '../src/core/git.js';
import {resolveCurrentProject} from '../src/core/projects.js';
import {listWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, initRepository} from './helpers.js';

it.runIf(process.platform !== 'win32')(
	'rejects a non-UTF-8 canonical ancestor before selecting a different native root',
	async () => {
		await using sandbox = await createSandbox();
		const raw = Buffer.concat([Buffer.from(sandbox.worktree + '/'), Buffer.from([0xff])]);
		const sibling = path.join(sandbox.worktree, '\uFFFD');
		const alias = path.join(sandbox.root, 'alias');
		await mkdir(raw);
		await symlink(raw, alias);
		await initRepository(sibling);
		const config = await createConfig({
			libraryRoot: sandbox.library,
			worktreeRoot: sandbox.worktree,
			projects: ['\uFFFD'],
		});

		for (const tail of ['', 'missing/leaf']) {
			await expect(canonicalizePath(path.join(alias, tail))).rejects.toMatchObject({code: 'CONFIG_PATH_INVALID'});
			expect(await canonicalizePath(path.join(sibling, tail))).toBe(path.join(sibling, tail));
		}
		await expect(
			saveConfig({libraryRoot: alias, worktreeRoot: sandbox.library}, {configPath: sandbox.configPath}),
		).rejects.toThrow(/UTF-8/u);
		await expect(readFile(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
		await expect(findGitRoot(alias)).rejects.toThrow(/UTF-8/u);
		await expect(resolveCurrentProject(config, alias, async () => alias)).rejects.toThrow(/UTF-8/u);
		expect(await findGitRoot(sibling)).toBe(sibling);
	},
);

it.runIf(process.platform !== 'win32')(
	'uses the native current directory before reading a project’s library',
	async () => {
		const sandbox = await createSandbox();
		const originalDirectory = process.cwd();
		try {
			const raw = Buffer.concat([Buffer.from(sandbox.worktree + '/'), Buffer.from([0xff])]);
			const sibling = path.join(sandbox.worktree, '\uFFFD');
			const alias = path.join(sandbox.root, 'alias');
			await mkdir(raw);
			await symlink(raw, alias);
			await initRepository(sibling);
			const library = path.join(sandbox.library, '\uFFFD');
			await mkdir(library, {recursive: true});
			await writeFile(path.join(library, 'private-file'), 'synthetic');
			await registerProjects(sandbox, ['\uFFFD']);

			process.chdir(alias);
			await expect(canonicalizePath('.')).rejects.toMatchObject({code: 'CONFIG_PATH_INVALID'});
			expect(() => getConfigPath({env: {REPO_LIB_CONFIG: 'config.json'}})).toThrow(/valid UTF-8/u);
			expect(getConfigPath(sandbox)).toBe(sandbox.configPath);
			const ui = new FakeUi();
			await expect(listWorkflow(ui, {configPath: sandbox.configPath})).rejects.toThrow(/UTF-8/u);
			expect(ui.messages).toEqual([]);

			process.chdir(sibling);
			expect(await canonicalizePath('.')).toBe(sibling);
			expect(getConfigPath({configPath: 'config.json'})).toBe(path.join(sibling, 'config.json'));
			expect(await listWorkflow(ui, {configPath: sandbox.configPath})).toEqual(['private-file']);
		} finally {
			process.chdir(originalDirectory);
			await sandbox.cleanup();
		}
	},
);
