import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {readText, createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects, runSync, syncCommands} from './workflow-fixture.js';

it.each(syncCommands.flatMap(command => ['valid', 'unfinished'].map(change => ({command, change}))))(
	'$command preserves a $change remote marker created during remote selection',
	async ({command, change}) => {
		await using sandbox = await createSandbox();
		const project = path.join(sandbox.worktree, 'project');
		const library = path.join(sandbox.library, 'project');
		// The staged tracked file also ensures baseline pull cannot contact a remote.
		await initRepository(project, {commit: false});
		await mkdir(library, {recursive: true});
		await git(project, 'remote', 'add', 'first', 'https://example.invalid/first');
		await git(project, 'remote', 'add', 'second', 'https://example.invalid/second');
		await registerProjects(sandbox, []);
		const configBefore = await readFile(sandbox.configPath);
		await writeFile(path.join(project, 'payload'), 'worktree');
		await writeFile(path.join(library, 'payload'), 'library');
		const marker = path.join(library, 'remote-repo.txt');
		const newer = change === 'valid' ? 'https://example.invalid/second\n' : 'unfinished\nmanual edit\n';
		const ui = new FakeUi({confirm: [true]});
		ui.select = async () => {
			await writeFile(marker, newer, {flag: 'wx'});
			return '0';
		};
		const options = sandbox.options(project);
		const operation = runSync(command, ui, options, ['payload']);
		const failure: unknown = await operation.catch(error => error);
		expect(await readFile(marker, 'utf8')).toBe(newer);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toMatch(/Remote association changed.*preserved/u);
		expect(await readFile(sandbox.configPath)).toEqual(configBefore);
		expect(await readText(project, 'payload')).toBe('worktree');
		expect(await readText(library, 'payload')).toBe('library');
		expect(ui.messages.some(item => item.kind === 'success' || item.message.startsWith('Associated '))).toBe(false);
		expect((await readdir(library)).filter(name => name.endsWith('.tmp'))).toEqual([]);
	},
);
