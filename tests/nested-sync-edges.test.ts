import path from 'node:path';
import {mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {expect, it, vi} from 'vitest';
import {addWorkflow, listWorkflow, pullWorkflow, pushWorkflow, type SyncReview} from '../src/core/workflows.js';
import {discoverGitRepositories, pullFastForward} from '../src/core/git.js';
import {createSandbox, FakeUi, git, initRepository, publishToBareRemote, readText} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

it.each(['worktree', 'library'] as const)(
	'protects a bare repository in the %s across parent operations',
	async side => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		const repo = path.join(side === 'worktree' ? project : library, 'archive');
		const mirror = path.join(side === 'worktree' ? library : project, 'archive');
		await git(sandbox.root, 'init', '--bare', repo);
		await mkdir(mirror);
		await writeFile(path.join(repo, 'private.txt'), 'repository original');
		await writeFile(path.join(mirror, 'private.txt'), 'mirror original');
		await writeFile(path.join(project, 'outside.txt'), 'parent original');
		const options = sandbox.options(project);
		const reviewSync = vi.fn(async (review: SyncReview) => {
			expect([...review.create, ...review.replace, ...review.removeFromLibrary]).toEqual(['outside.txt']);
			return true;
		});
		const ui = Object.assign(new FakeUi(), {reviewSync});
		expect(await listWorkflow(ui, options)).toEqual([]);
		expect((await addWorkflow(ui, ['archive/private.txt', 'outside.txt'], options)).copied).toEqual(['outside.txt']);
		expect((await pushWorkflow(ui, true, options)).copied).toEqual([]);
		expect((await pullWorkflow(ui, options)).copied).toEqual([]);
		expect(reviewSync).toHaveBeenCalledTimes(1);
		expect(await readText(repo, 'private.txt')).toBe('repository original');
		expect(await readText(mirror, 'private.txt')).toBe('mirror original');
		if (side === 'worktree') {
			const hidden = path.join(repo, 'scratch');
			await initRepository(hidden);
			expect(await discoverGitRepositories(project)).toEqual([project]);
		}
	},
);

it.each(['checkout', 'linked worktree', 'registration', 'bare repository', 'uninitialized submodule'] as const)(
	'blocks an incoming parent commit that would write inside a child %s',
	async kind => {
		await using sandbox = await createSandbox();
		const primary = path.join(sandbox.root, 'source');
		await initRepository(primary);
		if (kind === 'uninitialized submodule') {
			const independent = path.join(sandbox.root, 'submodule-source');
			await initRepository(independent);
			await git(primary, '-c', 'protocol.file.allow=always', 'submodule', 'add', independent, 'tools/child');
			await git(primary, 'commit', '-am', 'record child pointer');
		}
		const remote = await publishToBareRemote(sandbox, primary);
		const project = path.join(sandbox.worktree, 'parent');
		await git(sandbox.worktree, 'clone', '-b', 'main', remote, project);
		const child = path.join(project, 'tools', 'child');
		if (kind === 'checkout') await initRepository(child);
		else if (kind === 'linked worktree') {
			const independent = path.join(sandbox.root, 'independent');
			await initRepository(independent);
			await mkdir(path.dirname(child), {recursive: true});
			await git(independent, 'worktree', 'add', '--detach', child);
		} else if (kind === 'bare repository') {
			await git(project, 'init', '--bare', child);
		} else await mkdir(child, {recursive: true});
		await registerProjects(sandbox, kind === 'registration' ? ['parent', 'parent/tools/child'] : ['parent']);
		const stored = path.join(sandbox.library, 'parent');
		await mkdir(stored, {recursive: true});
		await writeFile(path.join(stored, 'restore.txt'), 'private document');
		await writeFile(path.join(child, 'local.txt'), 'child private document');
		if (kind === 'uninitialized submodule') await git(primary, 'rm', '-f', 'tools/child');
		await mkdir(path.join(primary, 'tools', 'child'), {recursive: true});
		await writeFile(path.join(primary, 'tools', 'child', 'incoming'), 'upstream file');
		await git(primary, 'add', '.');
		await git(primary, 'commit', '-m', 'add file below child');
		await git(primary, 'push');
		const before = await git(project, 'rev-parse', 'HEAD');
		const reviewSync = vi.fn(async () => true);
		await expect(
			pullWorkflow(Object.assign(new FakeUi({confirm: [true]}), {reviewSync}), sandbox.options(project)),
		).rejects.toThrow(/nested|child project/i);
		expect(await git(project, 'rev-parse', 'HEAD')).toBe(before);
		await expect(readFile(path.join(child, 'incoming'))).rejects.toMatchObject({code: 'ENOENT'});
		await expect(readFile(path.join(project, 'restore.txt'))).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readText(child, 'local.txt')).toBe('child private document');
		expect(reviewSync).not.toHaveBeenCalled();
	},
);

