import {readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {readText, createSandbox, FakeUi, git} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(syncCommands.flatMap(command => ['source', 'destination'].map(side => ({command, side}))))(
	'$command refuses to overwrite when its $side changes during confirmation',
	async ({command, side}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'project', {commit: false});
		if (command !== 'pull') await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await registerProjects(sandbox, ['project']);
		const source = path.join(command === 'pull' ? library : project, 'payload');
		const destination = path.join(command === 'pull' ? project : library, 'payload');
		await writeFile(source, 'original source');
		await writeFile(destination, 'original destination');
		const ui = new FakeUi();
		ui.reviewSync = async () => {
			await writeFile(side === 'source' ? source : destination, 'new data written while confirming');
			return true;
		};
		const options = sandbox.options(project);
		await expect(runSync(command, ui, options, ['payload'])).rejects.toThrow(/changed/u);
		expect(await readFile(destination, 'utf8')).toBe(
			side === 'destination' ? 'new data written while confirming' : 'original destination',
		);
		expect(await readFile(source, 'utf8')).toBe(
			side === 'source' ? 'new data written while confirming' : 'original source',
		);
		expect(ui.messagesOf('success')).toEqual([]);
	},
);

it.each(['add', 'discover', 'pull'] as const)(
	'%s preserves a newly appeared destination and copies nothing when approval becomes stale',
	async command => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox, 'project', {commit: false});
		if (command !== 'pull') await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await registerProjects(sandbox, ['project']);
		const source = command === 'pull' ? library : project;
		const destination = command === 'pull' ? project : library;
		for (const name of ['a-first', 'b-new', 'z-confirm']) await writeFile(path.join(source, name), 'incoming');
		await writeFile(path.join(destination, 'z-confirm'), 'preserve');
		const ui = new FakeUi();
		ui.reviewSync = async plan => {
			expect(plan.create).toEqual(['a-first', 'b-new']);
			expect(plan.replace).toEqual(command === 'discover' ? [] : ['z-confirm']);
			await writeFile(path.join(destination, 'b-new'), 'new local file');
			return true;
		};
		const options = sandbox.options(project);
		await expect(runSync(command, ui, options, ['a-first', 'b-new', 'z-confirm'])).rejects.toThrow(/changed/u);
		expect(await readText(destination, 'b-new')).toBe('new local file');
		expect(await readText(destination, 'z-confirm')).toBe('preserve');
		await expect(stat(path.join(destination, 'a-first'))).rejects.toMatchObject({code: 'ENOENT'});
	},
);
