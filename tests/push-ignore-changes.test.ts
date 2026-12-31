import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {addWorkflow, discoverWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, readText} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it('rechecks ignore rules changed during discovery review before any copy', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
	await writeFile(path.join(project, '.gitignore'), '');
	await git(project, 'add', '.gitignore');
	await registerProjects(sandbox, ['project']);
	await writeFile(path.join(project, 'new.dat'), 'new payload');
	await writeFile(path.join(project, 'private.env'), 'private payload');
	await writeFile(path.join(project, 'known'), 'updated payload');
	await writeFile(path.join(library, 'known'), 'preserve');
	const ui = new FakeUi();
	ui.reviewSync = async plan => {
		expect(plan.create).toEqual(['new.dat', 'private.env']);
		await writeFile(path.join(project, '.gitignore'), '*.env\n');
		return true;
	};
	const options = sandbox.options(project);
	await expect(discoverWorkflow(ui, options)).rejects.toThrow(/private\.env.*ignored/u);
	expect(await readText(library, 'known')).toBe('preserve');
	for (const name of ['new.dat', 'private.env']) {
		await expect(readFile(path.join(library, name))).rejects.toMatchObject({code: 'ENOENT'});
	}
	expect(ui.messagesOf('success')).toEqual([]);
	expect((await discoverWorkflow(new FakeUi({confirm: [true, true]}), options)).copied).toEqual(['new.dat']);
	expect(await readText(library, 'known')).toBe('preserve');
	expect((await pushWorkflow(new FakeUi({confirm: [true]}), options)).copied).toEqual(['known']);
	expect((await addWorkflow(new FakeUi({confirm: [true]}), ['private.env'], options)).copied).toEqual(['private.env']);
	await writeFile(path.join(project, 'private.env'), 'explicitly stored update');
	expect((await pushWorkflow(new FakeUi({confirm: [true]}), options)).copied).toEqual(['private.env']);
});
