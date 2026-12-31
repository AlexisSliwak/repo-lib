import {existsSync, writeFileSync} from 'node:fs';
import {mkdir, rename, writeFile, readFile} from 'node:fs/promises';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {afterEach, expect, it, vi} from 'vitest';
import {
	addWorkflow,
	checkProjectsWorkflow,
	discoverWorkflow,
	listWorkflow,
	profileWorkflow,
	inspectProjectWorkflow,
	inspectProjectsWorkflow,
	pullWorkflow,
	pushWorkflow,
	type WorkflowUi,
} from '../src/core/workflows.js';
import {createSandbox, FakeUi, linkDirectory, git} from './helpers.js';
import {loadConfig} from '../src/core/config.js';
import {profileRoot} from '../src/core/profiles.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

const observed = vi.hoisted(() => ({
	insensitive: '',
	mirrorAlias: '',
	parent: '',
	probes: 0,
	leaves: 0,
	afterRead: undefined as undefined | ((dir: string) => Promise<void>),
	beforeOpen: undefined as undefined | ((file: string) => Promise<void>),
	beforeStat: undefined as undefined | ((file: string) => void),
}));
vi.mock('node:fs/promises', async importOriginal => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			await observed.beforeOpen?.(String(args[0]));
			return actual.open(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			const entries = await actual.readdir(...args);
			await observed.afterRead?.(String(args[0]));
			return entries;
		},
		lstat: (...args: Parameters<typeof actual.lstat>) => {
			observed.beforeStat?.(String(args[0]));
			if (observed.mirrorAlias && args[0] === path.join(observed.mirrorAlias, 'Secret.env'))
				args[0] = path.join(observed.mirrorAlias, 'secret.env');
			if (observed.insensitive && args[0] === path.join(observed.insensitive, '.GIT'))
				args[0] = path.join(observed.insensitive, '.git');
			if (args[0] === observed.parent) observed.probes++;
			if (observed.parent && typeof args[0] === 'string' && args[0].startsWith(observed.parent + path.sep + 'file-'))
				observed.leaves++;
			return actual.lstat(...args);
		},
	};
});
afterEach(() => {
	observed.mirrorAlias = '';
	observed.insensitive = '';
	observed.parent = '';
	observed.probes = 0;
	observed.leaves = 0;
	observed.beforeOpen = undefined;
	observed.beforeStat = undefined;
	observed.afterRead = undefined;
});

it.each(['list', 'browse', 'add', 'discover', 'refresh', 'restore'])(
	'%s shares concurrent parent checks but rechecks the next operation',
	async action => {
		await using box = await createSandbox();
		const {project, library} = await createProjectPair(box);
		await registerProjects(box, ['project']);
		const relative = path.join('settings', 'dev');
		const files = Array.from({length: 96}, (_, i) => 'file-' + i);
		for (const root of [project, library]) {
			const parent = path.join(root, relative);
			await mkdir(parent, {recursive: true});
			await Promise.all(files.map(file => writeFile(path.join(parent, file), 'fixture')));
		}
		observed.parent = path.join(project, relative);
		const run = async () => {
			const ui = new FakeUi({confirm: [true]});
			const options = box.options(project);
			if (action === 'list') return listWorkflow(ui, options);
			if (action === 'browse') return (await inspectProjectWorkflow(ui, options)).rows.map(row => row.condition);
			if (action === 'add')
				return (
					await addWorkflow(
						ui,
						files.map(file => path.join(relative, file)),
						options,
					)
				).copied;
			if (action === 'discover') return (await discoverWorkflow(ui, options)).copied;
			return (action === 'refresh' ? await pushWorkflow(ui, false, options) : await pullWorkflow(ui, options)).copied;
		};
		const result = await run();
		expect(result.length).toBe(action === 'list' || action === 'browse' ? files.length : 0);
		expect(observed.probes).toBeGreaterThan(0);
		expect(observed.probes).toBeLessThan(files.length / 2);
		// File classification already has the metadata needed for comparison.
		// Browsing checks each path again after reading, before returning its status.
		if (action === 'browse') expect(observed.leaves).toBe(2 * files.length);
		if (action === 'add') expect(observed.leaves).toBeLessThanOrEqual(2 * files.length);
		if (action === 'refresh' || action === 'restore') expect(observed.leaves).toBe(files.length);
		await rename(observed.parent, path.join(project, 'moved'));
		await linkDirectory(path.join(project, 'moved'), observed.parent);
		if (action === 'browse') expect((await run()).every(value => value === 'blocked')).toBe(true);
		else if (action === 'discover') {
			// Discovery omits the linked folder and can offer the moved files separately.
			const review: WorkflowUi = new FakeUi();
			const offered: string[] = [];
			review.reviewSync = async plan => {
				offered.push(...plan.create);
				return false;
			};
			await expect(discoverWorkflow(review, box.options(project))).rejects.toThrow(/cancelled/u);
			expect(offered).toEqual(files.map(file => 'moved/' + file).sort());
		} else await expect(run()).rejects.toThrow(/links and junctions/u);
	},
);

