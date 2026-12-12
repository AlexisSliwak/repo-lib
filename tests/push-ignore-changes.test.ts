import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {addWorkflow, pushWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, readText} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it.each(['Add ', 'Overwrite '])('rechecks ignore rules changed at the %s prompt before any copy', async prompt => {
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
	ui.confirm = async message => {
		if (message.startsWith(prompt)) await writeFile(path.join(project, '.gitignore'), '*.env\n');
		return true;
	};
	const options = sandbox.options(project);
	await expect(pushWorkflow(ui, true, options)).rejects.toThrow(/private\.env.*ignored/u);
	expect(await readText(library, 'known')).toBe('preserve');
	for (const name of ['new.dat', 'private.env']) {
		await expect(readFile(path.join(library, name))).rejects.toMatchObject({code: 'ENOENT'});
	}
	expect(ui.messagesOf('success')).toEqual([]);
	expect((await pushWorkflow(new FakeUi({confirm: [true, true]}), true, options)).copied).toEqual(['known', 'new.dat']);
	expect((await addWorkflow(new FakeUi(), ['private.env'], options)).copied).toEqual(['private.env']);
	await writeFile(path.join(project, 'private.env'), 'explicitly stored update');
	expect((await pushWorkflow(new FakeUi({confirm: [true]}), true, options)).copied).toEqual(['private.env']);
});
