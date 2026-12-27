import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {
	activeConfig,
	assertWorkspaceIsolation,
	createConfig,
	loadConfig,
	loadConfigFile,
	normalizeProjectRelativePath,
	protectedWorkspaceRoots,
	saveConfig,
	saveWorkspaceRegistry,
	validateConfig,
	validateWorkspaceRegistry,
	withWorkspace,
	workspaceRegistry,
	workspaceSummary,
	type RepoLibConfig,
	type VaultBinding,
} from '../src/core/config.js';
import {collectSelectedFiles, walkRegularFiles} from '../src/core/filesystem.js';
import {isReservedPayloadPath} from '../src/core/path-policy.js';
import {createSandbox, linkDirectory, type Sandbox} from './helpers.js';

const vault: VaultBinding = {id: 'ab'.repeat(16), member: 'cd'.repeat(16)};
const peer = {...vault, member: '01'.repeat(16)};

function workspace(box: Sandbox): RepoLibConfig {
	return {schemaVersion: 1, worktreeRoot: box.worktree, libraryRoot: box.library, projects: ['app'], vault};
}

function shared(box: Sandbox) {
	const first = workspace(box);
	return withWorkspace(first, 'Second', {...first, worktreeRoot: path.join(box.root, 'other'), vault: peer});
}

it.each(['direct', 'initialize', 'registry'])(
	'gates even a single encrypted workspace from old readers (%s)',
	async mode => {
		await using box = await createSandbox();
		const expected = workspace(box);
		const config = await createConfig(expected);
		expect(config).toEqual(expected);
		await mkdir(path.join(box.library, '.repo-lib-vault'), {recursive: true});
		if (mode === 'registry') await saveWorkspaceRegistry(workspaceRegistry(config), box, null);
		else await saveConfig(config, box, mode === 'initialize' ? null : undefined);
		const file = await loadConfigFile(box);
		expect(file).toEqual({
			format: 'repo-lib-vaults-1',
			active: 'Default',
			workspaces: [{name: 'Default', archived: false, config: expected}],
		});
		expect(await loadConfig(box)).toEqual(expected);
		expect(workspaceSummary(file)).toMatchObject([{vault, active: true, projectCount: 1}]);
		await expect(saveConfig(config, box, null)).rejects.toThrow(/existing configuration/i);
		await expect(saveWorkspaceRegistry(workspaceRegistry(config), box, null)).rejects.toThrow(
			/existing configuration/i,
		);
	},
);

it('keeps the vault format when the only encrypted workspace is offline, inactive and archived', async () => {
	await using box = await createSandbox();
	const encrypted = workspace(box);
	const plain = await createConfig({
		worktreeRoot: path.join(box.root, 'available'),
		libraryRoot: path.join(box.root, 'plain'),
	});
	await mkdir(plain.worktreeRoot);
	await mkdir(plain.libraryRoot);
	const file = withWorkspace(encrypted, 'Available', plain);
	await saveWorkspaceRegistry({...file, active: 'Default'}, box, null);
	const before = await loadConfigFile(box);
	await saveWorkspaceRegistry(file, box, before);
	const archived = workspaceRegistry(await loadConfigFile(box));
	archived.workspaces[0]!.archived = true;
	await saveWorkspaceRegistry(archived, box, file);
	expect(await loadConfig(box)).toEqual(plain);
	await saveConfig({...plain, projects: ['app']}, box, plain);
	const saved = workspaceRegistry(await loadConfigFile(box));
	expect(saved.format).toBe('repo-lib-vaults-1');
	expect(saved.workspaces[0]).toEqual({name: 'Default', archived: true, config: encrypted});
	expect(workspaceSummary(saved)[1]).not.toHaveProperty('vault');
	await expect(saveWorkspaceRegistry(workspaceRegistry(activeConfig(saved)), box, saved)).rejects.toThrow(/vault/i);
	expect(await loadConfigFile(box)).toEqual(saved);
});