it.each(['add', 'push', 'pull'] as const)(
	'CLI %s rechecks a child registered during overwrite approval',
	async command => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		for (const [root, data] of [
			[project, 'local'],
			[library, 'stored'],
		] as const) {
			await mkdir(path.join(root, 'team'));
			await writeFile(path.join(root, 'team', 'settings'), data);
		}
		const ui = new FakeUi();
		ui.confirm = async message => {
			if (message.startsWith('Overwrite')) await registerProjects(sandbox, ['project', 'project/team']);
			return true;
		};
		const options = sandbox.options(project);
		const result =
			command === 'add'
				? addWorkflow(ui, ['team'], options)
				: command === 'push'
					? pushWorkflow(ui, false, options)
					: pullWorkflow(ui, options);
		await expect(result).rejects.toThrow(/nested project/u);
		expect(await readText(library, 'team', 'settings')).toBe('stored');
		expect(await readText(project, 'team', 'settings')).toBe('local');
	},
);

it.runIf(process.platform !== 'win32')(
	'avoids reading protected names in either mirror and skips a Git-ignored subtree during discovery',
	async () => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		await writeFile(path.join(project, '.gitignore'), 'ignored/\n');
		await git(project, 'add', '.gitignore');
		for (const name of ['ignored', 'worktree-child', 'library-child']) {
			for (const root of [project, library]) await mkdir(path.join(root, name));
		}
		await git(project, 'init', '--bare', 'worktree-child');
		await initRepository(path.join(library, 'library-child'));
		const bad = (root: string, dir: string) =>
			Buffer.concat([Buffer.from(path.join(root, dir) + '/'), Buffer.from([0xff])]);
		for (const name of ['worktree-child', 'library-child']) {
			for (const root of [project, library]) await writeFile(bad(root, name), 'child only');
		}
		await writeFile(bad(project, 'ignored'), 'ignored');
		await writeFile(path.join(project, 'worktree-childish'), 'parent');
		const options = sandbox.options(project);
		const reviewSync = vi.fn(async (review: SyncReview) => {
			expect(review.create).toEqual(['worktree-childish']);
			return true;
		});
		const ui = Object.assign(new FakeUi(), {reviewSync});
		expect((await pushWorkflow(ui, true, options)).copied).toEqual(['worktree-childish']);
		expect(await listWorkflow(ui, options)).toEqual(['worktree-childish']);
		expect((await pullWorkflow(ui, options)).copied).toEqual([]);
		// Explicit add includes ignored files. Select only the boundary and its valid sibling.
		expect((await addWorkflow(ui, ['library-child', 'worktree-childish'], options)).copied).toEqual([]);
		expect(reviewSync).toHaveBeenCalledTimes(1);
	},
);

it('retains ordinary folders with a .git suffix or a HEAD file, including ignored rules and literal pathspec characters', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	await registerProjects(sandbox, ['project']);
	await mkdir(path.join(project, 'design.git'));
	await writeFile(path.join(project, 'design.git', 'HEAD'), 'ordinary document');
	await mkdir(path.join(project, 'draft [v1]'));
	await writeFile(path.join(project, 'draft [v1]', '-notes.md'), 'store');
	await writeFile(path.join(project, 'draft [v1]', 'notes.env'), 'exclude');
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	await git(project, 'add', '.gitignore');
	const ui = Object.assign(new FakeUi(), {reviewSync: async () => true});
	expect((await pushWorkflow(ui, true, sandbox.options(project))).copied).toEqual([
		'design.git/HEAD',
		'draft [v1]/-notes.md',
	]);
	await expect(readText(library, 'draft [v1]', 'notes.env')).rejects.toMatchObject({code: 'ENOENT'});
});

it('opens a real registered child independently while the parent can still refresh its sibling', async () => {
	await using sandbox = await createSandbox();
	const {project, library} = await createProjectPair(sandbox);
	const child = path.join(project, 'child');
	await initRepository(child);
	await registerProjects(sandbox, ['project', 'project/child']);
	await writeFile(path.join(child, '.env'), 'child only');
	await mkdir(path.join(project, 'child-other'));
	await writeFile(path.join(project, 'child-other', 'notes'), 'parent only');
	const ui = Object.assign(new FakeUi(), {reviewSync: async () => true});
	expect((await addWorkflow(ui, ['.'], sandbox.options(child))).copied).toEqual(['.env']);
	expect((await pushWorkflow(ui, true, sandbox.options(project))).copied).toEqual(['child-other/notes']);
	expect(await listWorkflow(ui, sandbox.options(project))).toEqual(['child-other/notes']);
	expect(await listWorkflow(ui, sandbox.options(child))).toEqual(['.env']);
	await rm(path.join(child, '.env'));
	expect((await pullWorkflow(ui, sandbox.options(project))).copied).toEqual([]);
	await expect(readText(child, '.env')).rejects.toMatchObject({code: 'ENOENT'});
	expect((await pullWorkflow(ui, sandbox.options(child))).copied).toEqual(['.env']);
	expect(await readText(child, '.env')).toBe('child only');
	expect(await readText(library, 'child', '.env')).toBe('child only');
});

