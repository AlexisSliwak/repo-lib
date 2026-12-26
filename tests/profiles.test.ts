import {chmod, lstat, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {loadConfig, lockWorkspace, saveConfig, validateConfig} from '../src/core/config.js';
import {
	addWorkflow,
	discoverWorkflow,
	initWorkflow,
	listWorkflow,
	profileWorkflow,
	projectFilesWorkflow,
	pullWorkflow,
	pushWorkflow,
	registerWorkflow,
	type ReadReviewFile,
	type SyncReview,
} from '../src/core/workflows.js';
import {profileRoot} from '../src/core/profiles.js';
import {isProfileRequest, type ProfileRequest} from '../src/core/requests.js';
import {parseCliArguments} from '../src/core/cli-args.js';
import {createSandbox, FakeUi, git, linkDirectory, readText, type Sandbox} from './helpers.js';
import {createProjectPair, registerProjects} from './workflow-fixture.js';

function desktop(
	review: (plan: SyncReview, preview: ReadReviewFile) => Promise<boolean | string[]> = async () => true,
) {
	return Object.assign(new FakeUi({confirm: [true, true, true, true]}), {reviewSync: vi.fn(review)});
}

async function fixture(sandbox: Sandbox, name = 'project') {
	const {project, library} = await createProjectPair(sandbox, name);
	await registerProjects(sandbox, [name]);
	const options = sandbox.options(project);
	const profile = (request: ProfileRequest, ui = desktop()) => profileWorkflow(ui, request, options);
	const create = (name: string) => profile({action: 'create', name});
	const switchTo = (target: string, ui = desktop()) => profile({action: 'switch', target}, ui);
	const saved = async (name: string) => {
		const config = await loadConfig(options);
		return profileRoot(
			config,
			config.profiles!.find(item => item.name === name)!,
		);
	};
	const inspect = () => projectFilesWorkflow(new FakeUi(), options);
	const local = (name: string, content: string) => writeFile(path.join(project, name), content);
	const store = (name: string, content: string) => writeFile(path.join(library, name), content);
	const customize = (target: string) => profile({action: 'customize', target});
	await git(project, 'config', 'core.autocrlf', 'false');
	return {project, library, options, profile, create, switchTo, saved, inspect, local, store, customize};
}

it('keeps existing projects on schema one until explicit creation, persists independent environments and preserves shared files', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const original = await loadConfig(f.options);
	expect(original.schemaVersion).toBe(1);
	await f.store('.env', 'base');
	await f.store('common', 'shared');
	await f.local('.env', 'development');
	await f.local('common', 'shared');
	const cancel = desktop();
	cancel.confirm = async () => false;
	await expect(f.profile({action: 'create', name: 'First'}, cancel)).rejects.toThrow(/cancel/i);
	expect(await loadConfig(f.options)).toEqual(original);
	await expect(lstat(path.join(box.library, '.repo-lib-profiles'))).rejects.toMatchObject({code: 'ENOENT'});
	await f.create('Development');
	expect(await loadConfig(f.options)).toMatchObject({
		schemaVersion: 2,
		profiles: [{project: 'project', active: true, name: 'Development'}],
	});
	await f.customize('.env');
	expect(await readText(f.library, '.env')).toBe('base');
	expect(await readText(await f.saved('Development'), '.env')).toBe('development');
	await f.create('Production');
	expect((await f.inspect()).profile.current).toBe('Development');
	const accept = desktop(async (plan, preview) => {
		expect(plan).toMatchObject({
			create: [],
			replace: ['.env'],
			removeFromWorktree: [],
			profileChange: {label: 'Switch to Production'},
		});
		expect(await preview('.env', new AbortController().signal)).toMatchObject({
			kind: 'text',
			before: 'development',
			after: 'base',
		});
		await expect(preview('../other', new AbortController().signal)).rejects.toThrow();
		return ['.env'];
	});
	await f.switchTo('Production', accept);
	expect(accept.reviewSync).toHaveBeenCalledOnce();
	expect(await readText(f.project, '.env')).toBe('base');
	await f.local('.env', 'production');
	await f.customize('.env');
	await f.local('common', 'v2');
	const ui = desktop(async plan => {
		expect(plan.labels?.common).toContain('Shared');
		expect(plan.replace).toEqual(['common']);
		return true;
	});
	await pushWorkflow(ui, false, f.options);
	expect(await readText(f.library, 'common')).toBe('v2');
	await f.switchTo('Development');
	expect(await readText(f.project, '.env')).toBe('development');
	expect(await readText(f.project, 'common')).toBe('v2');
	await f.local('.env', 'updated dev');
	await pushWorkflow(desktop(), false, f.options);
	expect(await readText(await f.saved('Development'), '.env')).toBe('updated dev');
	expect(await readText(await f.saved('Production'), '.env')).toBe('production');
	await f.switchTo('Shared');
	expect(await readText(f.project, '.env')).toBe('base');
	await f.switchTo('Production');
	expect(await readText(f.project, '.env')).toBe('production');
	await rm(path.join(f.project, '.env'));
	await pullWorkflow(desktop(), f.options);
	expect(await readText(f.project, '.env')).toBe('production');
	expect((await f.inspect()).profile).toMatchObject({
		shared: ['.env', 'common'],
		overrides: ['.env'],
		current: 'Production',
	});
	expect(await listWorkflow(new FakeUi(), f.options)).toEqual(['.env', 'common']);
});

