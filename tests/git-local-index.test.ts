import {chmod, mkdir, rename, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {
	getGitlinkPaths,
	getTrackedFileSet,
	getTrackedFiles,
	getUntrackedNonIgnoredFileSet,
	getUntrackedNonIgnoredFiles,
} from '../src/core/git.js';
import {writeRemoteMarker} from '../src/core/markers.js';
import {
	addWorkflow,
	cloneRepositoryWorkflow,
	discoverWorkflow,
	inspectProjectWorkflow,
	pushWorkflow,
} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository, publishToBareRemote, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

afterEach(() => vi.unstubAllEnvs());

const incomplete = /Git could not verify the complete index locally/u;

async function sparseProject(sandbox: Sandbox, name = 'project') {
	const {project, library} = await createProjectPair(sandbox, name);
	await mkdir(path.join(project, 'omitted'));
	await writeFile(path.join(project, 'omitted', 'tracked'), 'source');
	await git(project, 'add', 'omitted');
	await git(project, 'commit', '-m', 'tracked directory');
	const remote = await publishToBareRemote(sandbox, project);
	await writeRemoteMarker(library, remote);
	const config = await registerProjects(sandbox, [name]);
	await git(project, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'visible');
	expect(await git(project, 'ls-files', '--sparse')).toContain('omitted/');
	await git(project, 'config', 'remote.origin.promisor', 'true');
	const tree = await git(project, 'rev-parse', 'HEAD:omitted');
	return {
		project,
		library,
		remote,
		config,
		hideTree: () =>
			rename(path.join(project, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), path.join(sandbox.root, 'tree')),
		async assertNoFetch() {
			await git(project, 'config', '--unset', 'remote.origin.promisor');
			await expect(git(project, 'cat-file', '-e', tree)).rejects.toThrow();
		},
	};
}

it('rejects a partial index without returning visible paths or fetching a missing sparse tree', async () => {
	await using sandbox = await createSandbox();
	const {project, hideTree, assertNoFetch} = await sparseProject(sandbox);
	expect(await getTrackedFiles(project)).toEqual(['omitted/tracked', 'tracked.txt']);
	await hideTree();
	const tracked = new Set<string>();
	await expect(getGitlinkPaths({gitRoot: project}, undefined, tracked)).rejects.toThrow(incomplete);
	expect(tracked.size).toBe(0);
	await expect(getTrackedFileSet(project)).rejects.toThrow(incomplete);
	await mkdir(path.join(project, 'omitted'));
	await writeFile(path.join(project, 'omitted', 'tracked'), 'local copy');
	await expect(getUntrackedNonIgnoredFileSet(project, ['omitted/tracked'])).rejects.toThrow(incomplete);
	await assertNoFetch();
});

it('rejects a clone destination when the enclosing sparse index cannot be expanded locally', async () => {
	await using sandbox = await createSandbox();
	const {project, library, config, remote, hideTree, assertNoFetch} = await sparseProject(sandbox, '.');
	await hideTree();
	const ui = new FakeUi({text: [remote, 'omitted'], confirm: [true]});
	await expect(cloneRepositoryWorkflow(ui, config, sandbox.options(project))).rejects.toThrow(incomplete);
	await expect(stat(path.join(project, 'omitted'))).rejects.toMatchObject({code: 'ENOENT'});
	await expect(stat(path.join(library, 'omitted'))).rejects.toMatchObject({code: 'ENOENT'});
	await assertNoFetch();
});

it('stops status, add and bulk refresh before an incomplete index can expose tracked source as payload', async () => {
	await using sandbox = await createSandbox();
	const {project, library, hideTree, assertNoFetch} = await sparseProject(sandbox);
	const options = sandbox.options(project);
	await mkdir(path.join(library, 'omitted'));
	await writeFile(path.join(library, 'omitted', 'tracked'), 'saved copy');
	expect((await inspectProjectWorkflow(new FakeUi(), options)).rows).toMatchObject([
		{file: 'omitted/tracked', condition: 'tracked'},
	]);
	await hideTree();
	await mkdir(path.join(project, 'omitted'));
	await writeFile(path.join(project, 'omitted', 'tracked'), 'local copy');
	// A transport restriction alone still leaves Git free to return partial records.
	vi.stubEnv('GIT_NO_LAZY_FETCH', '1');
	vi.stubEnv('GIT_ALLOW_PROTOCOL', '');
	const ui = new FakeUi({confirm: [true, true]});
	await expect(inspectProjectWorkflow(ui, options)).rejects.toThrow(incomplete);
	await expect(addWorkflow(ui, ['omitted/tracked'], options)).rejects.toThrow(incomplete);
	await expect(discoverWorkflow(ui, options)).rejects.toThrow(incomplete);
	await expect(pushWorkflow(ui, options)).rejects.toThrow(incomplete);
	expect(await readText(library, 'omitted', 'tracked')).toBe('saved copy');
	expect(await readText(project, 'omitted', 'tracked')).toBe('local copy');
	await assertNoFetch();
});

it('stops a reviewed overwrite when the index becomes incomplete after review', async () => {
	await using sandbox = await createSandbox();
	const {project, library, hideTree, assertNoFetch} = await sparseProject(sandbox);
	await writeFile(path.join(library, 'private'), 'saved');
	await writeFile(path.join(project, 'private'), 'changed');
	const ui = new FakeUi();
	ui.reviewSync = async () => {
		await hideTree();
		return true;
	};
	await expect(addWorkflow(ui, ['private'], sandbox.options(project))).rejects.toThrow(incomplete);
	expect(await readText(library, 'private')).toBe('saved');
	await assertNoFetch();
});

it('allows Git tracing and unrelated configuration warnings alongside complete index results', async () => {
	await using sandbox = await createSandbox();
	const root = sandbox.worktree;
	await initRepository(root);
	await git(root, 'config', 'core.autocrlf', 'true');
	await git(root, 'config', 'core.fsyncObjectFiles', 'true');
	await mkdir(path.join(root, 'directory'));
	await writeFile(path.join(root, 'directory', 'new'), 'new');
	vi.stubEnv('GIT_TRACE', '1');
	expect(await getTrackedFiles(root)).toEqual(['tracked.txt']);
	expect(await getUntrackedNonIgnoredFiles(root)).toEqual(['directory/new']);
});

it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
	'refuses bulk additions when Git cannot read its excludes file',
	async () => {
		await using sandbox = await createSandbox();
		const root = sandbox.worktree;
		await initRepository(root);
		const rules = path.join(sandbox.root, 'rules');
		await writeFile(rules, 'private\n');
		await git(root, 'config', 'core.excludesFile', rules);
		await mkdir(path.join(root, 'empty'));
		await chmod(rules, 0);
		await expect(getUntrackedNonIgnoredFiles(root)).rejects.toThrow(incomplete);
		await writeFile(path.join(root, 'private'), 'private');
		await expect(getUntrackedNonIgnoredFileSet(root, ['private'])).rejects.toThrow(incomplete);
	},
);