it('discovers real files beside junctions without offering external paths or reporting ignored links', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const outside = path.join(box.root, 'external');
	await mkdir(outside);
	await writeFile(path.join(outside, 'outside.env'), 'external');
	await writeFile(path.join(project, '.gitignore'), 'ignored-link\n');
	await git(project, 'add', '.gitignore');
	for (const name of ['link', 'ignored-link']) await linkDirectory(outside, path.join(project, name));
	await writeFile(path.join(project, 'local.env'), 'local');
	const ui: WorkflowUi = new FakeUi();
	ui.reviewSync = async plan => {
		expect(plan.create).toEqual(['local.env']);
		return true;
	};
	const result = await discoverWorkflow(ui, box.options(project));
	expect(result).toMatchObject({copied: ['local.env'], skipped: ['link (link)'], removed: []});
	expect(await readFile(path.join(library, 'local.env'), 'utf8')).toBe('local');
	await expect(readFile(path.join(library, 'link', 'outside.env'))).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readFile(path.join(outside, 'outside.env'), 'utf8')).toBe('external');
});

it('stops at a missing local folder and checks it again before the next refresh', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const saved = path.join(library, 'settings');
	await mkdir(saved);
	await writeFile(path.join(saved, 'file-dev'), 'stored');
	observed.parent = path.join(project, 'settings');
	const refresh = () => pushWorkflow(new FakeUi({confirm: [true, true]}), false, box.options(project));
	expect((await refresh()).copied).toEqual([]);
	expect(observed.probes).toBeGreaterThan(0);
	expect(observed.leaves).toBe(0);
	await mkdir(observed.parent);
	await writeFile(path.join(observed.parent, 'file-dev'), 'new');
	expect((await refresh()).copied).toEqual(['settings/file-dev']);
	expect(await readFile(path.join(saved, 'file-dev'), 'utf8')).toBe('new');
});

it('keeps deeply blocked payload on refresh and refuses to restore through the blocking file', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const saved = path.join(library, 'settings', 'profiles', 'dev');
	await mkdir(path.dirname(saved), {recursive: true});
	await writeFile(saved, 'stored');
	await writeFile(path.join(project, 'settings'), 'local');
	await writeFile(path.join(project, 'tracked'), 'in Git');
	await git(project, 'add', 'tracked');
	await writeFile(path.join(library, 'tracked'), 'stale');
	const options = box.options(project);
	const result = await pushWorkflow(new FakeUi({confirm: [true, true]}), false, options);
	expect(result.removed).toEqual(['tracked']);
	expect(result.copied).toEqual([]);
	await expect(pullWorkflow(new FakeUi({confirm: [true]}), options)).rejects.toThrow(/non-directory/u);
	expect(await readFile(saved, 'utf8')).toBe('stored');
	expect(await readFile(path.join(project, 'settings'), 'utf8')).toBe('local');
});