it('reviews profile-only removal from disk, keeps it in the library and recreates it on return without touching a different project', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	const other = await createProjectPair(box, 'other');
	await registerWorkflow(desktop(), box.options(other.project));
	await profileWorkflow(desktop(), {action: 'create', name: 'QA'}, box.options(other.project));
	await f.local('private.txt', 'private');
	await f.local('shared.txt', 'shared');
	await f.store('shared.txt', 'shared');
	await discoverWorkflow(desktop(), f.options);
	const root = await f.saved('QA');
	expect(await readText(root, 'private.txt')).toBe('private');
	await expect(readText(f.library, 'private.txt')).rejects.toMatchObject({code: 'ENOENT'});
	const ui = desktop(async (plan, preview) => {
		expect(plan.removeFromWorktree).toEqual(['private.txt']);
		expect(await preview('private.txt', new AbortController().signal)).toMatchObject({
			before: 'private',
			after: '',
			afterBytes: null,
		});
		return true;
	});
	await f.switchTo('Shared', ui);
	await expect(readText(f.project, 'private.txt')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(root, 'private.txt')).toBe('private');
	expect((await f.inspect()).files).toEqual(['shared.txt']);
	expect((await projectFilesWorkflow(new FakeUi(), box.options(other.project))).profile.current).toBe('QA');
	await f.local('private.txt', 'unrelated content');
	await expect(f.switchTo('QA')).rejects.toThrow(/unsaved/);
	expect(await readText(f.project, 'private.txt')).toBe('unrelated content');
	await rm(path.join(f.project, 'private.txt'));
	await f.switchTo('QA');
	expect(await readText(f.project, 'private.txt')).toBe('private');
});