it('rejects a changed single member even when roots and project names still match', async () => {
	await using box = await createSandbox();
	const original = await saveConfig(workspace(box), box, null);
	const before = await loadConfigFile(box);
	const replacement = workspaceRegistry({...original, vault: peer});
	await writeFile(box.configPath, JSON.stringify(replacement));
	for (const previous of [undefined, original, before])
		await expect(saveConfig({...original, projects: ['new']}, box, previous)).rejects.toThrow();
	expect(await loadConfigFile(box)).toEqual(replacement);
});

it('keeps member projects and profile upgrades independent, including inactive and archived pairs', async () => {
	await using box = await createSandbox();
	const registry = shared(box);
	const archived = await createConfig({
		worktreeRoot: path.join(box.root, 'archive'),
		libraryRoot: path.join(box.root, 'offline'),
	});
	registry.workspaces.push({name: 'Archive', archived: true, config: archived});
	await saveWorkspaceRegistry(registry, box, null);
	const before = await loadConfig(box);
	const profile = {
		project: 'app',
		name: 'Local',
		id: '12345678-0000-0000-0000-000000000001',
		archived: false,
		active: true,
	};
	const updated = await saveConfig({...before, profiles: [profile]}, box, before);
	expect(updated).toEqual({...before, schemaVersion: 2, profiles: [profile]});
	const privateProfile = {...profile, key: 'private'};
	await expect(saveConfig({...updated, profiles: [privateProfile]}, box, updated)).rejects.toThrow(/profile/i);
	const file = workspaceRegistry(await loadConfigFile(box));
	expect(file.workspaces.map(item => item.config)).toEqual([workspace(box), updated, archived]);
	expect(workspaceSummary(file).map(item => item.vault)).toEqual([vault, peer, undefined]);
	expect(await protectedWorkspaceRoots(file, true)).toEqual([box.library, archived.libraryRoot]);
	await saveWorkspaceRegistry({...file, active: 'Default'}, box, file);
	expect(await loadConfig(box)).toEqual(workspace(box));
	await saveConfig({...workspace(box), projects: ['another']}, box);
	const saved = workspaceRegistry(await loadConfigFile(box));
	expect(saved.workspaces.slice(1)).toEqual(file.workspaces.slice(1));
	expect(activeConfig(saved)).toEqual({...workspace(box), projects: ['another']});
});

it('upgrades the outer format for a new vault or a reviewed migration and checks the whole prior registry', async () => {
	await using box = await createSandbox();
	const plain = await saveConfig({worktreeRoot: box.worktree, libraryRoot: path.join(box.root, 'old')}, box);
	const other = {...workspace(box), worktreeRoot: path.join(box.root, 'other'), vault: peer};
	const added = withWorkspace(plain, 'Other', other);
	expect(added.format).toBe('repo-lib-vaults-1');
	await saveWorkspaceRegistry(added, box, plain);
	const next = withWorkspace(workspace(box), 'Other', other);
	await saveWorkspaceRegistry(next, box, added);
	await expect(saveConfig({...other, projects: []}, box, added)).rejects.toThrow(/changed/i);
	await expect(saveWorkspaceRegistry({...added, active: 'Default'}, box, added)).rejects.toThrow(/changed/i);
	expect(await loadConfigFile(box)).toEqual(next);
});

it.each(['config', 'lock'])('rechecks the old plaintext root when migration could expose the %s', async target => {
	await using box = await createSandbox();
	const old = path.join(box.root, 'old');
	await mkdir(old);
	const previous = await saveConfig({worktreeRoot: box.worktree, libraryRoot: old}, box);
	const redirected = target === 'config' ? path.dirname(box.configPath) : box.configPath + '.sync-lock';
	if (target === 'lock') await mkdir(redirected);
	await rename(old, old + '-moved');
	await linkDirectory(redirected, old);
	await expect(saveWorkspaceRegistry(workspaceRegistry(workspace(box)), box, previous)).rejects.toMatchObject({
		code: 'CONFIG_PATH_INVALID',
	});
	expect(await loadConfigFile(box)).toEqual(previous);
});