it('checks unchanged profile files in batches and detects later worktree edits', async () => {
	await using box = await createSandbox();
	const {project} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	const ui = new FakeUi({confirm: [true, true]});
	for (const name of ['One', 'Two']) await profileWorkflow(ui, {action: 'create', name}, options);
	const config = await loadConfig(options);
	const files = Array.from({length: 48}, (_, i) => 'file-' + i);
	for (const folder of [project, ...config.profiles!.map(p => profileRoot(config, p))]) {
		const parent = path.join(folder, 'settings');
		await mkdir(parent);
		await Promise.all(files.map(file => writeFile(path.join(parent, file), file)));
	}
	observed.parent = path.join(project, 'settings');
	await profileWorkflow(ui, {action: 'switch', target: 'Two'}, options);
	expect(observed.probes).toBeGreaterThan(0);
	expect(observed.probes).toBeLessThan(files.length * 2);
	await writeFile(path.join(observed.parent, 'file-7'), 'keep my changes');
	await expect(profileWorkflow(ui, {action: 'switch', target: 'One'}, options)).rejects.toThrow(
		/unsaved[\s\S]+file-7/u,
	);
	expect(await readFile(path.join(observed.parent, 'file-7'), 'utf8')).toBe('keep my changes');
	expect((await loadConfig(options)).profiles?.find(p => p.active)?.name).toBe('Two');
});

it('checks several projects with one index per checkout, isolates unavailable roots and preserves order', async () => {
	await using box = await createSandbox();
	const first = await createProjectPair(box, 'one');
	const second = await createProjectPair(box, 'two');
	const expected = await registerProjects(box, ['one', 'missing', 'two']);
	const head = await git(first.project, 'rev-parse', 'HEAD');
	await git(first.project, 'update-index', '--add', '--cacheinfo', '160000,' + head + ',child');
	await mkdir(path.join(first.library, 'child'));
	await writeFile(path.join(first.library, 'child', 'hidden'), 'uninitialized submodule');
	await writeFile(path.join(first.library, 'tracked.txt'), 'old');
	await writeFile(path.join(second.library, '.env'), 'local data');
	const results: unknown[] = [];
	await checkProjectsWorkflow(
		new FakeUi(),
		expected,
		(id, result) => {
			results.push([id, result?.rows.map(row => [row.file, row.condition])]);
		},
		box,
	);
	expect(results).toEqual([
		['missing', undefined],
		['one', [['tracked.txt', 'tracked']]],
		['two', [['.env', 'missing']]],
	]);
	expect(JSON.stringify(results)).not.toContain('local data');
});

it('lets one busy checkout use idle comparison slots while keeping workspace results ordered', async () => {
	await using box = await createSandbox();
	const {library, project} = await createProjectPair(box);
	await registerProjects(box, ['absent', 'project']);
	const files = Array.from({length: 9}, (_, i) => 'private-' + i);
	for (const root of [library, project]) {
		await Promise.all(files.map(file => writeFile(path.join(root, file), file)));
	}
	let running = 0;
	let peak = 0;
	observed.beforeOpen = async file => {
		if (path.dirname(file) !== library) return;
		peak = Math.max(peak, ++running);
		await setImmediate();
		running--;
	};
	const results = await inspectProjectsWorkflow(new FakeUi(), box);
	expect(results.map(item => item.project)).toEqual(['absent', 'project']);
	expect(results[0]?.result).toBeUndefined();
	expect(results[1]?.result?.rows.map(row => [row.file, row.condition])).toEqual(files.map(file => [file, 'same']));
	expect(peak).toBe(4);
	expect(running).toBe(0);
});

it('stops a project check on cancellation and never sends later results to another workspace', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const expected = await registerProjects(
		box,
		Array.from({length: 8}, (_, i) => 'project-' + i),
	);
	const controller = new AbortController();
	const names: string[] = [];
	await expect(
		checkProjectsWorkflow(
			new FakeUi({signal: controller.signal}),
			expected,
			id => {
				names.push(id);
				controller.abort(new Error('Stopped checking'));
			},
			box,
		),
	).rejects.toThrow('Stopped checking');
	expect(names).toEqual(['project-0']);
	await expect(
		checkProjectsWorkflow(new FakeUi(), {...expected, libraryRoot: box.worktree}, id => names.push(id), box),
	).rejects.toThrow(/workspace changed/u);
	expect(names).toEqual(['project-0']);
});

