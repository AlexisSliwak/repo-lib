import {linkDirectory} from './helpers.js';
import {mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
	CONFIG_SCHEMA_VERSION,
	ConfigError,
	assertConfiguredRootsExist,
	canonicalizePath,
	configExists,
	createConfig,
	getConfigPath,
	loadConfig,
	normalizeProjectRelativePath,
	saveConfig,
	validateConfig,
} from '../src/core/config.js';
import {
	ProjectError,
	assertPathInProject,
	getRegisteredProject,
	getNestedProjectBoundaries,
	getNestedProjects,
	isRegisteredProject,
	projectPaths,
	relativeProjectPath,
	resolveCurrentProject,
	resolvePathInProject,
} from '../src/core/projects.js';
import {isPathInside, pathCrossesNestedProject, rootsOverlap} from '../src/core/path-policy.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'repo-lib-config-')));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, {recursive: true, force: true})));
});

describe('configuration', () => {
	it.each(['\uD800', '\uDC00'])(
		'rejects unpaired surrogates without aliasing a replacement-character path (%j)',
		async invalid => {
			const root = await temporaryDirectory();
			const actual = path.join(root, '\uFFFD');
			await mkdir(actual);
			await expect(canonicalizePath(path.join(root, invalid))).rejects.toMatchObject({code: 'CONFIG_PATH_INVALID'});
			await expect(canonicalizePath('child', path.join(root, invalid))).rejects.toMatchObject({
				code: 'CONFIG_PATH_INVALID',
			});
			expect(() => normalizeProjectRelativePath(`parent/${invalid}`)).toThrow(/Unicode/u);
			const config = await createConfig({
				libraryRoot: path.join(root, 'library'),
				worktreeRoot: path.join(root, 'worktree'),
				projects: [],
			});
			const configPath = path.join(root, 'config.json');
			expect(() => validateConfig({...config, libraryRoot: path.join(root, invalid)})).toThrow(/Unicode/u);
			await writeFile(configPath, JSON.stringify({...config, projects: [invalid]}));
			await expect(loadConfig({configPath})).rejects.toThrow(/Unicode/u);
			expect(await canonicalizePath(actual)).toBe(actual);
			expect(normalizeProjectRelativePath('parent/\uFFFD/\u{1F30D}')).toBe('parent/\uFFFD/\u{1F30D}');
		},
	);

	it.each(['explicit', 'environment', 'default'])(
		'rejects malformed Unicode in the %s configuration path before reading or writing',
		async source => {
			const root = await temporaryDirectory();
			const invalid = path.join(root, '\uD800');
			const options =
				source === 'explicit'
					? {configPath: invalid}
					: source === 'environment'
						? {env: {REPO_LIB_CONFIG: invalid}}
						: {platform: 'linux' as const, env: {XDG_CONFIG_HOME: invalid}};
			expect(() => getConfigPath(options)).toThrow(/Unicode/u);
			await expect(configExists(options)).rejects.toThrow(/Unicode/u);
			await expect(loadConfig(options)).rejects.toThrow(/Unicode/u);
			await expect(
				saveConfig({libraryRoot: path.join(root, 'library'), worktreeRoot: path.join(root, 'worktree')}, options),
			).rejects.toThrow(/Unicode/u);
		},
	);

	it('rejects malformed UTF-8 configuration instead of selecting a different project', async () => {
		const root = await temporaryDirectory();
		const config = await createConfig({
			libraryRoot: path.join(root, 'library'),
			worktreeRoot: path.join(root, 'worktree'),
			projects: ['PLACEHOLDER'],
		});
		const configPath = path.join(root, 'config.json');
		const [before, after] = JSON.stringify(config).split('PLACEHOLDER');
		await writeFile(configPath, Buffer.concat([Buffer.from(before!), Buffer.from([0xff]), Buffer.from(after!)]));
		await expect(loadConfig({configPath})).rejects.toBeInstanceOf(ConfigError);
		await saveConfig({...config, projects: ['\uFFFD']}, {configPath});
		expect((await loadConfig({configPath})).projects).toEqual(['\uFFFD']);
	});
	it.each(['library', 'worktree'])('rejects config writes and loads inside the %s root', async space => {
		const root = await temporaryDirectory();
		const config = await createConfig({
			libraryRoot: path.join(root, 'library'),
			worktreeRoot: path.join(root, 'worktree'),
		});
		const configPath = path.join(root, space, 'config.json');
		await mkdir(path.dirname(configPath));
		await writeFile(configPath, 'original payload');
		await expect(saveConfig(config, {configPath})).rejects.toThrow('outside the library and worktree');
		expect(await readFile(configPath, 'utf8')).toBe('original payload');
		await writeFile(configPath, JSON.stringify(config));
		await expect(loadConfig({configPath})).rejects.toThrow('outside the library and worktree');
	});

	it('rejects config paths through an alias into a managed root', async () => {
		const root = await temporaryDirectory();
		const config = await createConfig({
			libraryRoot: path.join(root, 'library'),
			worktreeRoot: path.join(root, 'worktree'),
		});
		await mkdir(config.libraryRoot);
		const alias = path.join(root, 'alias');
		await linkDirectory(config.libraryRoot, alias);
		await expect(saveConfig(config, {configPath: path.join(alias, 'new', 'config.json')})).rejects.toThrow(
			'outside the library and worktree',
		);
	});

	it.runIf(process.platform !== 'win32').each(['library', 'worktree'])(
		'preserves a config symlink inside the %s accessed through an external directory alias',
		async space => {
			const root = await temporaryDirectory();
			const config = await createConfig({
				libraryRoot: path.join(root, 'library'),
				worktreeRoot: path.join(root, 'worktree'),
			});
			const managed = path.join(root, space);
			const alias = path.join(root, 'directory-alias');
			const outside = path.join(root, 'outside.json');
			const entry = path.join(managed, 'settings.json');
			const options = {configPath: path.join(alias, 'settings.json')};
			await mkdir(managed);
			await writeFile(outside, JSON.stringify(config));
			await symlink(managed, alias);
			await symlink(outside, entry);

			await expect(saveConfig({...config, projects: ['new']}, options)).rejects.toThrow(
				/outside the library and worktree/u,
			);
			await expect(loadConfig(options)).rejects.toThrow(/outside the library and worktree/u);
			expect(await realpath(entry)).toBe(outside);
			expect(await readFile(outside, 'utf8')).toBe(JSON.stringify(config));
		},
	);

	it('rejects a config path equal to a root and allows a sibling with a shared prefix', async () => {
		const root = await temporaryDirectory();
		const config = await createConfig({
			libraryRoot: path.join(root, 'library'),
			worktreeRoot: path.join(root, 'worktree'),
		});
		await expect(saveConfig(config, {configPath: config.libraryRoot})).rejects.toThrow(
			'outside the library and worktree',
		);
		const configPath = `${config.libraryRoot}-settings.json`;
		await saveConfig(config, {configPath, env: {REPO_LIB_CONFIG: path.join(config.worktreeRoot, 'unsafe.json')}});
		expect(await loadConfig({configPath})).toEqual(config);
	});

	it.each(['C:relative', 'C:/absolute'])('rejects drive-qualified project path %s', project => {
		expect(() => normalizeProjectRelativePath(project)).toThrow('relative');
	});
	it.runIf(process.platform === 'win32')('rejects stream syntax in project identities', () => {
		expect(() => normalizeProjectRelativePath('project:stream')).toThrow('alternate data streams');
		expect(() => normalizeProjectRelativePath('parent/project::$DATA')).toThrow('alternate data streams');
	});
	it.runIf(process.platform === 'win32')('rejects reserved project segments regardless of case', () => {
		expect(() => normalizeProjectRelativePath('group/.GIT/child')).toThrow('reserved');
		expect(() => normalizeProjectRelativePath('REMOTE-REPO.TXT/child')).toThrow('reserved');
	});
	it('allows ordinary project names that only resemble metadata', () => {
		expect(normalizeProjectRelativePath('git/project.git')).toBe('git/project.git');
		expect(normalizeProjectRelativePath('remote-repo.txt-backup')).toBe('remote-repo.txt-backup');
	});
	it.each(['.git/project', 'group/.git/project', 'remote-repo.txt/project', 'group/remote-repo.txt'])(
		'rejects reserved project path %s',
		async project => {
			const root = await temporaryDirectory();
			await expect(
				createConfig({
					libraryRoot: path.join(root, 'library'),
					worktreeRoot: path.join(root, 'worktree'),
					projects: [project],
				}),
			).rejects.toThrow(/reserved/u);
		},
	);
	it.runIf(process.platform === 'win32')('rejects project aliases that differ only in casing', async () => {
		const root = await temporaryDirectory();
		await expect(
			createConfig({
				libraryRoot: path.join(root, 'library'),
				worktreeRoot: path.join(root, 'worktree'),
				projects: ['Project', 'project'],
			}),
		).rejects.toThrow('Duplicate project path');
	});
	it('selects platform config directories and permits an explicit override', () => {
		expect(
			getConfigPath({
				platform: 'linux',
				homeDir: '/home/alex',
				env: {},
			}),
		).toBe(path.join('/home/alex', '.config', 'repo-lib', 'config.json'));
		expect(
			getConfigPath({
				platform: 'linux',
				homeDir: '/unused',
				env: {XDG_CONFIG_HOME: '/configuration'},
			}),
		).toBe(path.join(path.resolve('/configuration'), 'repo-lib', 'config.json'));
		expect(
			getConfigPath({
				platform: 'darwin',
				homeDir: '/Users/alex',
				env: {},
			}),
		).toBe(path.join('/Users/alex', 'Library', 'Application Support', 'repo-lib', 'config.json'));
		expect(
			getConfigPath({
				configPath: path.join('/tmp', 'custom.json'),
				env: {},
			}),
		).toBe(path.resolve('/tmp', 'custom.json'));
		expect(
			getConfigPath({
				platform: 'win32',
				homeDir: 'C:\\Users\\alex',
				env: {APPDATA: 'C:\\settings'},
			}),
		).toBe(path.join(path.resolve('C:\\settings'), 'repo-lib', 'config.json'));
		expect(
			getConfigPath({
				platform: 'win32',
				homeDir: 'home',
				env: {},
			}),
		).toBe(path.join('home', 'AppData', 'Roaming', 'repo-lib', 'config.json'));
		expect(
			getConfigPath({
				env: {REPO_LIB_CONFIG: path.join('/tmp', 'from-env.json')},
			}),
		).toBe(path.resolve('/tmp', 'from-env.json'));
		expect(() => getConfigPath({env: {REPO_LIB_CONFIG: ' '}})).toThrow(/cannot be empty/u);
	});

	it('canonicalizes a missing tail using its real existing ancestor', async () => {
		const root = await temporaryDirectory();
		const actual = path.join(root, 'actual');
		const alias = path.join(root, 'alias');
		await mkdir(actual);

		await linkDirectory(actual, alias);

		expect(await canonicalizePath(path.join(alias, 'new', 'directory'))).toBe(path.join(actual, 'new', 'directory'));
	});

	it('creates sorted, canonical schema-v1 config and rejects overlapping roots', async () => {
		const root = await temporaryDirectory();
		const libraryRoot = path.join(root, 'library');
		const worktreeRoot = path.join(root, 'worktree');
		await Promise.all([mkdir(libraryRoot), mkdir(worktreeRoot)]);

		const config = await createConfig({
			libraryRoot: path.join(libraryRoot, '.'),
			worktreeRoot,
			projects: ['zeta', '.', 'apps\\nested', 'zeta'],
		});

		expect(config).toEqual({
			schemaVersion: CONFIG_SCHEMA_VERSION,
			libraryRoot,
			worktreeRoot,
			projects: ['.', 'apps/nested', 'zeta'],
		});
		expect(rootsOverlap(libraryRoot, path.join(libraryRoot, 'nested'))).toBe(true);
		expect(rootsOverlap(libraryRoot, worktreeRoot)).toBe(false);
		expect(isPathInside(libraryRoot, libraryRoot, {allowEqual: false})).toBe(false);
		expect(isPathInside(libraryRoot, path.dirname(libraryRoot))).toBe(false);
		expect(normalizeProjectRelativePath('apps//./web')).toBe('apps/web');
		expect(normalizeProjectRelativePath('././')).toBe('.');
		expect(() => normalizeProjectRelativePath('C:\\absolute')).toThrow(/relative/u);
		expect(() => normalizeProjectRelativePath('bad\0path')).toThrow(/strings/u);
		await expect(canonicalizePath(' ')).rejects.toMatchObject({
			code: 'CONFIG_PATH_INVALID',
		});
		await expect(
			createConfig({
				libraryRoot,
				worktreeRoot: path.join(libraryRoot, 'nested'),
			}),
		).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	});

	it('atomically saves and loads config through a test override', async () => {
		const root = await temporaryDirectory();
		const libraryRoot = path.join(root, 'library');
		const worktreeRoot = path.join(root, 'worktree');
		const configPath = path.join(root, 'settings', 'config.json');
		await Promise.all([mkdir(libraryRoot), mkdir(worktreeRoot)]);

		expect(await configExists({configPath})).toBe(false);
		const saved = await saveConfig(
			{
				libraryRoot,
				worktreeRoot,
				projects: ['project'],
			},
			{configPath},
		);
		expect(await configExists({configPath})).toBe(true);
		expect(await loadConfig({configPath})).toEqual(saved);
		const replaced = await saveConfig({...saved, projects: ['.', 'project']}, {configPath});
		expect(await loadConfig({configPath})).toEqual(replaced);
		expect(await readFile(configPath, 'utf8')).toBe(`${JSON.stringify(replaced, null, 2)}\n`);
		expect(
			(await readFile(path.dirname(configPath), {encoding: 'utf8'}).catch(() => undefined)) as unknown,
		).toBeUndefined();
	});

	it('gives typed errors for missing, malformed, and unsafe configs', async () => {
		const root = await temporaryDirectory();
		const missing = path.join(root, 'missing.json');
		await expect(loadConfig({configPath: missing})).rejects.toMatchObject({
			code: 'CONFIG_NOT_FOUND',
		});

		const malformed = path.join(root, 'malformed.json');
		await writeFile(malformed, '{');
		await expect(loadConfig({configPath: malformed})).rejects.toBeInstanceOf(ConfigError);

		expect(() =>
			validateConfig({
				schemaVersion: 1,
				libraryRoot: path.resolve(root, 'library'),
				worktreeRoot: path.resolve(root, 'worktree'),
				projects: ['../escape'],
			}),
		).toThrow(/cannot leave/u);
		expect(() => normalizeProjectRelativePath('/absolute')).toThrow(/relative/u);

		const libraryRoot = path.resolve(root, 'library');
		const worktreeRoot = path.resolve(root, 'worktree');
		const base = {
			schemaVersion: 1,
			libraryRoot,
			worktreeRoot,
			projects: [],
		};
		const invalidValues: unknown[] = [
			null,
			{...base, schemaVersion: 2},
			{...base, libraryRoot: 'relative'},
			{...base, libraryRoot: `${libraryRoot}${path.sep}.`},
			{...base, worktreeRoot: path.join(libraryRoot, 'inside')},
			{...base, projects: 'not-an-array'},
			{...base, projects: ['app/./nested']},
			{...base, projects: ['app', 'app']},
		];
		for (const invalid of invalidValues) {
			expect(() => validateConfig(invalid)).toThrow(ConfigError);
		}

		await mkdir(path.join(root, 'directory-config'));
		await expect(loadConfig({configPath: path.join(root, 'directory-config')})).rejects.toMatchObject({
			code: 'CONFIG_INVALID',
		});
		const blockedParent = path.join(root, 'file-parent');
		await writeFile(blockedParent, 'not a directory');
		await expect(saveConfig(base, {configPath: path.join(blockedParent, 'config.json')})).rejects.toBeInstanceOf(
			ConfigError,
		);
	});

	it('checks that configured roots exist and are directories', async () => {
		const root = await temporaryDirectory();
		const libraryRoot = path.join(root, 'library');
		const worktreeRoot = path.join(root, 'worktree');
		await Promise.all([mkdir(libraryRoot), mkdir(worktreeRoot)]);
		const config = await createConfig({libraryRoot, worktreeRoot});
		await expect(assertConfiguredRootsExist(config)).resolves.toBeUndefined();

		await rm(libraryRoot, {recursive: true});
		await expect(assertConfiguredRootsExist(config)).rejects.toMatchObject({
			code: 'CONFIG_PATH_INVALID',
		});
		await mkdir(libraryRoot);
		await rm(worktreeRoot, {recursive: true});
		await writeFile(worktreeRoot, 'file');
		await expect(assertConfiguredRootsExist(config)).rejects.toThrow(/not a directory/u);
	});
});

