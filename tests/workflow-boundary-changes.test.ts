import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {readText, createSandbox, FakeUi, git} from './helpers.js';
import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(
	syncCommands.flatMap(command =>
		['worktree', 'library'].flatMap(side => ['directory', 'file'].map(marker => ({command, side, marker}))),
	),
)(
	'$command preserves its entire plan when a nested Git $marker appears in the $side during approval',
	async ({command, side, marker}) => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		if (command !== 'pull') await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo');
		await registerProjects(sandbox, ['project']);
		for (const name of ['a-first', 'nested/deeper/payload']) {
			for (const root of [project, library]) await mkdir(path.dirname(path.join(root, name)), {recursive: true});
			await writeFile(path.join(project, name), 'worktree');
			await writeFile(path.join(library, name), 'library');
		}
		const ui = new FakeUi();
		ui.reviewSync = async () => {
			const nested = path.join(side === 'worktree' ? project : library, 'nested');
			if (marker === 'directory') await git(nested, 'init', '-b', 'main');
			else {
				await git(nested, 'init', '-b', 'main', '--separate-git-dir', path.join(sandbox.root, 'nested-git'));
			}
			return true;
		};
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['a-first', 'nested/deeper/payload']);
		await expect(operation).rejects.toThrow(/nested Git/u);
		for (const name of ['a-first', 'nested/deeper/payload']) {
			expect(await readText(project, name)).toBe('worktree');
			expect(await readText(library, name)).toBe('library');
		}
		expect(ui.messagesOf('success')).toEqual([]);
	},
);