it('refuses a vault migration that would discard an archived plaintext workspace', async () => {
	await using box = await createSandbox();
	const active = await createConfig({worktreeRoot: box.worktree, libraryRoot: path.join(box.root, 'old')});
	const archived = await createConfig({
		worktreeRoot: path.join(box.root, 'offline'),
		libraryRoot: path.join(box.root, 'archive'),
	});
	const previous = withWorkspace(archived, 'Active', active);
	previous.workspaces[0]!.archived = true;
	await saveWorkspaceRegistry(previous, box, null);
	await expect(saveWorkspaceRegistry(workspaceRegistry(workspace(box)), box, previous)).rejects.toThrow();
	expect(await loadConfigFile(box)).toEqual(previous);
});

it('rejects bare vault configs, mismatched formats and foreign fields without overwriting the file', async () => {
	await using box = await createSandbox();
	const encrypted = workspace(box);
	const plain = await createConfig({worktreeRoot: box.worktree, libraryRoot: box.library});
	const registry = workspaceRegistry(encrypted);
	const withSecret = {...encrypted, secret: 'private'};
	const withPassphrase = {...encrypted, vault: {...vault, passphrase: 'private'}};
	const extra = {
		...plain,
		worktreeRoot: path.join(box.root, 'other'),
		libraryRoot: path.join(box.root, 'other-library'),
		secret: 'private',
	};
	await mkdir(path.dirname(box.configPath));
	for (const malformed of [
		encrypted,
		{...registry, format: 'repo-lib-workspaces-1'},
		{...workspaceRegistry(plain), format: 'repo-lib-vaults-1'},
		{...registry, key: 'private'},
		workspaceRegistry(withPassphrase),
		workspaceRegistry(withSecret),
		withWorkspace(encrypted, 'Plain', extra),
	]) {
		const raw = JSON.stringify(malformed);
		await writeFile(box.configPath, raw);
		await expect(loadConfigFile(box)).rejects.toMatchObject({code: 'CONFIG_INVALID'});
		await expect(saveConfig(plain, box)).rejects.toThrow();
		if (malformed === encrypted)
			await expect(saveWorkspaceRegistry(registry, box, encrypted)).rejects.toThrow(/vault/i);
		expect(await readFile(box.configPath, 'utf8')).toBe(raw);
	}
});

it('never repairs a damaged vault registry as a bare plaintext workspace', async () => {
	await using box = await createSandbox();
	const raw = Buffer.from(JSON.stringify(shared(box)));
	raw[raw.indexOf('"app"') + 1] = 0xff;
	await mkdir(path.dirname(box.configPath));
	await writeFile(box.configPath, raw);
	await expect(loadConfigFile(box)).rejects.toThrow(/UTF-8/i);
	await expect(saveConfig({libraryRoot: box.library, worktreeRoot: box.worktree}, box)).rejects.toThrow();
	expect(await readFile(box.configPath)).toEqual(raw);
});

it('validates both complete lowercase IDs and rejects secret fields even on an archive', async () => {
	await using box = await createSandbox();
	const file = shared(box);
	const entry = file.workspaces[0]!;
	for (const invalid of [
		null,
		false,
		{},
		[],
		{...vault, secret: 'private'},
		...['id', 'member'].flatMap(key =>
			[undefined, 123, 'ab'.repeat(15), 'a'.repeat(33), 'g'.repeat(32), 'A'.repeat(32), vault.id + '\n'].map(value => ({
				...vault,
				[key]: value,
			})),
		),
	]) {
		const config = {...entry.config, vault: invalid};
		expect(() => validateConfig(config)).toThrow(/vault/i);
		expect(() =>
			validateWorkspaceRegistry({...file, workspaces: [{...entry, archived: true, config}, file.workspaces[1]]}),
		).toThrow(/vault/i);
	}
});