it('previews differing saved versions before sharing or discarding a profile override', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('.env', 'qa');
	await f.store('.env', 'base');
	await f.customize('.env');
	const root = await f.saved('QA');
	const decline = desktop(async (plan, preview) => {
		expect(plan.profileChange?.explanation).toContain('every profile');
		expect(await preview('.env', new AbortController().signal)).toMatchObject({before: 'base', after: 'qa'});
		return false;
	});
	await expect(f.profile({action: 'share', target: '.env'}, decline)).rejects.toThrow(/cancel/i);
	expect(await readText(f.library, '.env')).toBe('base');
	await f.profile({action: 'share', target: '.env'});
	expect(await readText(f.library, '.env')).toBe('qa');
	await expect(readText(root, '.env')).rejects.toMatchObject({code: 'ENOENT'});
	await f.local('.env', 'different');
	await f.customize('.env');
	await f.local('.env', 'unsaved');
	for (const action of ['reset', 'share'] as const)
		await expect(f.profile({action, target: '.env'})).rejects.toThrow(/unsaved/i);
	await f.local('.env', 'different');
	const review = desktop(async (plan, preview) => {
		expect(plan.profileChange?.label).toBe('Use shared version');
		expect(await preview('.env', new AbortController().signal)).toMatchObject({before: 'different', after: 'qa'});
		return true;
	});
	await f.profile({action: 'reset', target: '.env'}, review);
	expect(await readText(f.project, '.env')).toBe('qa');
	await expect(readText(root, '.env')).rejects.toMatchObject({code: 'ENOENT'});
	await f.customize('.env');
	await f.profile({action: 'share', target: '.env'});
	expect((await f.inspect()).profile.overrides).toEqual([]);
});

it('stores explicitly selected ignored files privately and never offers known, ignored or indexed versions as discoveries', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.local('.gitignore', '*.env\n');
	await git(f.project, 'add', '.gitignore');
	await f.create('QA');
	await f.local('hidden.env', 'private');
	await f.local('known', 'v1');
	await addWorkflow(desktop(), ['hidden.env', 'known'], f.options);
	await f.local('other.env', 'never');
	await f.local('known', 'v2');
	await f.local('new', 'new');
	await f.store('tracked.txt', 'stale');
	const ui = desktop(async plan => {
		expect(plan).toMatchObject({create: ['new'], replace: [], removeFromLibrary: []});
		expect(plan.labels?.new).toContain('QA');
		return true;
	});
	await discoverWorkflow(ui, f.options);
	expect(ui.reviewSync).toHaveBeenCalledOnce();
	const root = await f.saved('QA');
	expect(await readText(root, 'known')).toBe('v1');
	expect(await readText(root, 'hidden.env')).toBe('private');
	await expect(readText(root, 'other.env')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(f.library, 'tracked.txt')).toBe('stale');
	await f.profile({action: 'share', target: 'new'});
	expect(await readText(f.library, 'new')).toBe('new');
	await expect(f.profile({action: 'reset', target: 'known'})).rejects.toThrow(/no shared/);
});

it('duplicates only independent files and keeps names independent of location through rename, archive and reactivation', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('.env', 'qa');
	await addWorkflow(desktop(), ['.env'], f.options);
	await f.store('common', 'shared');
	await f.profile({action: 'duplicate', name: 'Clone'});
	const root = await f.saved('Clone');
	expect(await readText(root, '.env')).toBe('qa');
	await expect(readText(root, 'common')).rejects.toMatchObject({code: 'ENOENT'});
	await f.profile({action: 'rename', target: 'Clone', name: 'Preview'});
	expect(await f.saved('Preview')).toBe(root);
	await expect(f.profile({action: 'archive', target: 'QA'})).rejects.toThrow(/switch/i);
	await f.profile({action: 'archive', target: 'Preview'});
	await expect(f.switchTo('Preview')).rejects.toThrow(/available/i);
	await expect(f.create('preview')).rejects.toThrow(/exists/);
	await f.profile({action: 'unarchive', target: 'Preview'});
	const ui = desktop();
	await f.switchTo('Preview', ui);
	await f.switchTo('Preview', ui);
	expect(ui.reviewSync).not.toHaveBeenCalled();
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	const cli = new FakeUi();
	await profileWorkflow(cli, {action: 'list'}, f.options);
	expect(cli.messagesOf('info')).toEqual(['  Shared', '  QA', '* Preview']);
	await f.local('.env', 'preview');
	await pushWorkflow(desktop(), false, f.options);
	expect(await readText(await f.saved('QA'), '.env')).toBe('qa');
	expect(await readText(root, '.env')).toBe('preview');
});

