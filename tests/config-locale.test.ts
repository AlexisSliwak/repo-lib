import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {createConfig, loadConfig, saveConfig, validateConfig} from '../src/core/config.js';
import {getRegisteredProject} from '../src/core/projects.js';
import {addWorkflow} from '../src/core/workflows.js';
import {readText, createSandbox, FakeUi, initRepository} from './helpers.js';

it.each(['en', 'sv'])('loads schema-v1 project ordering written in locale %s', async locale => {
	await using sandbox = await createSandbox();
	const projects = ['ä', 'z'].sort(new Intl.Collator(locale).compare);
	const config = {...(await createConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree})), projects};
	await mkdir(path.dirname(sandbox.configPath));
	const original = JSON.stringify(config);
	await writeFile(sandbox.configPath, original);
	const loaded = await loadConfig(sandbox);
	expect(loaded).toEqual(config);
	expect(getRegisteredProject(loaded, 'ä').libraryPath).toBe(path.join(sandbox.library, 'ä'));
	expect(await readFile(sandbox.configPath, 'utf8')).toBe(original);
	// Registration must still compare against the original loaded order.
	const saved = await saveConfig(
		{...loaded, projects: [...loaded.projects, 'new']},
		{configPath: sandbox.configPath},
		loaded,
	);
	expect(saved.projects).toEqual(['new', 'z', 'ä']);
	expect(await loadConfig(sandbox)).toEqual(saved);
});

it('registers and copies a new project using a legacy locale-ordered configuration', async () => {
	await using sandbox = await createSandbox();
	const project = path.join(sandbox.worktree, 'new');
	await initRepository(project, {commit: false});
	await mkdir(sandbox.library);
	await mkdir(path.dirname(sandbox.configPath));
	const config = await createConfig({libraryRoot: sandbox.library, worktreeRoot: sandbox.worktree});
	await writeFile(sandbox.configPath, JSON.stringify({...config, projects: ['z', 'ä']}));
	await writeFile(path.join(project, 'private.env'), 'synthetic-private-data');
	await addWorkflow(new FakeUi({confirm: [true]}), ['private.env'], sandbox.options(project));
	expect((await loadConfig(sandbox)).projects).toEqual(['new', 'z', 'ä']);
	expect(await readText(sandbox.library, 'new', 'private.env')).toBe('synthetic-private-data');
});

it('writes deterministic UTF-8 ordering while preserving validation of project identity', async () => {
	await using sandbox = await createSandbox();
	const config = await createConfig({
		libraryRoot: sandbox.library,
		worktreeRoot: sandbox.worktree,
		projects: ['ä', 'z', '\u{10000}', '\uE000', 'z'],
	});
	expect(config.projects).toEqual(['z', 'ä', '\uE000', '\u{10000}']);
	for (const projects of [
		['z', 'z'],
		['ä', '../outside'],
		['z', '.git'],
		['z', 'a/./b'],
	]) {
		expect(() => validateConfig({...config, projects})).toThrow();
	}
});