it('discards the entire buffered status report when its last checkout changes the registry', async () => {
	await using box = await createSandbox();
	const {library} = await createProjectPair(box, 'last');
	const config = await registerProjects(box, ['absent', 'last']);
	await writeFile(path.join(library, 'private-filename'), 'synthetic');
	observed.afterRead = async dir => {
		if (dir !== library) return;
		observed.afterRead = undefined;
		await writeFile(box.configPath, JSON.stringify({...config, projects: ['other']}));
	};
	const ui = new FakeUi();
	await expect(inspectProjectsWorkflow(ui, box)).rejects.toThrow(/workspace changed/);
	expect(JSON.stringify(ui.messages)).not.toContain('private-filename');
});

it('does not publish a just-read batch after a workspace change', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const expected = await registerProjects(
		box,
		Array.from({length: 8}, (_, i) => 'project-' + i),
	);
	const names: string[] = [];
	await expect(
		checkProjectsWorkflow(
			new FakeUi(),
			expected,
			id => {
				names.push(id);
				writeFileSync(box.configPath, JSON.stringify({...expected, projects: []}));
			},
			box,
		),
	).rejects.toThrow(/workspace changed/u);
	expect(names).not.toContain('project-7');
});

it('checks only the requested projects in request order without registering or refreshing the others', async () => {
	await using box = await createSandbox();
	const skipped = await createProjectPair(box, 'one');
	const {library} = await createProjectPair(box, 'two');
	await writeFile(path.join(library, '.env'), 'local only');
	const expected = await registerProjects(box, ['one', 'two', 'missing']);
	const original = await readFile(box.configPath);
	const results: unknown[] = [];
	observed.parent = skipped.project;
	await checkProjectsWorkflow(
		new FakeUi(),
		expected,
		(id, result) => results.push([id, result?.rows.map(row => row.file)]),
		{
			configPath: box.configPath,
			selection: ['two', 'missing'],
		},
	);
	expect(results).toEqual([
		['two', ['.env']],
		['missing', undefined],
	]);
	expect(observed.probes).toBe(0);
	expect(await readFile(box.configPath)).toEqual(original);
	expect(await readFile(path.join(library, '.env'), 'utf8')).toBe('local only');
});

it('rejects unknown, duplicate and stale project selections before returning any results', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const expected = await registerProjects(box, ['one', 'two']);
	const checked = vi.fn();
	const check = (selection: string[]) =>
		checkProjectsWorkflow(new FakeUi(), expected, checked, {configPath: box.configPath, selection});
	await check([]);
	for (const invalid of ['two', 'three', '../other'])
		await expect(check(['two', invalid])).rejects.toThrow(/workspace changed/u);
	await writeFile(box.configPath, JSON.stringify({...expected, projects: ['two']}));
	await expect(check(['two'])).rejects.toThrow(/workspace changed/u);
	expect(checked).not.toHaveBeenCalled();
});

it.each(['list', 'profile list', 'no-op switch'])(
	'does not print a stale %s after an external profile change',
	async action => {
		await using box = await createSandbox();
		const {project, library} = await createProjectPair(box);
		await registerProjects(box, ['project']);
		const options = box.options(project);
		await profileWorkflow(new FakeUi({confirm: [true]}), {action: 'create', name: 'PrivateProfile'}, options);
		const config = await loadConfig(options);
		await writeFile(path.join(library, 'private-filename'), 'synthetic');
		const ui = new FakeUi();
		const changed = JSON.stringify({...config, profiles: config.profiles!.map(item => ({...item, active: false}))});
		if (action === 'list') {
			observed.afterRead = async dir => {
				if (dir !== library) return;
				observed.afterRead = undefined;
				await writeFile(box.configPath, changed);
			};
		} else {
			// Metadata commands check the active storage root without reading its contents.
			const root = profileRoot(config, config.profiles![0]!);
			observed.beforeStat = file => {
				if (file !== root) return;
				observed.beforeStat = undefined;
				writeFileSync(box.configPath, changed);
			};
		}
		await expect(
			action === 'list'
				? listWorkflow(ui, options)
				: profileWorkflow(
						ui,
						action === 'profile list' ? {action: 'list'} : {action: 'switch', target: 'PrivateProfile'},
						options,
					),
		).rejects.toThrow(/profiles changed/);
		expect(await readFile(box.configPath, 'utf8')).toBe(changed);
		expect(JSON.stringify(ui.messages)).not.toMatch(/private-filename|PrivateProfile/);
	},
);