it.each([
	'cancel',
	'partial',
	'new local contents',
	'new saved contents',
	'stage',
	'stale profile',
	'new checkout',
	'new nested project',
	'new private file',
] as const)('does not change environments on %s while reviewing', async kind => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await mkdir(path.join(f.project, 'config'));
	await mkdir(path.join(f.library, 'config'));
	for (const file of ['a', 'config/b']) {
		await f.store(file, 'shared');
		await f.local(file, 'QA');
		await f.customize(file);
	}
	const root = await f.saved('QA');
	const ui = desktop(async (plan, preview) => {
		expect(plan.replace).toEqual(['a', 'config/b']);
		if (kind === 'cancel') return false;
		if (kind === 'partial') return ['a'];
		if (kind === 'new local contents') await f.local('config/b', 'unsaved');
		if (kind === 'new saved contents') await f.store('config/b', 'changed on disk');
		if (kind === 'stage') await git(f.project, 'add', 'config/b');
		if (kind === 'stale profile') {
			const config = await loadConfig(f.options);
			await saveConfig(
				{...config, profiles: config.profiles!.map(item => ({...item, name: 'Other'}))},
				f.options,
				config,
			);
		}
		if (kind === 'new checkout') {
			await rename(path.join(f.project, '.git'), path.join(box.root, 'oldgit'));
			await git(f.project, 'init', '-b', 'main');
		}
		if (kind === 'new nested project') await git(path.join(f.project, 'config'), 'init', '-b', 'main');
		if (kind === 'new private file') await writeFile(path.join(root, 'c'), 'new');
		if (kind !== 'new private file') await expect(preview('config/b', new AbortController().signal)).rejects.toThrow();
		return true;
	});
	await expect(f.switchTo('Shared', ui)).rejects.toThrow();
	expect(ui.reviewSync).toHaveBeenCalledOnce();
	expect((await loadConfig(f.options)).profiles?.[0]?.active).toBe(true);
	expect(await readText(f.project, 'a')).toBe('QA');
	expect(await readText(f.project, 'config/b')).toBe(kind === 'new local contents' ? 'unsaved' : 'QA');
	expect(await readText(root, 'config/b')).toBe('QA');
});

it('keeps a new workspace selection from redirecting an operation that showed another active profile', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	const selectedProject = {root: f.project, libraryRoot: box.library, worktreeRoot: box.worktree, activeProfile: ''};
	await f.local('new', 'secret');
	await expect(addWorkflow(desktop(), ['new'], {...f.options, selectedProject})).rejects.toThrow(/profile changed/);
	await expect(
		profileWorkflow(desktop(), {action: 'create', name: 'Wrong'}, {...f.options, selectedProject}),
	).rejects.toThrow(/profile changed/);
	expect((await f.inspect()).files).toEqual([]);
});

it('refuses a desktop profile switch if a name was reused for a different saved profile', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('Preview');
	await f.switchTo('Shared');
	const seen = await loadConfig(f.options);
	await f.profile({action: 'rename', target: 'Preview', name: 'Previous preview'});
	await f.create('Preview');
	await f.switchTo('Shared');
	const current = await loadConfig(f.options);
	expect(current.profiles?.find(entry => entry.name === 'Preview')?.id).not.toBe(seen.profiles?.[0]?.id);
	const selectedProject = {
		root: f.project,
		libraryRoot: box.library,
		worktreeRoot: box.worktree,
		activeProfile: '',
		profiles: seen.profiles!,
	};
	const ui = desktop();
	await expect(
		profileWorkflow(ui, {action: 'switch', target: 'Preview'}, {...f.options, selectedProject}),
	).rejects.toThrow(/profiles changed/iu);
	expect(ui.messagesOf('prompt:confirm')).toEqual([]);
	expect(await loadConfig(f.options)).toEqual(current);
});