describe('project mapping', () => {
	it.runIf(process.platform !== 'win32')(
		'rejects a literal backslash that would map to a different POSIX project',
		async () => {
			const root = await temporaryDirectory();
			const config = await createConfig({
				libraryRoot: path.join(root, 'library'),
				worktreeRoot: path.join(root, 'worktree'),
			});
			expect(() => relativeProjectPath(config, path.join(config.worktreeRoot, 'group\\project'))).toThrow(
				/cannot be represented/u,
			);
			expect(relativeProjectPath(config, path.join(config.worktreeRoot, 'group', 'project'))).toBe('group/project');
		},
	);

	async function fixture() {
		const root = await temporaryDirectory();
		const libraryRoot = path.join(root, 'library');
		const worktreeRoot = path.join(root, 'worktree');
		await Promise.all([
			mkdir(path.join(libraryRoot, 'packages', 'child'), {recursive: true}),
			mkdir(path.join(worktreeRoot, 'packages', 'child'), {recursive: true}),
			mkdir(path.join(worktreeRoot, 'other'), {recursive: true}),
		]);
		const config = await createConfig({
			libraryRoot,
			worktreeRoot,
			projects: ['.', 'packages/child'],
		});
		return {root, libraryRoot, worktreeRoot, config};
	}

	it('maps root and nested projects to matching relative library paths', async () => {
		const {config, libraryRoot, worktreeRoot} = await fixture();
		expect(projectPaths(config, '.')).toEqual({
			relativePath: '.',
			worktreePath: worktreeRoot,
			libraryPath: libraryRoot,
		});
		expect(projectPaths(config, 'packages/child')).toEqual({
			relativePath: 'packages/child',
			worktreePath: path.join(worktreeRoot, 'packages', 'child'),
			libraryPath: path.join(libraryRoot, 'packages', 'child'),
		});
		expect(relativeProjectPath(config, worktreeRoot)).toBe('.');
		expect(relativeProjectPath(config, path.join(worktreeRoot, 'packages', 'child'))).toBe('packages/child');
		expect(() => relativeProjectPath(config, path.dirname(worktreeRoot))).toThrow(ProjectError);
		expect(isRegisteredProject(config, '.')).toBe(true);
		expect(isRegisteredProject(config, 'other')).toBe(false);
		expect(getRegisteredProject(config, 'packages/child').relativePath).toBe('packages/child');
		expect(() => getRegisteredProject(config, 'other')).toThrow(
			/not registered.*repo-lib add.*repo-lib push.*repo-lib pull/u,
		);
	});

	it('provides nested boundaries so parent walks cannot enter child projects', async () => {
		const {config, libraryRoot, worktreeRoot} = await fixture();
		expect(getNestedProjects(config, '.')).toEqual([
			{
				relativePath: 'packages/child',
				worktreePath: path.join(worktreeRoot, 'packages', 'child'),
				libraryPath: path.join(libraryRoot, 'packages', 'child'),
			},
		]);
		expect(getNestedProjectBoundaries(config, '.')).toEqual({
			worktree: [path.join(worktreeRoot, 'packages', 'child')],
			library: [path.join(libraryRoot, 'packages', 'child')],
		});
		expect(getNestedProjects(config, projectPaths(config, 'packages/child'))).toEqual([]);
		expect(
			pathCrossesNestedProject(path.join(worktreeRoot, 'packages', 'child', '.env'), [
				path.join(worktreeRoot, 'packages', 'child'),
			]),
		).toBe(true);
		expect(
			pathCrossesNestedProject(path.join(worktreeRoot, 'safe.env'), [path.join(worktreeRoot, 'packages', 'child')]),
		).toBe(false);

		const parent = projectPaths(config, '.');
		expect(() =>
			assertPathInProject(path.join(worktreeRoot, 'packages', 'child', '.env'), parent, {
				nestedProjectRoots: [path.join(worktreeRoot, 'packages', 'child')],
			}),
		).toThrow(/nested registered project/u);
		expect(assertPathInProject(path.join(worktreeRoot, 'safe.env'), parent)).toBe(path.join(worktreeRoot, 'safe.env'));
		expect(
			assertPathInProject(path.join(libraryRoot, 'safe.env'), parent, {
				space: 'library',
			}),
		).toBe(path.join(libraryRoot, 'safe.env'));
		expect(() => assertPathInProject(path.join(path.dirname(worktreeRoot), 'outside'), parent)).toThrow(
			/outside project/u,
		);
		await expect(
			resolvePathInProject(path.join(worktreeRoot, 'packages', 'child', '.env'), parent, {
				nestedProjectRoots: [path.join(worktreeRoot, 'packages', 'child')],
			}),
		).rejects.toThrow(/nested registered project/u);
		await expect(
			resolvePathInProject(path.join(libraryRoot, 'safe.env'), parent, {
				space: 'library',
			}),
		).resolves.toBe(path.join(libraryRoot, 'safe.env'));
	});

	it.runIf(process.platform === 'win32')(
		'matches registration and nested boundaries without case sensitivity',
		async () => {
			const {config} = await fixture();
			config.projects = ['Packages', 'packages/child'];
			expect(isRegisteredProject(config, 'PACKAGES')).toBe(true);
			expect(getNestedProjects(config, 'Packages').map(project => project.relativePath)).toEqual(['packages/child']);
		},
	);

	it('rejects a symlink that resolves outside the project', async () => {
		const {root, config, worktreeRoot} = await fixture();
		const outside = path.join(root, 'outside');
		const link = path.join(worktreeRoot, 'outside-link');
		await mkdir(outside);
		await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');

		await expect(resolvePathInProject(path.join(link, 'secret.env'), projectPaths(config, '.'))).rejects.toMatchObject({
			code: 'PROJECT_PATH_INVALID',
		});
	});

	it('resolves only an exact registered Git root', async () => {
		const {config, worktreeRoot} = await fixture();
		const child = path.join(worktreeRoot, 'packages', 'child');

		const context = await resolveCurrentProject(config, path.join(child, 'src'), async () => child);
		expect(context.relativePath).toBe('packages/child');
		expect(context.nestedProjects).toEqual([]);

		await expect(
			resolveCurrentProject(config, path.join(worktreeRoot, 'other'), async () => path.join(worktreeRoot, 'other')),
		).rejects.toMatchObject({code: 'PROJECT_NOT_REGISTERED'});
		await expect(
			resolveCurrentProject(config, worktreeRoot, async () => path.dirname(worktreeRoot)),
		).rejects.toMatchObject({code: 'PROJECT_OUTSIDE_WORKTREE'});
	});
});