it('rejects missing active storage even when a profile command would leave every file alone', async () => {
	await using box = await createSandbox();
	const {project} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	await profileWorkflow(new FakeUi({confirm: [true]}), {action: 'create', name: 'A'}, options);
	const config = await loadConfig(box);
	const current = profileRoot(config, config.profiles![0]!);
	await rename(current, current + '-gone');
	const ui = new FakeUi();
	await expect(profileWorkflow(ui, {action: 'list'}, options)).rejects.toThrow(/missing|does not exist|unavailable/iu);
	await expect(profileWorkflow(ui, {action: 'switch', target: 'A'}, options)).rejects.toThrow(
		/missing|does not exist|unavailable/iu,
	);
	expect(ui.messages).toEqual([]);
});

it('keeps profile metadata local and reads the shared tree once per switch stage', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	const ui = new FakeUi({confirm: Array<boolean>(10).fill(true)});
	const reads: string[] = [];
	observed.afterRead = async dir => {
		if (dir.startsWith(box.library)) reads.push(dir);
	};
	await profileWorkflow(ui, {action: 'create', name: 'A'}, options);
	await profileWorkflow(ui, {action: 'create', name: 'B'}, options);
	await profileWorkflow(ui, {action: 'rename', target: 'B', name: 'C'}, options);
	await profileWorkflow(ui, {action: 'archive', target: 'C'}, options);
	await profileWorkflow(ui, {action: 'unarchive', target: 'C'}, options);
	await profileWorkflow(ui, {action: 'list'}, options);
	await profileWorkflow(ui, {action: 'switch', target: 'A'}, options);
	expect(reads).toEqual([]);
	const config = await loadConfig(box);
	const current = profileRoot(
		config,
		config.profiles!.find(profile => profile.active)!,
	);
	const other = profileRoot(
		config,
		config.profiles!.find(profile => !profile.active)!,
	);
	await writeFile(path.join(current, 'settings'), 'first');
	await writeFile(path.join(other, 'settings'), 'second');
	await writeFile(path.join(project, 'settings'), 'first');
	await profileWorkflow(ui, {action: 'switch', target: 'C'}, options);
	expect(await readFile(path.join(project, 'settings'), 'utf8')).toBe('second');
	for (const root of [library, current, other]) expect(reads.filter(dir => dir === root)).toHaveLength(3);
	const stale = new FakeUi();
	stale.confirm = async () => {
		await writeFile(path.join(library, 'appeared'), 'new');
		return true;
	};
	await expect(profileWorkflow(stale, {action: 'switch', target: 'A'}, options)).rejects.toThrow(/files changed/);
	expect(await readFile(path.join(project, 'settings'), 'utf8')).toBe('second');
	expect((await loadConfig(box)).profiles?.find(profile => profile.active)?.name).toBe('C');
});