it('treats profile storage as reserved in a root checkout, inside selections, in cleanup, and in bulk discovery', async () => {
	await using box = await createSandbox();
	const f = await fixture(box, '.');
	await f.create('QA');
	await f.local('unique', 'qa');
	await addWorkflow(desktop(), ['unique'], f.options);
	await mkdir(path.join(f.project, '.repo-lib-profiles'));
	await f.local('.repo-lib-profiles/trap', 'do not import');
	await f.local('remote-repo.txt', 'also excluded');
	const ui = desktop();
	await discoverWorkflow(ui, f.options);
	await addWorkflow(ui, ['.repo-lib-profiles', 'remote-repo.txt'], f.options);
	expect(ui.reviewSync).not.toHaveBeenCalled();
	expect((await f.inspect()).files).toEqual(['unique']);
	await f.switchTo('Shared');
	expect((await f.inspect()).files).toEqual([]);
	await git(f.project, 'add', '.repo-lib-profiles/trap');
	await pushWorkflow(desktop(), false, f.options);
	expect(await readText(await f.saved('QA'), 'unique')).toBe('qa');
});

it('names each library scope in one CLI removal decision and preserves every copy on refusal', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('config.env', 'private QA data');
	await f.store('config.env', 'private shared data');
	await f.customize('config.env');
	await f.profile({action: 'duplicate', name: 'Previous'});
	await f.profile({action: 'archive', target: 'Previous'});
	await f.store('shared.env', 'stored');
	await f.local('shared.env', 'local');
	await git(f.project, 'add', 'config.env');
	const ui = new FakeUi({confirm: [false]});
	await expect(pullWorkflow(ui, f.options)).rejects.toThrow(/cancelled/i);
	expect(ui.messagesOf('prompt:confirm')).toEqual([expect.stringMatching(/permanently remove 3 library copies/i)]);
	const preview = ui.messagesOf('warning').join('\n');
	for (const name of ['Shared', 'QA', 'Previous']) expect(preview).toContain('"config.env" · ' + name);
	expect(preview).toContain('"config.env" · Previous (archived)');
	expect(preview).toContain('"shared.env" · Shared');
	expect(await readText(f.project, 'shared.env')).toBe('local');
	expect(preview).not.toContain('private QA data');
	expect(preview).not.toContain('private shared data');
	expect(await readText(f.library, 'config.env')).toBe('private shared data');
	for (const profile of ['QA', 'Previous'])
		expect(await readText(await f.saved(profile), 'config.env')).toBe('private QA data');
	const approved = new FakeUi({confirm: [true]});
	expect((await pullWorkflow(approved, f.options)).removed.sort()).toEqual([
		'config.env',
		'config.env · Previous',
		'config.env · QA',
	]);
	expect(await readText(f.project, 'config.env')).toBe('private QA data');
	expect(await readText(f.project, 'shared.env')).toBe('stored');
});

it('reviews tracked cleanup independently for shared, active and archived profiles, keeping unchecked copies for next time', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('key', 'qa');
	await f.store('key', 'shared');
	await f.customize('key');
	await f.profile({action: 'duplicate', name: 'Old'});
	await f.profile({action: 'archive', target: 'Old'});
	await git(f.project, 'add', 'key');
	const qa = await f.saved('QA'),
		old = await f.saved('Old');
	const ui = desktop(async (plan, preview) => {
		expect(plan.create).toEqual([]);
		expect(plan.replace).toEqual([]);
		expect(plan.removeFromLibrary).toHaveLength(3);
		const entries = plan.removeFromLibrary;
		const active = entries.find(key => plan.labels?.[key] === 'key · QA')!;
		expect(await preview(active, new AbortController().signal)).toMatchObject({before: 'qa', after: ''});
		expect(await preview('key', new AbortController().signal)).toMatchObject({before: 'shared', after: ''});
		return [active];
	});
	const first = await pullWorkflow(ui, f.options);
	expect(first.removed).toEqual(['key · QA']);
	expect(first.notSelected).toEqual(['key · Shared', 'key · Old']);
	await expect(readText(qa, 'key')).rejects.toMatchObject({code: 'ENOENT'});
	expect(await readText(f.library, 'key')).toBe('shared');
	expect(await readText(old, 'key')).toBe('qa');
	expect((await pushWorkflow(desktop(), false, f.options)).removed).toEqual(['key', 'key · Old']);
	expect(await readText(f.project, 'key')).toBe('qa');
	await expect(readText(old, 'key')).rejects.toMatchObject({code: 'ENOENT'});
});