it('refuses to remove or retarget an existing encrypted binding through ordinary config saves', async () => {
	await using box = await createSandbox();
	const file = shared(box);
	await saveWorkspaceRegistry(file, box, null);
	const current = activeConfig(file);
	const plain = await createConfig({worktreeRoot: current.worktreeRoot, libraryRoot: current.libraryRoot});
	for (const changed of [
		plain,
		{...current, vault: {...peer, member: 'be'.repeat(16)}},
		{...current, libraryRoot: path.join(box.root, 'different')},
		{...current, worktreeRoot: path.join(box.root, 'different')},
	]) {
		for (const previous of [undefined, current, file])
			await expect(saveConfig(changed, box, previous)).rejects.toThrow();
	}
	await expect(saveWorkspaceRegistry(workspaceRegistry(plain), box, file)).rejects.toThrow();
	expect(await loadConfigFile(box)).toEqual(file);
});

it('allows only identical vault roots with distinct members, even if the first pair is archived', async () => {
	await using box = await createSandbox();
	const file = shared(box);
	file.workspaces[0]!.archived = true;
	validateWorkspaceRegistry(file);
	await assertWorkspaceIsolation(file, box);
	const current = activeConfig(file);
	const other = {...peer, id: '02'.repeat(16)};
	const plain = await createConfig({worktreeRoot: current.worktreeRoot, libraryRoot: box.library});
	expect(() => validateWorkspaceRegistry(withWorkspace(workspace(box), 'Plain', plain))).toThrow(/overlap/i);
	for (const changes of [
		{vault},
		{vault: other},
		{vault: undefined},
		{libraryRoot: path.join(box.root, 'other-library')},
		{libraryRoot: path.join(box.library, 'child'), vault: other},
		{libraryRoot: box.worktree, vault: other},
		{worktreeRoot: box.worktree},
		{worktreeRoot: path.join(box.worktree, 'child')},
		{worktreeRoot: path.join(box.library, 'child')},
	]) {
		const second = {...file.workspaces[1], config: {...current, ...changes}};
		expect(() => validateWorkspaceRegistry({...file, workspaces: [file.workspaces[0], second]})).toThrow();
	}
});

it('never accepts an inactive library alias as a distinct vault or another member of the same vault', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const alias = path.join(box.root, 'alias');
	await linkDirectory(box.library, alias);
	const second = {...workspace(box), worktreeRoot: path.join(box.root, 'other'), libraryRoot: alias};
	for (const binding of [peer, {...peer, id: 'ff'.repeat(16)}]) {
		const file = withWorkspace({...second, vault: binding}, 'Current', workspace(box));
		file.workspaces[0]!.archived = true;
		await expect(saveWorkspaceRegistry(file, box, null)).rejects.toThrow(/vault|overlap/i);
	}
	await expect(readFile(box.configPath)).rejects.toMatchObject({code: 'ENOENT'});
});

it('rechecks active and archived aliases, including aliases to the exact shared vault', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const file = shared(box);
	file.workspaces[0]!.archived = true;
	await saveWorkspaceRegistry(file, box, null);
	await rename(box.worktree, box.worktree + '-old');
	await linkDirectory(box.library, box.worktree);
	await expect(loadConfig(box)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	await expect(saveWorkspaceRegistry(file, box, file)).rejects.toMatchObject({code: 'ROOTS_OVERLAP'});
	await rename(box.worktree, box.worktree + '-alias');
	await rename(box.library, box.library + '-moved');
	await linkDirectory(box.library + '-moved', box.library);
	await expect(loadConfig(box)).rejects.toThrow(/canonical/i);
	expect(await loadConfigFile(box)).toEqual(file);
});