it('protects staged paths and their descendants on a case-insensitive checkout even with Git ignorecase disabled', async () => {
	await using box = await createSandbox();
	const {project, library} = await createProjectPair(box);
	await registerProjects(box, ['project']);
	const options = box.options(project);
	const hash = await git(project, 'rev-parse', 'HEAD:tracked.txt');
	await git(project, 'config', 'core.ignorecase', 'false');
	await git(project, 'update-index', '--add', '--cacheinfo', '100644,' + hash + ',Secret.env');
	await writeFile(path.join(project, 'secret.env'), 'staged');
	observed.insensitive = project;
	const added = await addWorkflow(new FakeUi(), ['secret.env'], options);
	expect(added.copied).toEqual([]);
	expect(added.skipped).toContain('secret.env (tracked)');
	await writeFile(path.join(library, 'secret.env'), 'saved');
	const checked = await inspectProjectWorkflow(new FakeUi(), options);
	expect(checked.rows).toEqual([{file: 'secret.env', condition: 'tracked'}]);
	// Only a library that aliases the indexed spelling can offer this copy for cleanup.
	const aliases = existsSync(path.join(library, 'Secret.env'));
	for (const direction of ['push', 'pull']) {
		if (direction === 'pull') await writeFile(path.join(library, 'secret.env'), 'saved');
		const ui = new FakeUi({confirm: [true, true]});
		const result = direction === 'push' ? await pushWorkflow(ui, false, options) : await pullWorkflow(ui, options);
		expect(result.copied).toEqual([]);
		expect(result.removed).toEqual(aliases ? ['Secret.env'] : []);
		const prompts = ui.messagesOf('prompt:confirm');
		// Local-only push asks before proceeding. Both directions review each cleanup separately.
		expect(prompts).toHaveLength(Number(direction === 'push') + Number(aliases));
		if (aliases) {
			expect(prompts.at(-1)).toContain('Permanently remove 1 library copy');
			await expect(readFile(path.join(library, 'secret.env'))).rejects.toMatchObject({code: 'ENOENT'});
		} else expect(await readFile(path.join(library, 'secret.env'), 'utf8')).toBe('saved');
		expect(await readFile(path.join(project, 'secret.env'), 'utf8')).toBe('staged');
	}
	const head = await git(project, 'rev-parse', 'HEAD');
	await git(project, 'update-index', '--add', '--cacheinfo', '160000,' + head + ',Vendor');
	await mkdir(path.join(project, 'vendor'));
	await writeFile(path.join(project, 'vendor', 'child.env'), 'child');
	expect((await addWorkflow(new FakeUi(), ['vendor/child.env'], options)).copied).toEqual([]);
});

it.runIf(process.platform === 'linux')(
	'preserves both copies if only the library aliases an indexed spelling',
	async () => {
		await using box = await createSandbox();
		const {project, library} = await createProjectPair(box);
		await registerProjects(box, ['project']);
		await writeFile(path.join(project, 'Secret.env'), 'staged');
		await git(project, 'add', 'Secret.env');
		await writeFile(path.join(project, 'secret.env'), 'private edit');
		await writeFile(path.join(library, 'secret.env'), 'private previous');
		observed.mirrorAlias = library;
		const ui = new FakeUi({confirm: [true, true]});
		await expect(pushWorkflow(ui, false, box.options(project))).rejects.toThrow(/path spellings disagree/);
		expect(await readFile(path.join(library, 'secret.env'), 'utf8')).toBe('private previous');
		expect(await readFile(path.join(project, 'secret.env'), 'utf8')).toBe('private edit');
		expect(await readFile(path.join(project, 'Secret.env'), 'utf8')).toBe('staged');
	},
);

it('keeps other project checks moving behind a slow checkout and still reports in request order', async () => {
	await using box = await createSandbox();
	const projects = Array.from({length: 7}, (_, i) => 'project-' + i);
	for (const name of projects) {
		await createProjectPair(box, name);
		await writeFile(path.join(box.library, name, '.env'), 'saved');
	}
	const expected = await registerProjects(box, projects);
	const scanned: string[] = [];
	const names: string[] = [];
	let release!: () => void;
	const others = new Promise<void>(resolve => (release = resolve));
	observed.afterRead = async directory => {
		const name = path.relative(box.library, directory);
		if (!projects.includes(name) || scanned.includes(name)) return;
		scanned.push(name);
		if (scanned.length === projects.length) release();
		if (name !== projects[0]) return;
		// This checkout finishes only after every later one has started.
		await others;
		expect(names).toEqual([]);
	};
	await checkProjectsWorkflow(new FakeUi(), expected, id => names.push(id), box);
	expect(names).toEqual(projects);
});