it('declines a stale tracked cleanup in an inactive profile before removing any other approved copy', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.store('x', 'shared');
	await f.local('x', 'qa');
	await f.customize('x');
	await f.profile({action: 'duplicate', name: 'Other'});
	const other = await f.saved('Other');
	await git(f.project, 'add', 'x');
	const ui = desktop(async () => {
		await writeFile(path.join(other, 'x'), 'changed');
		return true;
	});
	await expect(pushWorkflow(ui, false, f.options)).rejects.toThrow(/changed/);
	expect(await readText(f.library, 'x')).toBe('shared');
	expect(await readText(await f.saved('QA'), 'x')).toBe('qa');
});

it.each(['../secret', '../', '/etc/passwd', 'remote-repo.txt', '.git/config', '.repo-lib-profiles/data', 'missing'])(
	'refuses an injected profile file outside the listing (%s)',
	async target => {
		await using box = await createSandbox();
		const f = await fixture(box);
		await f.create('QA');
		for (const action of ['customize', 'share', 'reset'] as const)
			await expect(f.profile({action, target})).rejects.toThrow(/stored file/);
	},
);

it('does not adopt existing reserved storage, or follow a substituted profile root', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	const reserved = path.join(box.library, '.repo-lib-profiles');
	await mkdir(reserved);
	await expect(f.create('QA')).rejects.toThrow(/already exists/);
	await rm(reserved, {recursive: true});
	await f.create('QA');
	const root = await f.saved('QA');
	const other = path.join(box.root, 'elsewhere');
	await rename(root, other);
	await expect(f.inspect()).rejects.toThrow();
	await linkDirectory(other, root);
	await expect(f.inspect()).rejects.toThrow(/link|junction/);
	await expect(pullWorkflow(desktop(), f.options)).rejects.toThrow(/link|junction/);
});

it('does not follow a library root nested inside an unrelated Git checkout', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await git(box.root, 'init', '-b', 'main');
	await expect(f.create('QA')).rejects.toThrow(/inside a Git checkout/);
	await expect(f.inspect()).rejects.toThrow(/inside a Git checkout/);
});

it.runIf(process.platform !== 'win32')('preserves stricter permissions on file replacement', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('key', 'secret');
	await chmod(path.join(f.project, 'key'), 0o644);
	await addWorkflow(desktop(), ['key'], f.options);
	const stored = path.join(await f.saved('QA'), 'key');
	expect((await lstat(stored)).mode & 0o777).toBe(0o600);
	await chmod(stored, 0o640);
	await f.local('key', 'edited');
	await chmod(path.join(f.project, 'key'), 0o600);
	await pullWorkflow(desktop(), f.options);
	expect((await lstat(path.join(f.project, 'key'))).mode & 0o777).toBe(0o600);
});

it('recovers replacements, creations and removals after a failed configuration save', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.store('a', 'base');
	await f.local('a', 'private');
	await f.customize('a');
	await f.local('b', 'qa-only');
	await addWorkflow(desktop(), ['b'], f.options);
	await f.create('Other');
	await writeFile(path.join(await f.saved('Other'), 'c'), 'other-only');
	const original = await readFile(box.configPath);
	const configModule = await import('../src/core/config.js');
	const failure = vi.spyOn(configModule, 'saveConfig').mockRejectedValueOnce(new Error('read only'));
	try {
		await expect(f.switchTo('Other')).rejects.toThrow('read only');
	} finally {
		failure.mockRestore();
	}
	expect(await readFile(box.configPath)).toEqual(original);
	expect(await readText(f.project, 'a')).toBe('private');
	expect(await readText(f.project, 'b')).toBe('qa-only');
	await expect(readText(f.project, 'c')).rejects.toMatchObject({code: 'ENOENT'});
});