it('keeps the config and its lock outside shared storage and every member worktree', async () => {
	await using box = await createSandbox();
	await mkdir(box.library);
	const file = shared(box);
	const alias = path.join(box.root, 'alias');
	await linkDirectory(box.library, alias);
	for (const root of [box.library, alias, box.worktree, activeConfig(file).worktreeRoot]) {
		await expect(saveWorkspaceRegistry(file, {configPath: path.join(root, 'config.json')}, null)).rejects.toMatchObject(
			{code: 'CONFIG_PATH_INVALID'},
		);
	}
	file.workspaces[0]!.config.worktreeRoot = path.join(box.configPath + '.sync-lock', 'sub');
	await expect(saveWorkspaceRegistry(file, box, null)).rejects.toMatchObject({code: 'CONFIG_PATH_INVALID'});
	await expect(readFile(box.configPath)).rejects.toMatchObject({code: 'ENOENT'});
});

it.each(['directory', 'file', 'link', 'dangling link'])(
	'keeps a plaintext mapping off a vault marker (%s) but allows switching away',
	async kind => {
		await using box = await createSandbox();
		await mkdir(box.library);
		const plain = await saveConfig({worktreeRoot: box.worktree, libraryRoot: box.library}, box);
		const available = await createConfig({
			worktreeRoot: path.join(box.root, 'other'),
			libraryRoot: path.join(box.root, 'safe'),
		});
		await mkdir(available.worktreeRoot);
		await mkdir(available.libraryRoot);
		const file = {...withWorkspace(plain, 'Safe', available), active: 'Default'};
		await saveWorkspaceRegistry(file, box, plain);
		const marker = path.join(box.library, '.repo-lib-vault');
		if (kind === 'directory') await mkdir(marker);
		else if (kind === 'file') await writeFile(marker, '');
		else {
			const target = path.join(box.root, 'target');
			await mkdir(target);
			await linkDirectory(target, marker);
			if (kind === 'dangling link') await rename(target, target + '-gone');
		}
		await expect(loadConfig(box)).rejects.toThrow(/encrypted|vault/i);
		await expect(saveConfig(plain, box)).rejects.toThrow(/encrypted|vault/i);
		expect(await loadConfigFile(box)).toEqual(file);
		const switched = {...file, active: 'Safe'};
		await saveWorkspaceRegistry(switched, box, file);
		expect(await loadConfig(box)).toEqual(available);
		await expect(saveWorkspaceRegistry(file, box, switched)).rejects.toThrow(/encrypted|vault/i);
		expect(await loadConfigFile(box)).toEqual(switched);
	},
);

it('reserves the vault folder at every depth and in every letter case', () => {
	for (const name of ['.repo-lib-vault', '.REPO-LIB-VAULT', '.Repo-Lib-Vault']) {
		expect(() => normalizeProjectRelativePath(name)).toThrow(/reserved/i);
		expect(() => normalizeProjectRelativePath('group/' + name + '/app')).toThrow(/reserved/i);
		expect(isReservedPayloadPath(path.join('group', name, 'data.sqlite'))).toBe(true);
	}
	expect(isReservedPayloadPath('.repo-lib-vault-copy')).toBe(false);
});

it('skips the physical vault on both directory scans and explicit file selection', async () => {
	await using box = await createSandbox();
	const directory = path.join(box.worktree, 'group', '.Repo-Lib-Vault');
	const database = path.join(directory, 'library.sqlite');
	await mkdir(directory, {recursive: true});
	await writeFile(database, 'synthetic');
	await writeFile(path.join(box.worktree, 'ordinary'), 'payload');
	expect(await walkRegularFiles(box.worktree)).toEqual({
		files: ['ordinary'],
		skipped: [{relativePath: 'group/.Repo-Lib-Vault', reason: 'reserved'}],
	});
	expect(await collectSelectedFiles(box.worktree, [database], [])).toEqual({
		files: [],
		skipped: [{relativePath: 'group/.Repo-Lib-Vault/library.sqlite', reason: 'reserved'}],
	});
});
