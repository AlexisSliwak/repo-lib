import {createProjectPair, registerProjects, runSync, syncCommands} from './workflow-fixture.js';
import {mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {loadConfig, saveConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {writeRemoteMarker} from '../src/core/markers.js';
import {
	addWorkflow,
	formatBytes,
	initWorkflow,
	listWorkflow,
	pullWorkflow,
	pushWorkflow,
} from '../src/core/workflows.js';
import {
	readText,
	publishToBareRemote,
	linkDirectory,
	FakeUi,
	createBareRemote,
	createSandbox,
	git,
	initRepository,
	shortFilename,
	type Sandbox,
} from './helpers.js';

describe('command workflows', () => {
	let sandbox: Sandbox;
	let libraryProject: string;

	beforeEach(async () => {
		sandbox = await createSandbox();
		libraryProject = path.join(sandbox.library, 'project');
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await sandbox.cleanup();
	});

	async function configuredProject(): Promise<string> {
		const {project} = await createProjectPair(sandbox, 'project', {commit: false});
		await registerProjects(sandbox, ['project']);
		return project;
	}

	it.each(['init', 'push'] as const)(
		'keeps credentials out of new plaintext remote markers during CLI %s',
		async command => {
			const project = path.join(sandbox.worktree, 'project');
			await initRepository(project);
			const sensitive = 'https://user:fixture-credential@example.invalid/repo?ticket=private';
			await git(project, 'remote', 'add', 'origin', sensitive);
			if (command === 'push') {
				await mkdir(libraryProject, {recursive: true});
				await registerProjects(sandbox, ['project']);
				await expect(listWorkflow(new FakeUi(), sandbox.options(project))).resolves.toEqual([]);
				await expect(stat(path.join(libraryProject, 'remote-repo.txt'))).rejects.toMatchObject({code: 'ENOENT'});
			}
			const ui = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]});
			const run = () =>
				command === 'init'
					? initWorkflow(ui, sandbox.options(project))
					: pushWorkflow(ui, false, sandbox.options(project));
			await expect(run()).rejects.toThrow(/credentials/);
			expect(JSON.stringify(ui.messages)).not.toMatch(/fixture-credential|ticket=/);
			await expect(stat(path.join(libraryProject, 'remote-repo.txt'))).rejects.toMatchObject({code: 'ENOENT'});
			const clean = 'https://example.invalid/repo';
			await git(project, 'remote', 'set-url', 'origin', clean);
			const retry = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]});
			if (command === 'init') await initWorkflow(retry, sandbox.options(project));
			else await pushWorkflow(retry, false, sandbox.options(project));
			expect((await readFile(path.join(libraryProject, 'remote-repo.txt'), 'utf8')).trim()).toBe(clean);
		},
	);

	it.each(['library', 'worktree'])(
		'rejects initialization config collisions in the %s before creating roots',
		async space => {
			const worktree = path.join(sandbox.root, 'new-worktree');
			const configPath = path.join(space === 'library' ? sandbox.library : worktree, 'config.json');
			const ui = new FakeUi({select: ['empty'], text: [sandbox.library, worktree]});
			await expect(initWorkflow(ui, {configPath})).rejects.toThrow('outside the library and worktree');
			await expect(stat(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
			await expect(stat(worktree)).rejects.toMatchObject({code: 'ENOENT'});
		},
	);

	it.each(['add', 'push', 'pull', 'list'])(
		'%s rejects an unsafe config override before registration or pruning',
		async command => {
			const project = await configuredProject();
			const config = await loadConfig(sandbox);
			const unsafeConfig = path.join(project, 'active.json');
			const original = JSON.stringify({...config, projects: []});
			await writeFile(unsafeConfig, original);
			const stored = path.join(libraryProject, 'tracked.txt');
			await writeFile(stored, 'preserve until configuration is safe');
			const ui = new FakeUi({confirm: [true]});
			const options = {cwd: project, env: {REPO_LIB_CONFIG: unsafeConfig}};
			await expect(
				command === 'add'
					? addWorkflow(ui, ['active.json'], options)
					: command === 'push'
						? pushWorkflow(ui, false, options)
						: command === 'pull'
							? pullWorkflow(ui, options)
							: listWorkflow(ui, options),
			).rejects.toThrow('outside the library and worktree');
			expect(await readFile(unsafeConfig, 'utf8')).toBe(original);
			expect(await readFile(stored, 'utf8')).toBe('preserve until configuration is safe');
			expect(await readdir(path.dirname(stored))).toEqual(['tracked.txt']);
		},
	);

	it.runIf(process.platform !== 'win32').each(['push', 'pull'])(
		'%s refuses non-UTF-8 index paths before pruning a different Unicode payload',
		async command => {
			const project = await configuredProject();
			const rawPath = Buffer.concat([Buffer.from(`${project}/`), Buffer.from([0xff])]);
			await writeFile(rawPath, 'indexed raw filename');
			await git(project, 'add', '--all');
			const stored = path.join(libraryProject, '\uFFFD');
			await writeFile(stored, 'untracked Unicode payload');
			const options = sandbox.options(project);
			const ui = new FakeUi({confirm: [true]});
			await expect(command === 'push' ? pushWorkflow(ui, false, options) : pullWorkflow(ui, options)).rejects.toThrow(
				/UTF-8/u,
			);
			expect(await readFile(stored, 'utf8')).toBe('untracked Unicode payload');
		},
	);

	it.runIf(process.platform === 'win32').each(['tracked.txt::$DATA', 'tracked.txt:private'])(
		'rejects alternate data streams (%s) before copying any selected payload',
		async stream => {
			const project = await configuredProject();
			await writeFile(path.join(project, 'a-safe'), 'ordinary payload');
			if (stream.endsWith(':private')) await writeFile(path.join(project, stream), 'stream payload');
			const ui = new FakeUi();
			await expect(addWorkflow(ui, ['a-safe', stream], sandbox.options(project))).rejects.toThrow(
				/alternate data streams/u,
			);
			await expect(stat(path.join(libraryProject, 'a-safe'))).rejects.toMatchObject({code: 'ENOENT'});
			expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
		},
	);

	it.runIf(process.platform === 'win32')('initializes projects with uppercase Git metadata', async () => {
		const project = path.join(sandbox.worktree, 'ordinary');
		await initRepository(project);
		await rename(path.join(project, '.git'), path.join(project, '.GIT'));
		const ui = new FakeUi({
			select: ['existing'],
			text: [sandbox.library, sandbox.worktree],
			confirm: [true],
		});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.projects).toEqual(['ordinary']);
		expect(await readdir(sandbox.library)).toEqual(['ordinary']);
		expect(await readdir(path.join(sandbox.library, 'ordinary'))).toEqual([]);
	});

	it('initializes an empty library and stores canonical roots', async () => {
		const ui = new FakeUi({
			select: ['empty'],
			text: [sandbox.library, sandbox.worktree],
		});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.projects).toEqual([]);
		expect(await readdir(sandbox.library)).toEqual([]);
		expect(ui.messages.some(message => message.kind === 'warning')).toBe(true);
	});

	it('preserves leading spaces in relative initialization directory names', async () => {
		const ui = new FakeUi({select: ['empty'], text: [' library', ' worktree']});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.libraryRoot).toBe(path.join(sandbox.root, ' library'));
		expect(config.worktreeRoot).toBe(path.join(sandbox.root, ' worktree'));
		await expect(stat(path.join(sandbox.root, 'library'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it.runIf(process.platform !== 'win32')('preserves trailing spaces in initialization roots', async () => {
		const library = `${sandbox.library} `;
		const worktree = `${sandbox.worktree} `;
		const ui = new FakeUi({select: ['empty'], text: [library, worktree]});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.libraryRoot).toBe(library);
		expect(config.worktreeRoot).toBe(worktree);
		await expect(stat(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
	});

	it.runIf(process.platform !== 'win32').each(['add', 'push', 'pull', 'list'])(
		'%s rejects an unrepresentable gitlink before pruning its uninitialized payload',
		async command => {
			const project = await configuredProject();
			const childName = 'group\\child';
			const child = path.join(project, childName);
			await initRepository(child);
			await git(project, 'add', '--', childName);
			await rm(path.join(child, '.git'), {recursive: true});
			const stored = path.join(libraryProject, childName);
			await mkdir(stored);
			await writeFile(path.join(stored, 'private'), 'child payload');
			const ui = new FakeUi({confirm: [true]});
			const options = sandbox.options(project);
			await expect(
				command === 'add'
					? addWorkflow(ui, ['tracked.txt'], options)
					: command === 'push'
						? pushWorkflow(ui, false, options)
						: command === 'pull'
							? pullWorkflow(ui, options)
							: listWorkflow(ui, options),
			).rejects.toThrow(/cannot be represented/u);
			expect(await readText(stored, 'private')).toBe('child payload');
		},
	);

	it.runIf(process.platform === 'win32').for(['long-tracked-filename.txt', 'remote-repo.txt'])(
		'never stores a Windows short-name alias of %s',
		async (name, testContext) => {
			const project = await configuredProject();
			await writeFile(path.join(project, name), 'protected content');
			if (name !== 'remote-repo.txt') await git(project, 'add', '--', name);
			const alias = await shortFilename(project, name);
			if (alias.toLowerCase() === name.toLowerCase()) testContext.skip(); // Volume has 8.3 names disabled.
			await writeFile(path.join(project, 'a-safe'), 'ordinary payload');
			await expect(addWorkflow(new FakeUi(), ['a-safe', alias], sandbox.options(project))).rejects.toThrow(
				/path alias/iu,
			);
			expect(await readdir(libraryProject)).toEqual([]);
			expect(await readText(project, name)).toBe('protected content');
		},
	);

	it.each(['empty', 'existing'])('creates a missing worktree directory in %s mode', async mode => {
		const missingWorktree = path.join(sandbox.root, 'new', 'worktree');
		const ui = new FakeUi({
			select: [mode],
			text: [sandbox.library, missingWorktree],
		});

		const config = await initWorkflow(ui, sandbox.options(sandbox.root));

		expect((await stat(missingWorktree)).isDirectory()).toBe(true);
		expect(config.worktreeRoot).toBe(missingWorktree);
		expect(config.projects).toEqual([]);
	});

	it('rejects a worktree path occupied by a file', async () => {
		const worktreeFile = path.join(sandbox.root, 'worktree-file');
		await writeFile(worktreeFile, 'not a directory');
		const ui = new FakeUi({
			select: ['empty'],
			text: [sandbox.library, worktreeFile],
		});

		await expect(initWorkflow(ui, sandbox.options(sandbox.root))).rejects.toThrow('must be a real directory');
		expect(await readFile(worktreeFile, 'utf8')).toBe('not a directory');
	});

	it('replaces an existing empty library and registers a confirmed local-only repository', async () => {
		const project = path.join(sandbox.worktree, 'local');
		await initRepository(project);
		await mkdir(sandbox.library);
		const ui = new FakeUi({
			select: ['existing'],
			text: [sandbox.library, sandbox.worktree],
			confirm: [true],
		});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.projects).toEqual(['local']);
		expect(await readdir(path.join(sandbox.library, 'local'))).toEqual([]);
	});

	it('rejects a non-empty library destination without changing it', async () => {
		await mkdir(sandbox.library);
		await writeFile(path.join(sandbox.library, 'sentinel'), 'keep');
		const ui = new FakeUi({
			select: ['empty'],
			text: [sandbox.library, sandbox.worktree],
		});
		await expect(initWorkflow(ui, sandbox.options(sandbox.root))).rejects.toThrow('must be empty');
		expect(await readText(sandbox.library, 'sentinel')).toBe('keep');
	});

	it('builds only remote markers from an existing worktree', async () => {
		const project = path.join(sandbox.worktree, 'clients', 'acme');
		await initRepository(project);
		const remote = await createBareRemote(path.join(sandbox.root, 'remote-owner'));
		await git(project, 'remote', 'add', 'origin', remote);
		await git(project, 'push', '-u', 'origin', 'main');
		await writeFile(path.join(project, '.env'), 'SECRET=not-imported');

		const ui = new FakeUi({
			select: ['existing'],
			text: [sandbox.library, sandbox.worktree],
		});
		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.projects).toEqual(['clients/acme']);
		const libraryProject = path.join(sandbox.library, 'clients', 'acme');
		expect(await readdir(libraryProject)).toEqual(['remote-repo.txt']);
		expect(await readText(libraryProject, 'remote-repo.txt')).toBe(`${remote}\n`);
	});

	it('selects among multiple remotes and can skip a local-only repository', async () => {
		const remoteProject = path.join(sandbox.worktree, 'a-remote');
		const localProject = path.join(sandbox.worktree, 'z-local');
		await initRepository(remoteProject);
		await initRepository(localProject);
		const first = await createBareRemote(path.join(sandbox.root, 'first-owner'));
		const second = await createBareRemote(path.join(sandbox.root, 'second-owner'));
		await git(remoteProject, 'remote', 'add', 'alpha', first);
		await git(remoteProject, 'remote', 'add', 'beta', second);
		const ui = new FakeUi({
			select: ['existing', '1'],
			text: [sandbox.library, sandbox.worktree],
			confirm: [false],
		});

		const config = await initWorkflow(ui, sandbox.options(sandbox.root));
		expect(config.projects).toEqual(['a-remote']);
		expect(await readFile(path.join(sandbox.library, 'a-remote', 'remote-repo.txt'), 'utf8')).toBe(`${second}\n`);
		await expect(stat(path.join(sandbox.library, 'z-local'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
	});

	it('adds explicitly selected ignored and untracked files but never tracked files', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.gitignore'), '.env\n');
		await mkdir(path.join(project, 'config'), {recursive: true});
		await writeFile(path.join(project, '.env'), 'TOKEN=secret');
		await writeFile(path.join(project, 'config', 'local.json'), '{"local":true}');
		await git(project, 'add', '.gitignore');
		await git(project, 'commit', '-m', 'ignore environment');

		const summary = await addWorkflow(new FakeUi(), ['.'], sandbox.options(project));
		expect(summary.copied).toEqual(['.env', 'config/local.json']);
		expect(await readText(libraryProject, '.env')).toBe('TOKEN=secret');
		expect(summary.skipped.some(value => value.includes('tracked.txt (tracked)'))).toBe(true);
		await expect(
			addWorkflow(new FakeUi(), [path.join(project, '..', 'outside')], sandbox.options(project)),
		).rejects.toThrow('escapes');
	});

	it('resolves relative add paths from a directory alias', async () => {
		const project = await configuredProject();
		const alias = path.join(sandbox.root, 'project-alias');
		await writeFile(path.join(project, '.env'), 'TOKEN=secret');
		await linkDirectory(project, alias);

		const summary = await addWorkflow(new FakeUi(), ['.env'], sandbox.options(alias));

		expect(summary.copied).toEqual(['.env']);
		expect(await readText(libraryProject, '.env')).toBe('TOKEN=secret');
	});

	it('returns a clear no-op for tracked-only add and rejects an empty path list', async () => {
		const project = await configuredProject();
		const ui = new FakeUi();
		const result = await addWorkflow(ui, ['tracked.txt'], sandbox.options(project));
		expect(result.copied).toEqual([]);
		expect(ui.messages.some(message => message.message.includes('No eligible'))).toBe(true);
		await expect(addWorkflow(ui, [], sandbox.options(project))).rejects.toMatchObject({exitCode: 2});
	});

	it('does not cross an unregistered nested Git repository during add', async () => {
		const project = await configuredProject();
		const nested = path.join(project, 'nested');
		await initRepository(nested);
		await writeFile(path.join(nested, '.env'), 'nested secret');
		const result = await addWorkflow(new FakeUi(), ['nested'], sandbox.options(project));
		expect(result.copied).toEqual([]);
		expect(result.skipped).toContain('nested (nested-project)');
		await expect(stat(path.join(libraryProject, 'nested', '.env'))).rejects.toMatchObject({code: 'ENOENT'});
		const direct = await addWorkflow(new FakeUi(), ['nested/.env'], sandbox.options(project));
		expect(direct.copied).toEqual([]);
	});

	it('lazily registers a new remote-backed project and writes its marker', async () => {
		const project = path.join(sandbox.worktree, 'project');
		await initRepository(project);
		const remote = await createBareRemote(path.join(sandbox.root, 'lazy-remote'));
		await git(project, 'remote', 'add', 'origin', remote);
		await writeFile(path.join(project, '.env'), 'secret');
		await mkdir(sandbox.library);
		await registerProjects(sandbox, []);
		const ui = new FakeUi();
		await addWorkflow(ui, ['.env'], sandbox.options(project));
		expect((await loadConfig(sandbox)).projects).toEqual(['project']);
		expect(await readText(libraryProject, 'remote-repo.txt')).toBe(`${remote}\n`);
		expect(ui.messages.some(message => message.message.includes('Associated'))).toBe(true);
	});

	it('rejects an existing marker that no longer matches a configured remote', async () => {
		const project = await configuredProject();
		await writeRemoteMarker(libraryProject, 'https://wrong.example/repo.git');
		await expect(addWorkflow(new FakeUi(), ['tracked.txt'], sandbox.options(project))).rejects.toThrow(
			'does not match any configured Git remote',
		);
	});

	it.each(syncCommands)('%s rejects multiline remote configuration before marker or payload writes', async command => {
		const project = await configuredProject();
		const library = libraryProject;
		await git(project, 'config', 'remote.origin.url', 'https://example.test/one\nhttps://example.test/two');
		await writeFile(path.join(project, 'payload'), 'local');
		await writeFile(path.join(library, 'payload'), 'stored');
		const before = await readFile(sandbox.configPath, 'utf8');
		const ui = new FakeUi({confirm: [true, true]});
		const options = sandbox.options(project);
		await expect(runSync(command, ui, options, ['payload'], true)).rejects.toThrow(/one non-empty.*line/u);
		expect(await readFile(sandbox.configPath, 'utf8')).toBe(before);
		expect(await readdir(library)).toEqual(['payload']);
		expect(await readText(project, 'payload')).toBe('local');
		expect(await readText(library, 'payload')).toBe('stored');
		expect(ui.messages.some(item => item.kind.startsWith('prompt:'))).toBe(false);
	});

	it.each(['push', 'pull'])('%s preserves indexed library links and synchronizes unrelated payload', async command => {
		const project = await configuredProject();
		const library = libraryProject;
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await writeFile(path.join(outside, 'sentinel'), 'preserve');
		await linkDirectory(outside, path.join(library, 'tracked.txt'));
		await writeFile(path.join(library, 'payload'), 'stored');
		await writeFile(path.join(project, 'payload'), 'local');
		const ui = new FakeUi({confirm: [true, true]});
		const options = sandbox.options(project);
		const result = command === 'push' ? await pushWorkflow(ui, false, options) : await pullWorkflow(ui, options);
		expect(result.copied).toEqual(['payload']);
		expect(result.removed).toEqual([]);
		expect(result.skipped).toContain('tracked.txt (link)');
		expect(ui.messages.some(item => item.message.includes('tracked.txt (link)'))).toBe(true);
		expect(await readText(outside, 'sentinel')).toBe('preserve');
		expect(await readText(command === 'push' ? library : project, 'payload')).toBe(
			command === 'push' ? 'local' : 'stored',
		);
	});

	it.each(['push', 'pull'] as const)(
		'%s asks before deleting the only library copy of a staged file missing on disk',
		async command => {
			const project = await configuredProject();
			await writeFile(path.join(project, 'staged.env'), 'Git version');
			await git(project, 'add', 'staged.env');
			await rm(path.join(project, 'staged.env'));
			await writeFile(path.join(libraryProject, 'staged.env'), 'only private copy');
			const run = (ui: FakeUi) => runSync(command, ui, sandbox.options(project), []);
			const initial = command === 'push' ? [true] : [];

			const decline = new FakeUi({confirm: [...initial, false]});
			await expect(run(decline)).rejects.toBeInstanceOf(CancelledError);
			expect(decline.messagesOf('warning').join('\n')).toContain('"staged.env"');
			expect(decline.messagesOf('prompt:confirm').at(-1)).toMatch(/permanently remove 1 library copy/i);
			expect(JSON.stringify(decline.messages)).not.toContain('only private copy');
			expect(await readText(libraryProject, 'staged.env')).toBe('only private copy');

			const approve = new FakeUi({confirm: [...initial, true]});
			expect(await run(approve)).toMatchObject({copied: [], removed: ['staged.env']});
			await expect(readText(libraryProject, 'staged.env')).rejects.toMatchObject({code: 'ENOENT'});
			await expect(readText(project, 'staged.env')).rejects.toMatchObject({code: 'ENOENT'});
			expect(await git(project, 'show', ':staged.env')).toBe('Git version');

			const again = new FakeUi({confirm: initial});
			expect(await run(again)).toMatchObject({copied: [], removed: []});
			expect(again.messagesOf('prompt:confirm')).toHaveLength(initial.length);
		},
	);

	it.each(['file', 'index', 'newly tracked copy', 'child registration'])(
		'preserves the entire cleanup and overlay if the %s changes during CLI approval',
		async change => {
			const project = await configuredProject();
			await mkdir(path.join(project, 'sub'));
			await mkdir(path.join(libraryProject, 'sub'));
			await writeFile(path.join(project, 'sub/file'), 'in Git');
			await git(project, 'add', 'sub/file');
			await writeFile(path.join(libraryProject, 'sub/file'), 'keep');
			await writeFile(path.join(libraryProject, 'tracked.txt'), 'also keep');
			await writeFile(path.join(libraryProject, 'private'), 'do not restore yet');
			const ui = new FakeUi();
			ui.confirm = async () => {
				if (change === 'file') await writeFile(path.join(libraryProject, 'sub/file'), 'external edit');
				if (change === 'index') await git(project, 'rm', '--cached', 'sub/file');
				if (change === 'newly tracked copy') {
					await writeFile(path.join(project, 'other'), 'new index entry');
					await git(project, 'add', 'other');
					await writeFile(path.join(libraryProject, 'other'), 'new copy');
				}
				if (change === 'child registration') await registerProjects(sandbox, ['project', 'project/sub']);
				return true;
			};
			await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow(/changed|nested project/i);
			expect(await readText(libraryProject, 'sub/file')).toBe(change === 'file' ? 'external edit' : 'keep');
			expect(await readText(libraryProject, 'tracked.txt')).toBe('also keep');
			if (change === 'newly tracked copy') expect(await readText(libraryProject, 'other')).toBe('new copy');
			await expect(readText(project, 'private')).rejects.toMatchObject({code: 'ENOENT'});
		},
	);

	it('push updates known payload, retains missing payload, prunes tracked data, and --all adds only non-ignored files', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.gitignore'), 'ignored.log\n');
		await git(project, 'add', '.gitignore');
		await git(project, 'commit', '-m', 'ignore logs');
		await writeFile(path.join(project, '.env'), 'new value');
		await writeFile(path.join(project, 'new.txt'), 'new file');
		await writeFile(path.join(project, 'ignored.log'), 'bulk');
		await writeFile(path.join(libraryProject, '.env'), 'old value');
		await writeFile(path.join(libraryProject, 'missing.env'), 'preserve');
		await writeFile(path.join(libraryProject, 'tracked.txt'), 'must delete');

		const first = await pushWorkflow(new FakeUi({confirm: [true, true]}), false, sandbox.options(project));
		expect(first.copied).toEqual(['.env']);
		expect(first.removed).toEqual(['tracked.txt']);
		expect(await readText(libraryProject, 'missing.env')).toBe('preserve');
		await expect(stat(path.join(libraryProject, 'new.txt'))).rejects.toMatchObject({
			code: 'ENOENT',
		});

		const second = await pushWorkflow(new FakeUi({confirm: [true, true]}), true, sandbox.options(project));
		expect(second.copied).toContain('new.txt');
		expect(await readText(libraryProject, 'new.txt')).toBe('new file');
		await expect(stat(path.join(libraryProject, 'ignored.log'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
	});

	it('cancels local-only push before copying payload', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.env'), 'new');
		await writeFile(path.join(libraryProject, '.env'), 'old');
		await expect(pushWorkflow(new FakeUi({confirm: [false]}), false, sandbox.options(project))).rejects.toBeInstanceOf(
			CancelledError,
		);
		expect(await readText(libraryProject, '.env')).toBe('old');
	});

	it('cancels --all when new files are declined', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, 'new.txt'), 'new');
		await expect(
			pushWorkflow(new FakeUi({confirm: [true, false]}), true, sandbox.options(project)),
		).rejects.toBeInstanceOf(CancelledError);
		await expect(stat(path.join(libraryProject, 'new.txt'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it.each(['replacement', 'removed', 'resized'])(
		'rejects a bulk addition changed during approval (%s) before any cleanup',
		async change => {
			const project = await configuredProject();
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
			const file = path.join(project, 'new.txt');
			await writeFile(file, 'one');
			await writeFile(path.join(libraryProject, 'tracked.txt'), 'preserve');
			const ui = new FakeUi();
			let changed = false;
			ui.confirm = async prompt => {
				if (prompt.includes('Add 1 new file')) {
					expect(prompt).toContain('3 B');
					if (change === 'replacement') {
						await rename(file, path.join(sandbox.root, 'old'));
						await writeFile(file, 'two');
					} else if (change === 'removed') await rm(file);
					else await writeFile(file, 'longer');
					changed = true;
				}
				return true;
			};
			await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toThrow(/changed.*review/iu);
			expect(changed).toBe(true);
			expect(await readText(libraryProject, 'tracked.txt')).toBe('preserve');
			await expect(stat(path.join(libraryProject, 'new.txt'))).rejects.toMatchObject({code: 'ENOENT'});
		},
	);

	it.runIf(process.platform !== 'win32')(
		'shows each bulk addition on one line even when a name contains a newline',
		async () => {
			const project = await configuredProject();
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
			await writeFile(path.join(project, 'one\ntwo'), 'sample');
			const ui = new FakeUi({confirm: [false]});
			await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toBeInstanceOf(CancelledError);
			const preview = ui.messagesOf('info').find(line => line.includes('New untracked files'));
			expect(preview?.split('\n')).toHaveLength(2);
			expect(preview).toContain('one\\ntwo');
		},
	);

	it('previews the names of bulk additions before approval', async () => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		await writeFile(path.join(project, 'first.env'), 'one');
		await writeFile(path.join(project, 'second.env'), 'two');
		const ui = new FakeUi({confirm: [false]});
		await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toBeInstanceOf(CancelledError);
		const promptIndex = ui.messages.findIndex(item => item.kind === 'prompt:confirm');
		expect(ui.messages.slice(0, promptIndex).some(item => item.message.includes('first.env\nsecond.env'))).toBe(true);
		expect(ui.messages[promptIndex]?.message).toContain('2 new files (6 B)');
		await expect(stat(path.join(libraryProject, 'first.env'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it.runIf(process.platform !== 'win32')('excludes links from bulk-add counts and reports their omission', async () => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		await symlink('tracked.txt', path.join(project, 'alias'));
		const ui = new FakeUi();
		const result = await pushWorkflow(ui, true, sandbox.options(project));
		expect(result.copied).toEqual([]);
		expect(result.skipped).toContain('alias (link)');
		expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	});

	it.runIf(process.platform !== 'win32').each(['add', 'push', 'pull', 'list'])(
		'%s refuses a project identity that aliases another project',
		async command => {
			const project = await configuredProject();
			const ambiguous = path.join(sandbox.worktree, 'group\\project');
			const other = path.join(sandbox.worktree, 'group', 'project');
			await initRepository(ambiguous, {commit: false});
			await initRepository(other, {commit: false});
			await git(other, 'rm', '--cached', '--', 'tracked.txt');
			await writeFile(path.join(other, 'tracked.txt'), 'other untracked source');
			const stored = path.join(sandbox.library, 'group', 'project');
			await mkdir(stored, {recursive: true});
			await writeFile(path.join(stored, 'tracked.txt'), 'keep stored bytes');
			const options = sandbox.options(ambiguous);
			const ui = new FakeUi({confirm: [true]});
			await expect(
				command === 'add'
					? addWorkflow(ui, ['tracked.txt'], options)
					: command === 'push'
						? pushWorkflow(ui, false, options)
						: command === 'pull'
							? pullWorkflow(ui, options)
							: listWorkflow(ui, options),
			).rejects.toThrow(/cannot be represented/u);
			expect(await readText(stored, 'tracked.txt')).toBe('keep stored bytes');
			expect(await readText(other, 'tracked.txt')).toBe('other untracked source');
			expect((await loadConfig(sandbox)).projects).toEqual(['project']);
			expect(await stat(project)).toBeDefined();
		},
	);

	it.each(['add', 'push'])('%s leaves identical library files and timestamps unchanged', async command => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		const stored = path.join(libraryProject, 'same');
		await writeFile(path.join(project, 'same'), Buffer.alloc(128 * 1024, 42));
		await writeFile(stored, Buffer.alloc(128 * 1024, 42));
		const {utimes} = await import('node:fs/promises');
		await utimes(stored, new Date('2000-01-01'), new Date('2000-01-01'));
		const before = await stat(stored);
		const ui = new FakeUi();
		const options = sandbox.options(project);
		const result =
			command === 'add' ? await addWorkflow(ui, ['same'], options) : await pushWorkflow(ui, false, options);
		expect(result.copied).toEqual([]);
		expect((await stat(stored)).mtimeMs).toBe(before.mtimeMs);
		expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	});

	it('skips a known payload whose worktree source became a directory', async () => {
		const project = await configuredProject();
		await writeFile(path.join(libraryProject, 'shape'), 'old file');
		await mkdir(path.join(project, 'shape'));
		const result = await pushWorkflow(new FakeUi({confirm: [true]}), false, sandbox.options(project));
		expect(result.copied).toEqual([]);
		expect(result.skipped).toContain('shape (directory)');
	});

	it('restores local-only payload after confirmation and deletes tracked library files', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.env'), 'worktree');
		await writeFile(path.join(libraryProject, '.env'), 'library');
		await writeFile(path.join(libraryProject, 'tracked.txt'), 'bad');
		const ui = new FakeUi({confirm: [true]});
		const result = await pullWorkflow(ui, sandbox.options(project));
		expect(result.copied).toEqual(['.env']);
		expect(result.removed).toEqual(['tracked.txt']);
		expect(ui.messagesOf('prompt:confirm')).toEqual([
			expect.stringMatching(/remove 1 library copy.*overwrite.*worktree/i),
		]);
		expect(await readText(project, '.env')).toBe('library');
		expect(ui.messages.some(message => message.message.includes('no remote'))).toBe(true);
	});

	it('keeps a differing worktree payload when local pull is cancelled', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.env'), 'worktree');
		await writeFile(path.join(libraryProject, '.env'), 'library');
		await expect(pullWorkflow(new FakeUi({confirm: [false]}), sandbox.options(project))).rejects.toBeInstanceOf(
			CancelledError,
		);
		expect(await readText(project, '.env')).toBe('worktree');
	});

	it('rejects a file/directory overlay conflict before copying anything', async () => {
		const project = await configuredProject();
		await mkdir(path.join(project, '.env'));
		await writeFile(path.join(libraryProject, '.env'), 'library');
		await writeFile(path.join(libraryProject, 'tracked.txt'), 'preserve before review');
		const ui = new FakeUi();
		await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow('destination is a directory');
		expect(ui.messagesOf('prompt:confirm')).toEqual([]);
		expect(await readText(libraryProject, 'tracked.txt')).toBe('preserve before review');
	});

	it('does not rewrite identical local-only payload', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.env'), 'same');
		await writeFile(path.join(libraryProject, '.env'), 'same');
		const result = await pullWorkflow(new FakeUi(), sandbox.options(project));
		expect(result.copied).toEqual([]);
	});

	it('rechecks the remote restore snapshot before approving a cleanup-only CLI pull', async () => {
		const {project} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await writeRemoteMarker(libraryProject, await publishToBareRemote(sandbox, project));
		await writeFile(path.join(libraryProject, 'tracked.txt'), 'only library version');
		const ui = new FakeUi();
		ui.confirm = async () => {
			await git(project, 'commit', '--allow-empty', '-m', 'concurrent update');
			return true;
		};
		await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow(/commit or upstream changed/i);
		expect(await readText(libraryProject, 'tracked.txt')).toBe('only library version');
	});

	it.runIf(process.platform !== 'win32')(
		'keeps control characters in removal and overwrite paths out of CLI prompts',
		async () => {
			const project = await configuredProject();
			const tracked = 'remove\nline.env';
			const privateFile = 'replace\tline.env';
			await writeFile(path.join(project, tracked), 'index version');
			await git(project, 'add', tracked);
			await writeFile(path.join(libraryProject, tracked), 'preserve');
			await writeFile(path.join(project, privateFile), 'current');
			await writeFile(path.join(libraryProject, privateFile), 'other');
			const ui = new FakeUi({confirm: [false]});
			await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toBeInstanceOf(CancelledError);
			const preview = ui.messagesOf('warning').join('\n');
			expect(preview).toContain('remove\\nline.env');
			expect(preview).toContain('replace\\tline.env');
			expect(preview).not.toContain(tracked);
			expect(preview).not.toContain(privateFile);
			expect(await readText(libraryProject, tracked)).toBe('preserve');
			expect(await readText(project, privateFile)).toBe('current');
		},
	);

	it('fast-forwards from the associated remote before restoring payload', async () => {
		const source = path.join(sandbox.root, 'source');
		await initRepository(source);
		const remote = await createBareRemote(path.join(sandbox.root, 'network'));
		await git(source, 'remote', 'add', 'origin', remote);
		await git(source, 'push', '-u', 'origin', 'main');
		const project = path.join(sandbox.worktree, 'project');
		await git(sandbox.worktree, 'clone', '-c', 'core.autocrlf=false', '--branch', 'main', remote, project);
		await mkdir(libraryProject, {recursive: true});
		await writeRemoteMarker(libraryProject, remote);
		await writeFile(path.join(libraryProject, '.env'), 'restored');
		await registerProjects(sandbox, ['project']);

		await writeFile(path.join(source, 'tracked.txt'), 'remote update\n');
		await git(source, 'add', 'tracked.txt');
		await git(source, 'commit', '-m', 'remote update');
		await git(source, 'push');

		const result = await pullWorkflow(new FakeUi(), sandbox.options(project));
		expect(await readText(project, 'tracked.txt')).toBe('remote update\n');
		expect(await readText(project, '.env')).toBe('restored');
		expect(result.copied).toEqual(['.env']);

		await writeFile(path.join(libraryProject, '.env'), 'library second');
		await writeFile(path.join(project, '.env'), 'worktree second');
		await writeFile(path.join(source, 'tracked.txt'), 'second remote update\n');
		await git(source, 'add', 'tracked.txt');
		await git(source, 'commit', '-m', 'second remote update');
		await git(source, 'push');
		await expect(pullWorkflow(new FakeUi({confirm: [false]}), sandbox.options(project))).rejects.toThrow(
			'Git was updated',
		);
		expect(await readText(project, 'tracked.txt')).toBe('second remote update\n');
		expect(await readText(project, '.env')).toBe('worktree second');

		await rm(path.join(project, '.env'));
		await writeFile(path.join(source, '.env'), 'now remote tracked');
		await git(source, 'add', '.env');
		await git(source, 'commit', '-m', 'track environment');
		await git(source, 'push');
		const decline = new FakeUi({confirm: [false]});
		await expect(pullWorkflow(decline, sandbox.options(project))).rejects.toThrow(/Git was updated/);
		expect(await readText(project, '.env')).toBe('now remote tracked');
		expect(await readText(libraryProject, '.env')).toBe('library second');
		const trackingResult = await pullWorkflow(new FakeUi({confirm: [true]}), sandbox.options(project));
		expect(await readText(project, '.env')).toBe('now remote tracked');
		expect(trackingResult.removed).toContain('.env');
		await expect(stat(path.join(libraryProject, '.env'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it('preserves both mirrors and stops before pruning when Git would overwrite ignored payload', async () => {
		const source = path.join(sandbox.root, 'source');
		await initRepository(source);
		const remote = await publishToBareRemote(sandbox, source);
		const project = path.join(sandbox.worktree, 'project');
		await git(sandbox.worktree, 'clone', '--branch', 'main', remote, project);
		await mkdir(path.join(project, '.git', 'info'), {recursive: true});
		await writeFile(path.join(project, '.git', 'info', 'exclude'), '.env\n');
		await writeFile(path.join(project, '.env'), 'local private payload');
		const stored = libraryProject;
		await mkdir(stored, {recursive: true});
		await writeRemoteMarker(stored, remote);
		await writeFile(path.join(stored, '.env'), 'stored private payload');
		await writeFile(path.join(stored, 'tracked.txt'), 'not pruned on failed update');
		await writeFile(path.join(stored, 'other.env'), 'not overlaid on failed update');
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(source, '.env'), 'incoming tracked source');
		await git(source, 'add', '.env');
		await git(source, 'commit', '-m', 'track formerly private path');
		await git(source, 'push');
		const head = await git(project, 'rev-parse', 'HEAD');
		const ui = new FakeUi();
		await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toThrow(/overwritten/u);
		expect(await git(project, 'rev-parse', 'HEAD')).toBe(head);
		expect(await readText(project, '.env')).toBe('local private payload');
		expect(await readText(stored, '.env')).toBe('stored private payload');
		expect(await readText(stored, 'tracked.txt')).toBe('not pruned on failed update');
		await expect(stat(path.join(project, 'other.env'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(ui.messagesOf('success')).toEqual([]);
	});

	it.runIf(process.platform !== 'win32')(
		'initializes and pulls from a local remote whose path ends in a space',
		async () => {
			const project = path.join(sandbox.worktree, 'project');
			await initRepository(project);
			const original = await createBareRemote(sandbox.root);
			const remote = `${original} `;
			await rename(original, remote);
			await git(project, 'remote', 'add', 'origin', remote);
			await git(project, 'push', '-u', 'origin', 'main');
			await initWorkflow(new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree]}), {
				configPath: sandbox.configPath,
			});
			expect(await readText(libraryProject, 'remote-repo.txt')).toBe(`${remote}\n`);
			await writeFile(path.join(libraryProject, 'private'), 'restore me');
			expect((await pullWorkflow(new FakeUi(), sandbox.options(project))).copied).toEqual(['private']);
			expect(await readText(project, 'private')).toBe('restore me');
		},
	);

	it('lists only current-project payload and hides nested projects and metadata', async () => {
		const project = await configuredProject();
		const nested = path.join(project, 'nested');
		await initRepository(nested);
		await mkdir(path.join(libraryProject, 'nested'), {recursive: true});
		await writeFile(path.join(libraryProject, '.env'), 'parent');
		await writeFile(path.join(libraryProject, 'remote-repo.txt'), 'url\n');
		await writeFile(path.join(libraryProject, 'nested', 'nested.env'), 'child');
		await registerProjects(sandbox, ['project', 'project/nested']);
		const ui = new FakeUi();
		expect(await listWorkflow(ui, sandbox.options(project))).toEqual(['.env']);
		expect(ui.messages.map(message => message.message)).toContain('.env');
	});

	it('reports an empty payload list', async () => {
		const project = await configuredProject();
		const ui = new FakeUi();
		expect(await listWorkflow(ui, sandbox.options(project))).toEqual([]);
		expect(ui.messages.some(message => message.message.includes('No payload'))).toBe(true);
	});

	it.runIf(process.platform === 'win32')('adds case aliases only once', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, 'Secret.env'), 'payload');
		const result = await addWorkflow(new FakeUi(), ['Secret.env', 'SECRET.ENV', '.'], sandbox.options(project));
		expect(result.copied).toEqual(['Secret.env']);
		expect(await readText(libraryProject, 'Secret.env')).toBe('payload');
	});

	it.runIf(process.platform === 'win32').each([false, true])(
		'bulk push recognizes existing payload with different casing (identical: %s)',
		async identical => {
			const project = await configuredProject();
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
			await writeFile(path.join(project, 'Secret.env'), 'current');
			await writeFile(path.join(libraryProject, 'secret.env'), identical ? 'current' : 'old');
			const ui = new FakeUi({confirm: [true]});
			const result = await pushWorkflow(ui, true, sandbox.options(project));
			expect(result.copied).toEqual(identical ? [] : ['secret.env']);
			expect(ui.messages.some(item => item.message.startsWith('New untracked files'))).toBe(false);
			expect(ui.messagesOf('prompt:confirm')).toHaveLength(identical ? 0 : 1);
			expect(await readText(libraryProject, 'secret.env')).toBe('current');
		},
	);

	it.runIf(process.platform === 'win32')('declining a case-aliased overwrite preserves library payload', async () => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		await writeFile(path.join(project, 'Secret.env'), 'current');
		await writeFile(path.join(libraryProject, 'secret.env'), 'keep');
		const ui = new FakeUi({confirm: [false]});
		await expect(pushWorkflow(ui, true, sandbox.options(project))).rejects.toBeInstanceOf(CancelledError);
		expect(ui.messages.some(item => item.message.startsWith('New untracked files'))).toBe(false);
		expect(await readText(libraryProject, 'secret.env')).toBe('keep');
	});

	it.runIf(process.platform !== 'win32').each(['add', 'push'])(
		'%s preserves distinct case-sensitive payload names',
		async command => {
			const project = await configuredProject();
			await writeFile(path.join(project, 'Secret.env'), 'upper');
			await writeFile(path.join(project, 'secret.env'), 'lower');
			const ui = new FakeUi({confirm: [true, true]});
			const options = sandbox.options(project);
			const result =
				command === 'add'
					? await addWorkflow(ui, ['Secret.env', 'secret.env', '.'], options)
					: await pushWorkflow(ui, true, options);
			expect(result.copied).toEqual(['Secret.env', 'secret.env']);
			expect(await readText(libraryProject, 'Secret.env')).toBe('upper');
			expect(await readText(libraryProject, 'secret.env')).toBe('lower');
		},
	);

	it('formats byte previews compactly', () => {
		expect(formatBytes(42)).toBe('42 B');
		expect(formatBytes(2048)).toBe('2.0 KiB');
		expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MiB');
		expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.0 GiB');
	});

	it.each(['add', 'push', 'pull', 'list'])('rejects a redirected library project during %s', async command => {
		const project = await configuredProject();
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await writeFile(path.join(outside, 'sentinel'), 'outside');
		await rm(libraryProject, {recursive: true});
		await linkDirectory(outside, libraryProject);
		await writeFile(path.join(project, 'sentinel'), 'worktree');
		const options = sandbox.options(project);
		const ui = new FakeUi({confirm: [true, true]});
		const operation =
			command === 'add'
				? addWorkflow(ui, ['sentinel'], options)
				: command === 'push'
					? pushWorkflow(ui, false, options)
					: command === 'pull'
						? pullWorkflow(ui, options)
						: listWorkflow(ui, options);
		await expect(operation).rejects.toThrow(/link|junction/u);
		expect(await readText(outside, 'sentinel')).toBe('outside');
	});

	it('does not read a push source through a directory junction', async () => {
		const project = await configuredProject();
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await writeFile(path.join(outside, 'secret'), 'outside');
		await linkDirectory(outside, path.join(project, 'linked'));
		await mkdir(path.join(libraryProject, 'linked'));
		await writeFile(path.join(libraryProject, 'linked', 'secret'), 'original');
		await expect(pushWorkflow(new FakeUi({confirm: [true]}), false, sandbox.options(project))).rejects.toThrow(
			/link|junction/u,
		);
		expect(await readText(libraryProject, 'linked', 'secret')).toBe('original');
	});

	it('excludes unregistered nested worktrees from pull and list', async () => {
		const project = await configuredProject();
		await initRepository(path.join(project, 'nested'));
		await writeFile(path.join(project, 'nested', '.env'), 'nested original');
		await mkdir(path.join(libraryProject, 'nested'));
		await writeFile(path.join(libraryProject, 'nested', '.env'), 'parent payload');
		const options = sandbox.options(project);
		expect(await listWorkflow(new FakeUi(), options)).toEqual([]);
		const result = await pullWorkflow(new FakeUi({confirm: [true]}), options);
		expect(result.copied).toEqual([]);
		expect(result.skipped).toEqual(['nested (nested-project)']);
		expect(await readText(project, 'nested', '.env')).toBe('nested original');
	});

	it('validates all pull ancestors before copying earlier payload', async () => {
		const project = await configuredProject();
		await writeFile(path.join(libraryProject, 'a-first'), 'first');
		await mkdir(path.join(libraryProject, 'z-blocked'));
		await writeFile(path.join(libraryProject, 'z-blocked', 'secret'), 'secret');
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await linkDirectory(outside, path.join(project, 'z-blocked'));
		await expect(pullWorkflow(new FakeUi(), sandbox.options(project))).rejects.toThrow(/link|junction/u);
		await expect(stat(path.join(project, 'a-first'))).rejects.toMatchObject({code: 'ENOENT'});
		await expect(stat(path.join(outside, 'secret'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it('rejects a library junction above the project before writing its remote marker', async () => {
		const project = path.join(sandbox.worktree, 'group', 'project');
		await initRepository(project);
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		await mkdir(sandbox.library);
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(path.join(outside, 'project'), {recursive: true});
		await linkDirectory(outside, path.join(sandbox.library, 'group'));
		await registerProjects(sandbox, []);
		await expect(addWorkflow(new FakeUi(), ['tracked.txt'], sandbox.options(project))).rejects.toThrow(
			/link|junction/u,
		);
		expect(await readdir(path.join(outside, 'project'))).toEqual([]);
		expect((await loadConfig(sandbox)).projects).toEqual([]);
	});

	it.each(
		['add', 'push', 'pull', 'list'].flatMap(command => ['ancestor', 'root'].map(boundary => ({command, boundary}))),
	)(
		'$command refuses a project mapped inside an independent library Git repository at $boundary',
		async ({command, boundary}) => {
			const project = path.join(sandbox.worktree, 'group', 'project');
			await initRepository(project, {commit: false});
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
			await writeFile(path.join(project, 'private'), 'worktree payload');
			const stored = path.join(sandbox.library, 'group', 'project');
			await mkdir(stored, {recursive: true});
			await mkdir(path.join(boundary === 'ancestor' ? path.dirname(stored) : stored, '.git'));
			await writeFile(path.join(stored, 'private'), 'independent payload');
			await registerProjects(sandbox, ['group/project']);
			const options = sandbox.options(project);
			const ui = new FakeUi({confirm: [true, true]});
			await expect(
				command === 'add'
					? addWorkflow(ui, ['private'], options)
					: command === 'push'
						? pushWorkflow(ui, false, options)
						: command === 'pull'
							? pullWorkflow(ui, options)
							: listWorkflow(ui, options),
			).rejects.toThrow('nested Git project');
			expect(await readText(stored, 'private')).toBe('independent payload');
			expect(await readText(project, 'private')).toBe('worktree payload');
			expect(await readdir(stored)).toEqual(boundary === 'ancestor' ? ['private'] : ['.git', 'private']);
		},
	);

	it.each(['init', 'add'])(
		'%s rejects reserved project identities before storing metadata or payload',
		async command => {
			const project = path.join(sandbox.worktree, 'remote-repo.txt');
			await initRepository(project, {commit: false});
			await writeFile(path.join(project, 'private'), 'worktree payload');
			if (command === 'add') {
				await mkdir(sandbox.library);
				await registerProjects(sandbox, []);
			}
			const ui = new FakeUi({select: ['existing'], text: [sandbox.library, sandbox.worktree], confirm: [true]});
			const options = sandbox.options(project);
			await expect(
				command === 'init' ? initWorkflow(ui, options) : addWorkflow(ui, ['private'], options),
			).rejects.toThrow('reserved');
			expect(await readText(project, 'private')).toBe('worktree payload');
			if (command === 'add') {
				expect(await readdir(sandbox.library)).toEqual([]);
				expect((await loadConfig(sandbox)).projects).toEqual([]);
			} else {
				await expect(stat(sandbox.library)).rejects.toMatchObject({code: 'ENOENT'});
				await expect(stat(sandbox.configPath)).rejects.toMatchObject({code: 'ENOENT'});
			}
		},
	);

	it.each(['push', 'pull'])(
		'%s preserves an unregistered child inside an indexed file replaced by a directory',
		async command => {
			const project = await configuredProject();
			await rm(path.join(project, 'tracked.txt'));
			const child = path.join(project, 'tracked.txt', 'child');
			await initRepository(child, {commit: false});
			const stored = path.join(libraryProject, 'tracked.txt', 'child', 'private');
			await mkdir(path.dirname(stored), {recursive: true});
			await writeFile(stored, 'child payload');
			const options = sandbox.options(project);
			const ui = new FakeUi({confirm: [true]});
			const result = command === 'push' ? await pushWorkflow(ui, false, options) : await pullWorkflow(ui, options);
			expect(result.removed).toEqual([]);
			expect(result.copied).toEqual([]);
			expect(await readFile(stored, 'utf8')).toBe('child payload');
		},
	);

	it('preserves a library submodule directory when pruning its indexed gitlink', async () => {
		const project = await configuredProject();
		const child = path.join(project, 'child');
		await initRepository(child);
		await git(project, 'add', 'child');
		const stored = path.join(libraryProject, 'child');
		await mkdir(stored);
		await writeFile(path.join(stored, '.env'), 'child secret');
		const result = await pullWorkflow(new FakeUi(), sandbox.options(project));
		expect(result.removed).toEqual([]);
		expect(await readText(stored, '.env')).toBe('child secret');
	});

	it.runIf(process.platform === 'win32')('never adds an indexed file under different casing', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, 'Secret.env'), 'tracked secret');
		await git(project, 'add', 'Secret.env');
		const {rename} = await import('node:fs/promises');
		await rename(path.join(project, 'Secret.env'), path.join(project, 'secret.env'));
		const result = await addWorkflow(new FakeUi(), ['secret.env'], sandbox.options(project));
		expect(result.copied).toEqual([]);
		await expect(stat(path.join(libraryProject, 'secret.env'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it('preserves an uninitialized indexed submodule in every parent workflow', async () => {
		const project = await configuredProject();
		const child = path.join(project, 'child');
		await initRepository(child);
		await git(project, 'add', 'child');
		await rm(path.join(child, '.git'), {recursive: true});
		await writeFile(path.join(child, '.env'), 'worktree child');
		const stored = path.join(libraryProject, 'child');
		await mkdir(stored);
		await writeFile(path.join(stored, '.env'), 'stored child');
		const options = sandbox.options(project);
		expect((await addWorkflow(new FakeUi(), ['child/.env'], options)).copied).toEqual([]);
		expect((await pushWorkflow(new FakeUi({confirm: [true]}), false, options)).removed).toEqual([]);
		expect((await pullWorkflow(new FakeUi(), options)).removed).toEqual([]);
		expect(await listWorkflow(new FakeUi(), options)).toEqual([]);
		expect(await readText(stored, '.env')).toBe('stored child');
		expect(await readText(child, '.env')).toBe('worktree child');
	});

	it('does not add into an independent Git repository inside the library', async () => {
		const project = await configuredProject();
		await mkdir(path.join(project, 'child'));
		await writeFile(path.join(project, 'child', '.env'), 'parent');
		const stored = path.join(libraryProject, 'child');
		await mkdir(path.join(stored, '.git'), {recursive: true});
		await writeFile(path.join(stored, '.env'), 'child');
		const result = await addWorkflow(new FakeUi(), ['child/.env'], sandbox.options(project));
		expect(result.skipped).toContain('child/.env (nested-project)');
		expect(await readText(stored, '.env')).toBe('child');
	});

	it.each(['directory', 'file'])('bulk push preserves a library Git boundary marked by a %s', async markerType => {
		const project = await configuredProject();
		await mkdir(path.join(project, 'child'));
		await writeFile(path.join(project, 'child', 'private.txt'), 'parent payload');
		await writeFile(path.join(project, 'safe.txt'), 'safe payload');
		const child = path.join(libraryProject, 'child');
		await mkdir(child);
		if (markerType === 'directory') await mkdir(path.join(child, '.git'));
		else await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
		await writeFile(path.join(child, 'private.txt'), 'child payload');
		const ui = new FakeUi({confirm: [true, true]});
		const result = await pushWorkflow(ui, true, sandbox.options(project));
		expect(result.copied).toEqual(['safe.txt']);
		expect(await readText(child, 'private.txt')).toBe('child payload');
		expect(ui.messages.filter(item => item.kind === 'prompt:confirm').at(-1)?.message).toContain('Add 1 new file');
	});

	it.runIf(process.platform === 'win32')('preserves registered children when config path casing differs', async () => {
		const project = await configuredProject();
		const child = path.join(project, 'child');
		const stored = path.join(libraryProject, 'child');
		await mkdir(child);
		await mkdir(stored);
		await writeFile(path.join(child, '.env'), 'worktree child');
		await writeFile(path.join(stored, '.env'), 'stored child');
		const config = await loadConfig(sandbox);
		await saveConfig({...config, projects: ['project', 'PROJECT/child']}, {configPath: sandbox.configPath});
		const options = sandbox.options(project);
		expect((await addWorkflow(new FakeUi(), ['child/.env'], options)).copied).toEqual([]);
		expect((await pushWorkflow(new FakeUi({confirm: [true]}), false, options)).copied).toEqual([]);
		expect((await pullWorkflow(new FakeUi(), options)).copied).toEqual([]);
		expect(await listWorkflow(new FakeUi(), options)).toEqual([]);
		expect(await readText(child, '.env')).toBe('worktree child');
		expect(await readText(stored, '.env')).toBe('stored child');
	});

	it.each(syncCommands)('reports protected payload omitted by %s', async command => {
		const project = await configuredProject();
		await initRepository(path.join(project, 'child'));
		await mkdir(path.join(libraryProject, 'child'));
		await writeFile(path.join(libraryProject, 'child', '.env'), 'child payload');
		const ui = new FakeUi({confirm: [true]});
		const options = sandbox.options(project);
		if (command === 'add') await addWorkflow(ui, ['child'], options);
		else if (command === 'push') await pushWorkflow(ui, false, options);
		else await pullWorkflow(ui, options);
		expect(ui.messages.some(item => item.kind === 'warning' && item.message.includes('(nested-project)'))).toBe(true);
	});

	it('bounds skipped-path output and omits routine reserved metadata', async () => {
		const project = await configuredProject();
		for (let index = 0; index < 12; index++) {
			const child = path.join(project, `child-${index}`);
			await mkdir(child);
			await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
		}
		const ui = new FakeUi();
		await addWorkflow(ui, ['.'], sandbox.options(project));
		const warning = ui.messages.find(item => item.message.startsWith('Skipped '))?.message;
		expect(warning).toContain('Skipped 13 paths');
		expect(warning).toContain('and 3 more');
		expect(warning?.split('\n')).toHaveLength(12);
		expect(warning).not.toContain('(reserved)');
	});

	it('uses the project index even when the caller exports an alternate index', async () => {
		const project = await configuredProject();
		vi.stubEnv('GIT_INDEX_FILE', path.join(sandbox.root, 'alternate-index'));
		const result = await addWorkflow(new FakeUi(), ['tracked.txt'], sandbox.options(project));
		expect(result.copied).toEqual([]);
		expect(result.skipped).toContain('tracked.txt (tracked)');
		await expect(stat(path.join(libraryProject, 'tracked.txt'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it('stops before payload writes when cancellation follows an overwrite prompt', async () => {
		const project = await configuredProject();
		await writeFile(path.join(project, '.env'), 'worktree');
		await writeFile(path.join(libraryProject, '.env'), 'library');
		const controller = new AbortController();
		const ui = new FakeUi({signal: controller.signal});
		ui.confirm = async () => {
			controller.abort(new CancelledError());
			return true;
		};
		await expect(pullWorkflow(ui, sandbox.options(project))).rejects.toBeInstanceOf(CancelledError);
		expect(await readText(project, '.env')).toBe('worktree');
	});

	it('prunes indexed payload even when a tracked worktree ancestor became a file', async () => {
		const project = await configuredProject();
		await mkdir(path.join(project, 'src'));
		await writeFile(path.join(project, 'src', 'tracked'), 'tracked');
		await git(project, 'add', 'src/tracked');
		await rm(path.join(project, 'src'), {recursive: true});
		await writeFile(path.join(project, 'src'), 'replacement file');
		await mkdir(path.join(libraryProject, 'src'));
		await writeFile(path.join(libraryProject, 'src', 'tracked'), 'old tracked');
		await writeFile(path.join(libraryProject, 'src', 'private'), 'preserve');
		const result = await pushWorkflow(new FakeUi({confirm: [true, true]}), false, sandbox.options(project));
		expect(result.removed).toEqual(['src/tracked']);
		expect(await readText(libraryProject, 'src', 'private')).toBe('preserve');
		expect(await readText(project, 'src')).toBe('replacement file');
	});

	it.each(['add', 'push'])('%s previews differing library files and cancels before any payload copy', async command => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		const stored = libraryProject;
		await writeFile(path.join(project, 'a-new'), 'new');
		await writeFile(path.join(project, 'z-existing'), 'replacement');
		await writeFile(path.join(stored, 'z-existing'), 'preserve');
		await writeFile(path.join(stored, 'tracked.txt'), 'old tracked payload');
		const ui = new FakeUi({confirm: command === 'push' ? [true, false] : [false]});
		const options = sandbox.options(project);
		await expect(
			command === 'add' ? addWorkflow(ui, ['a-new', 'z-existing'], options) : pushWorkflow(ui, true, options),
		).rejects.toBeInstanceOf(CancelledError);
		expect(await readText(stored, 'z-existing')).toBe('preserve');
		await expect(stat(path.join(stored, 'a-new'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(ui.messages.some(item => item.kind === 'warning' && item.message.includes('z-existing'))).toBe(true);
		if (command === 'push') {
			expect(ui.messagesOf('prompt:confirm')).toHaveLength(2);
			expect(ui.messagesOf('prompt:confirm').at(-1)).toMatch(/remove 1 library copy.*overwrite/i);
			expect(ui.messagesOf('warning').join('\n')).toContain('"tracked.txt"');
		}
		expect(await readText(stored, 'tracked.txt')).toBe('old tracked payload');
	});

	it.each(['add', 'push'])('%s validates all library destinations before copying', async command => {
		const project = await configuredProject();
		const stored = libraryProject;
		await writeFile(path.join(project, 'a-new'), 'new');
		await writeFile(path.join(project, 'z-conflict'), 'file');
		await mkdir(path.join(stored, 'z-conflict'));
		const options = sandbox.options(project);
		const ui = new FakeUi({confirm: [true, true]});
		await expect(
			command === 'add' ? addWorkflow(ui, ['a-new', 'z-conflict'], options) : pushWorkflow(ui, true, options),
		).rejects.toThrow(/non-file|directory/u);
		await expect(stat(path.join(stored, 'a-new'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it.each(['add', 'push'])(
		'%s confirms replacements once and leaves identical files out of the preview',
		async command => {
			const project = await configuredProject();
			await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
			const stored = libraryProject;
			for (const name of ['first', 'second', 'same']) {
				await writeFile(path.join(project, name), 'new');
				await writeFile(path.join(stored, name), name === 'same' ? 'new' : 'old');
			}
			const ui = new FakeUi({confirm: [true]});
			const options = sandbox.options(project);
			if (command === 'add') await addWorkflow(ui, ['first', 'second', 'same'], options);
			else await pushWorkflow(ui, false, options);
			expect(ui.messagesOf('prompt:confirm')).toHaveLength(1);
			const preview = ui.messages.find(item => item.message.startsWith('Will overwrite'))?.message;
			expect(preview).toContain('2 differing');
			expect(preview).toContain('first\nsecond');
			expect(preview).not.toContain('same');
			for (const name of ['first', 'second', 'same']) expect(await readText(stored, name)).toBe('new');
		},
	);

	it.each(['add', 'push'])('%s stops when cancellation follows library overwrite approval', async command => {
		const project = await configuredProject();
		await git(project, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
		await writeFile(path.join(project, '.env'), 'new');
		const destination = path.join(libraryProject, '.env');
		await writeFile(destination, 'old');
		const controller = new AbortController();
		const ui = new FakeUi({signal: controller.signal});
		ui.confirm = async () => {
			controller.abort(new CancelledError());
			return true;
		};
		const options = sandbox.options(project);
		await expect(
			command === 'add' ? addWorkflow(ui, ['.env'], options) : pushWorkflow(ui, false, options),
		).rejects.toBeInstanceOf(CancelledError);
		expect(await readFile(destination, 'utf8')).toBe('old');
	});
});