it('never rolls back over a new edit made after publishing a profile file', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('.env', 'private');
	await f.store('.env', 'base');
	await f.customize('.env');
	const configModule = await import('../src/core/config.js');
	const failure = vi.spyOn(configModule, 'saveConfig').mockImplementationOnce(async () => {
		await f.local('.env', 'newer edit');
		throw new Error('cannot save');
	});
	try {
		await expect(f.switchTo('Shared')).rejects.toThrow(/could not be fully undone[\s\S]*\.env/);
	} finally {
		failure.mockRestore();
	}
	expect(await readText(f.project, '.env')).toBe('newer edit');
	expect((await f.inspect()).profile.current).toBe('QA');
});

it.each([
	'',
	'  ',
	'shared',
	'ShArEd',
	'../escape',
	'.',
	'..',
	'bad:name',
	'folder\\file',
	'a\nb',
	'\u202einside',
	'x'.repeat(49),
])('rejects unsafe, ambiguous or reserved profile name %j', async name => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await expect(f.create(name)).rejects.toThrow(/profile name/i);
	expect((await loadConfig(f.options)).profiles).toBeUndefined();
});

it('normalizes display names, rejects duplicate identities and fails closed on invalid configuration', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('  Cafe\u0301  ');
	expect((await f.inspect()).profile.current).toBe('Café');
	await expect(f.create('CAFÉ')).rejects.toThrow(/exists/);
	await f.create('Next');
	const config = await loadConfig(f.options);
	const [one, two] = config.profiles!;
	for (const profiles of [
		[],
		[one, one],
		[{...one, id: '../x'}],
		[{...one, project: 'unknown'}],
		[{...one, archived: true}],
		[one, {...two, active: true}],
		[one, {...two, name: 'café'}],
		[{...one, name: ' '}],
	]) {
		expect(() => validateConfig({...config, profiles})).toThrow();
	}
	expect(() => validateConfig({...config, schemaVersion: 1})).toThrow();
	expect(isProfileRequest({action: 'unknown', target: '.env'})).toBe(false);
	expect(isProfileRequest({action: 'rename', name: 1})).toBe(false);
	expect(isProfileRequest(null)).toBe(false);
	for (const bad of [
		{action: 'switch'},
		{action: 'list', name: 'x'},
		{action: 'customize', target: 12},
		{action: 'create', target: 'x'},
		{action: 'rename', target: 'a', root: 'b'},
		[],
	])
		expect(isProfileRequest(bad)).toBe(false);
});

it('parses CLI profile operations with strict arity and literal filenames', () => {
	expect(parseCliArguments(['profile'])).toEqual({name: 'profile', request: {action: 'list'}});
	expect(parseCliArguments(['profile', 'create', 'Build A'])).toEqual({
		name: 'profile',
		request: {action: 'create', name: 'Build A'},
	});
	expect(parseCliArguments(['profile', 'rename', 'QA', 'Demo'])).toEqual({
		name: 'profile',
		request: {action: 'rename', target: 'QA', name: 'Demo'},
	});
	expect(parseCliArguments(['profile', 'customize', '--', '-file'])).toEqual({
		name: 'profile',
		request: {action: 'customize', target: '-file'},
	});
	for (const args of [
		['list', 'extra'],
		['delete', 'Prod'],
		['switch'],
		['create', ' '],
		['rename', 'old'],
		['archive', 'old', 'extra'],
		['share'],
	]) {
		expect(() => parseCliArguments(['profile', ...args])).toThrow(/profile command/);
	}
});