it.each(['worktree', 'library'] as const)(
	'keeps tracked remnants when a bare repository appears in the %s',
	async side => {
		await using sandbox = await createSandbox();
		const {project, library} = await createProjectPair(sandbox);
		await registerProjects(sandbox, ['project']);
		for (const root of [project, library]) await mkdir(path.join(root, 'child'));
		await writeFile(path.join(project, 'child', 'notes'), 'parent once tracked this');
		await git(project, 'add', 'child/notes');
		await writeFile(path.join(library, 'child', 'notes'), 'only stored version');
		await git(sandbox.root, 'init', '--bare', path.join(side === 'worktree' ? project : library, 'child'));
		const reviewSync = vi.fn(async () => true);
		const ui = Object.assign(new FakeUi(), {reviewSync});
		for (const result of [
			await pushWorkflow(ui, false, sandbox.options(project)),
			await pullWorkflow(ui, sandbox.options(project)),
		]) {
			expect(result.removed).toEqual([]);
			expect(result.copied).toEqual([]);
		}
		expect(reviewSync).not.toHaveBeenCalled();
		expect(await readText(library, 'child', 'notes')).toBe('only stored version');
	},
);

it.each(['.git', 'bare'] as const)('prevents a library rooted beneath %s administration', async kind => {
	await using sandbox = await createSandbox();
	const {project} = await createProjectPair(sandbox);
	const container = path.join(sandbox.root, 'independent');
	if (kind === 'bare') await git(sandbox.root, 'init', '--bare', container);
	else await initRepository(container);
	const root = path.join(container, kind === 'bare' ? 'data' : '.git', 'library');
	await mkdir(root, {recursive: true});
	await registerProjects({...sandbox, library: root}, ['project']);
	await writeFile(path.join(project, 'notes'), 'private');
	await expect(addWorkflow(new FakeUi(), ['notes'], sandbox.options(project))).rejects.toThrow(/Git administration/u);
	await expect(readText(root, 'project', 'notes')).rejects.toMatchObject({code: 'ENOENT'});
});

it('protects the directory above a registered child when the incoming commit replaces it with a file', async () => {
	await using sandbox = await createSandbox();
	const {project} = await createProjectPair(sandbox);
	const remote = await publishToBareRemote(sandbox, project);
	const source = path.join(sandbox.root, 'source');
	await git(sandbox.root, 'clone', '-b', 'main', remote, source);
	await writeFile(path.join(source, 'tools'), 'incoming file');
	await git(source, 'add', 'tools');
	await git(source, 'commit', '-m', 'add tools file');
	await git(source, 'push');
	await mkdir(path.join(project, 'tools', 'child'), {recursive: true});
	await registerProjects(sandbox, ['project', 'project/tools/child']);
	const original = await git(project, 'rev-parse', 'HEAD');
	await expect(pullWorkflow(new FakeUi(), sandbox.options(project))).rejects.toThrow(/nested project/u);
	expect(await git(project, 'rev-parse', 'HEAD')).toBe(original);
	await writeFile(path.join(project, 'tools', 'child', 'notes'), 'still a directory');
});

it.runIf(process.platform !== 'win32')(
	'lets Git replace its tracked symlink with a directory without entering the linked repository',
	async () => {
		await using sandbox = await createSandbox();
		const {project} = await createProjectPair(sandbox);
		const independent = path.join(sandbox.root, 'independent');
		await initRepository(independent);
		await writeFile(path.join(independent, 'notes'), 'child notes');
		await symlink(independent, path.join(project, 'docs'));
		await git(project, 'add', 'docs');
		await git(project, 'commit', '-m', 'track a link');
		const remote = await publishToBareRemote(sandbox, project);
		const source = path.join(sandbox.root, 'source');
		await git(sandbox.root, 'clone', '-b', 'main', remote, source);
		await rm(path.join(source, 'docs'));
		await mkdir(path.join(source, 'docs'));
		await writeFile(path.join(source, 'docs', 'notes'), 'parent notes');
		await git(source, 'add', '-A');
		await git(source, 'commit', '-m', 'replace link with directory');
		await git(source, 'push');
		await pullFastForward(project, remote);
		expect(await readText(project, 'docs', 'notes')).toBe('parent notes');
		expect(await readText(independent, 'notes')).toBe('child notes');
	},
);
