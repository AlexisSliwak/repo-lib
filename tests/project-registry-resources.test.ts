import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createConfig, type RepoLibConfig} from '../src/core/config.js';
import {getNestedProjects, isRegisteredProject, projectPaths} from '../src/core/projects.js';
import {listWorkflow} from '../src/core/workflows.js';
import {createSandbox, FakeUi, git, initRepository} from './helpers.js';
import {registerProjects} from './workflow-fixture.js';

afterEach(() => {
	vi.restoreAllMocks();
});

it('maps only child projects when a large registry mostly contains unrelated projects', async () => {
	await using sandbox = await createSandbox();
	const config = await createConfig({
		libraryRoot: sandbox.library,
		worktreeRoot: sandbox.worktree,
		projects: [
			...Array.from({length: 5000}, (_, index) => `unrelated/project-${index}`),
			'parent',
			'parent/child',
			'parent/child/deeper',
			'parent-sibling',
		],
	});
	const resolve = vi.spyOn(path, 'resolve');
	const nested = getNestedProjects(config, 'parent');
	const libraryMappings = resolve.mock.calls.filter(args => args[0] === config.libraryRoot && args.length === 2);
	expect(libraryMappings.length).toBeLessThanOrEqual(3);
	expect(nested.map(project => project.relativePath)).toEqual(['parent/child', 'parent/child/deeper']);
});

it('does not resolve absolute paths to compare portable registration identities', async () => {
	const sandbox = await createSandbox();
	try {
		const config = await createConfig({
			libraryRoot: sandbox.library,
			worktreeRoot: sandbox.worktree,
			projects: Array.from({length: 5000}, (_, index) => `project-${index}`),
		});
		const resolve = vi.spyOn(path, 'resolve');
		expect(isRegisteredProject(config, 'absent')).toBe(false);
		expect(resolve.mock.calls.length).toBe(0);
	} finally {
		vi.restoreAllMocks();
		await sandbox.cleanup();
	}
});

function registry(projects: string[]): RepoLibConfig {
	return {
		schemaVersion: 1,
		libraryRoot: path.resolve('synthetic-library'),
		worktreeRoot: path.resolve('synthetic-worktree'),
		projects,
	};
}

it('retains normalization, exact component matching, root handling and locale ordering', () => {
	const config = registry([
		'.',
		'parent',
		'parent//./é',
		'parent/\u{10000}',
		'parent/\uE000',
		'parent/ spaced ',
		'parent-sibling/child',
		'other',
	]);
	const expected = ['parent/é', 'parent/\u{10000}', 'parent/\uE000', 'parent/ spaced '].sort((a, b) =>
		a.localeCompare(b),
	);
	expect(getNestedProjects(config, projectPaths(config, 'parent')).map(project => project.relativePath)).toEqual(
		expected,
	);
	expect(getNestedProjects(config, '.').map(project => project.relativePath)).toEqual(
		['parent', ...expected, 'parent-sibling/child', 'other'].sort((a, b) => a.localeCompare(b)),
	);
	expect(getNestedProjects(config, 'absent')).toEqual([]);
	expect(isRegisteredProject(config, 'parent\\é')).toBe(true);
	expect(isRegisteredProject(config, './')).toBe(true);
	expect(isRegisteredProject(config, 'parent/ spaced ')).toBe(true);
	expect(isRegisteredProject(config, 'parent/spaced')).toBe(false);
	expect(isRegisteredProject(config, 'parent/é/child')).toBe(false);
});

it.each(['../escape', 'unrelated/.git', 'unrelated/remote-repo.txt', 'unrelated/\uD800'])(
	'still rejects invalid unrelated registered identity %j',
	candidate => {
		const config = registry(['parent/child', candidate]);
		expect(() => getNestedProjects(config, 'parent')).toThrow();
		expect(() => isRegisteredProject(config, 'absent')).toThrow();
	},
);

it('preserves native case sensitivity in both registration and child discovery', () => {
	const config = registry(['Parent', 'parent/Child', 'PARENT-SIBLING/child']);
	expect(isRegisteredProject(config, 'PARENT')).toBe(process.platform === 'win32');
	expect(getNestedProjects(config, 'Parent').map(project => project.relativePath)).toEqual(
		process.platform === 'win32' ? ['parent/Child'] : [],
	);
});

it('maps each registered child just once while listing alongside indexed submodules', async () => {
	const sandbox = await createSandbox();
	try {
		await initRepository(sandbox.worktree);
		const children = Array.from({length: 100}, (_, index) => 'nested-' + index);
		await registerProjects(sandbox, ['.', ...children]);
		await mkdir(path.join(sandbox.library, 'nested-0'), {recursive: true});
		await mkdir(path.join(sandbox.library, 'submodule'));
		await writeFile(path.join(sandbox.library, 'nested-0', 'registered-child'), 'private');
		await writeFile(path.join(sandbox.library, 'submodule', 'indexed-child'), 'private');
		await writeFile(path.join(sandbox.library, 'visible'), 'top level');
		const head = await git(sandbox.worktree, 'rev-parse', 'HEAD');
		await git(sandbox.worktree, 'update-index', '--add', '--cacheinfo', '160000,' + head + ',submodule');

		const resolve = vi.spyOn(path, 'resolve');
		const visible = await listWorkflow(new FakeUi(), sandbox.options(sandbox.worktree));
		const childNames = new Set(children);
		const mappings = resolve.mock.calls.filter(
			args => args.length === 2 && args[0] === sandbox.library && childNames.has(args[1]!),
		);
		expect(mappings).toHaveLength(children.length);
		expect(visible).toEqual(['visible']);
	} finally {
		vi.restoreAllMocks();
		await sandbox.cleanup();
	}
});