it('refuses a second writer, releases the lock after failure and keeps the profile registry across init', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.store('.env', 'shared');
	await f.local('.env', 'private');
	{
		await using _busy = await lockWorkspace(f.options);
		await expect(f.customize('.env')).rejects.toThrow(/still be writing/);
		await expect(pushWorkflow(desktop(), false, f.options)).rejects.toThrow(/still be writing/);
		await expect(f.create('New')).rejects.toThrow(/still be writing/);
		expect(await readText(f.library, '.env')).toBe('shared');
		expect((await f.inspect()).profile.overrides).toEqual([]);
	}
	await f.customize('.env');
	await expect(initWorkflow(new FakeUi(), f.options)).rejects.toThrow(/already configured/);
	expect((await f.inspect()).profile.current).toBe('QA');
	expect(await readText(await f.saved('QA'), '.env')).toBe('private');
});

it.each(['link', 'nested project'] as const)(
	'never substitutes a shared file for an override hidden by a %s',
	async cause => {
		await using box = await createSandbox();
		const f = await fixture(box);
		await f.create('QA');
		await mkdir(path.join(f.library, 'settings'));
		await f.store('settings/key', 'shared');
		const root = await f.saved('QA');
		const folder = path.join(root, 'settings');
		if (cause === 'link') await linkDirectory(f.library, folder);
		else {
			await mkdir(folder);
			await git(folder, 'init', '-b', 'main');
			await writeFile(path.join(folder, 'key'), 'private');
		}
		const ui = desktop();
		await expect(f.inspect()).rejects.toThrow(/cannot safely read/i);
		await expect(pullWorkflow(ui, f.options)).rejects.toThrow(/cannot safely read/i);
		await expect(f.switchTo('Shared', ui)).rejects.toThrow(/cannot safely read/i);
		expect(ui.reviewSync).not.toHaveBeenCalled();
		await expect(readText(f.project, 'settings', 'key')).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readText(f.library, 'settings', 'key')).toBe('shared');
	},
);

it('stops before a new file would conflict with a folder in another environment', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.create('Dev');
	const dev = await f.saved('Dev');
	await mkdir(path.join(dev, 'settings'));
	await writeFile(path.join(dev, 'settings', 'key'), 'dev only');
	await f.local('settings', 'qa');
	const ui = desktop();
	await expect(addWorkflow(ui, ['settings'], f.options)).rejects.toThrow(/directory/);
	await expect(discoverWorkflow(ui, f.options)).rejects.toThrow(/directory/);
	expect(ui.reviewSync).not.toHaveBeenCalled();
	await f.switchTo('Shared');
	await expect(addWorkflow(ui, ['settings'], f.options)).rejects.toThrow(/directory/);
	expect(await readText(dev, 'settings', 'key')).toBe('dev only');
	await expect(readText(f.library, 'settings')).rejects.toMatchObject({code: 'ENOENT'});
});

it('rechecks ownership if a shared file appears underneath an approved private addition', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.create('QA');
	await f.local('settings', 'qa');
	const ui = desktop(async () => {
		await f.store('settings', 'shared since review');
		return true;
	});
	await expect(discoverWorkflow(ui, f.options)).rejects.toThrow(/shared version|ownership/);
	expect(await readText(f.library, 'settings')).toBe('shared since review');
	await expect(readText(await f.saved('QA'), 'settings')).rejects.toMatchObject({code: 'ENOENT'});
});

it('keeps a reviewed addition from landing in a substituted empty library', async () => {
	await using box = await createSandbox();
	const f = await fixture(box);
	await f.local('settings', 'private');
	const ui = desktop(async () => {
		await rename(box.library, box.library + '-saved');
		await mkdir(f.library, {recursive: true});
		return true;
	});
	await expect(addWorkflow(ui, ['settings'], f.options)).rejects.toThrow(/library directory changed/);
	await expect(readText(f.library, 'settings')).rejects.toMatchObject({code: 'ENOENT'});
});
