import {realpathSync} from 'node:fs';
import {chmod, lstat, mkdir, readFile, realpath, rmdir, writeFile} from 'node:fs/promises';
import {homedir, platform as currentPlatform} from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {AtomicCleanupError, replaceFileAtomic} from './atomic-file.js';
import {drainAll, mapConcurrent} from './concurrency.js';
import {checkedPath, concurrentChecks, METADATA_CONCURRENCY} from './filesystem.js';
import {
	containsPath,
	decodePathBytes,
	isReservedSegment,
	isWellFormedUnicode,
	payloadPathIdentity,
	rootsOverlap,
	sortPayloadPaths,
	VAULT_DIRECTORY,
} from './path-policy.js';

export const CONFIG_SCHEMA_VERSION = 1 as const;
export const CONFIG_PATH_ENV = 'REPO_LIB_CONFIG';

export interface ProjectProfile {
	id: string;
	project: string;
	name: string;
	active: boolean;
	archived: boolean;
}

/** Public identifiers only. Unlock material belongs outside the configuration. */
export interface VaultBinding {
	id: string;
	member: string;
}

export interface RepoLibConfig {
	/** Version 2 prevents older writers from silently syncing the shared layer over a profile. */
	schemaVersion: typeof CONFIG_SCHEMA_VERSION | 2 | 3;
	/** Version 3 preserves inactive project boundaries, even without a checkout. */
	archivedProjects?: string[];
	profiles?: ProjectProfile[];
	vault?: VaultBinding;
	libraryRoot: string;
	worktreeRoot: string;
	projects: string[];
}

export interface NamedWorkspace {
	name: string;
	config: RepoLibConfig;
	archived: boolean;
}

// Even a lone vault needs an outer format that older plaintext writers reject.
// Each pair keeps its independent v1/v2 profile upgrade decision.
export interface WorkspaceRegistry {
	format: 'repo-lib-workspaces-1' | 'repo-lib-vaults-1';
	active: string;
	workspaces: NamedWorkspace[];
}
export type ConfigFile = RepoLibConfig | WorkspaceRegistry;

function registryFor(active: string, workspaces: NamedWorkspace[]): WorkspaceRegistry {
	const format = workspaces.some(({config}) => config.vault) ? 'repo-lib-vaults-1' : 'repo-lib-workspaces-1';
	return {format, active, workspaces};
}

export function workspaceRegistry(file: ConfigFile): WorkspaceRegistry {
	if ('workspaces' in file) return file;
	return registryFor('Default', [{name: 'Default', config: file, archived: false}]);
}

export function withWorkspace(previous: ConfigFile, name: string, config: RepoLibConfig): WorkspaceRegistry {
	const registry = workspaceRegistry(previous);
	return registryFor(name, [...registry.workspaces, {name, config, archived: false}]);
}

export function activeConfig(file: ConfigFile): RepoLibConfig {
	if (!('workspaces' in file)) return file;
	return file.workspaces.find(entry => entry.name === file.active)!.config;
}

export function needsProjectArchives(file: ConfigFile) {
	return 'workspaces' in file
		? file.workspaces.some(({config}) => config.schemaVersion === 3)
		: file.schemaVersion === 3;
}

export function projectBoundaries(config: RepoLibConfig) {
	return config.archivedProjects ? [...config.projects, ...config.archivedProjects] : config.projects;
}

export function workspaceRoots(file: ConfigFile) {
	return workspaceRegistry(file).workspaces.flatMap(({config}) => [config.worktreeRoot, config.libraryRoot]);
}

async function rootAliases(roots: string[]) {
	const unique = [...new Set(roots)];
	const resolved = await mapConcurrent(unique, METADATA_CONCURRENCY, root => resolveAncestor(root, true));
	return resolved.filter((root, index) => root !== unique[index]);
}

/** Protect both the registered path and the current destination of a moved drive or directory link. */
export async function protectedWorkspaceRoots(file: ConfigFile, librariesOnly = false) {
	const roots = librariesOnly
		? workspaceRegistry(file).workspaces.map(({config}) => config.libraryRoot)
		: workspaceRoots(file);
	return [...new Set(roots.concat(await rootAliases(roots)))];
}

// A separately configured worktree may not appear in this config file.
// Once the manifest is authenticated, guard its other members too.
export async function protectedMemberRoots(worktrees: readonly string[], options: ConfigPathOptions) {
	const registered = [...worktrees];
	const roots = [...new Set(registered.concat(await rootAliases(registered)))];
	if (roots.length) await assertConfigLocations(roots, options);
	return roots;
}

function workspaceOverlap() {
	return new ConfigError(
		'Choose separate folders. Worktrees and libraries cannot overlap another workspace, including archived workspaces.',
		'ROOTS_OVERLAP',
	);
}

/** The active pair is checked for canonical paths separately. Return any additional inactive locations to protect. */
export async function assertWorkspaceIsolation(file: ConfigFile, options?: ConfigPathOptions) {
	if (!('workspaces' in file)) return [];
	const active = activeConfig(file);
	const others = file.workspaces.flatMap(({config}) => {
		if (config === active) return [];
		// Only the identical registered vault root is shared. A different
		// registered path resolving to it is still an overlap.
		if (
			config.vault &&
			config.vault.id === active.vault?.id &&
			config.vault.member !== active.vault.member &&
			config.libraryRoot === active.libraryRoot
		)
			return [config.worktreeRoot];
		return [config.worktreeRoot, config.libraryRoot];
	});
	const aliases = await rootAliases(others);
	if (
		others
			.concat(aliases)
			.some(root => rootsOverlap(root, active.worktreeRoot) || rootsOverlap(root, active.libraryRoot))
	)
		throw workspaceOverlap();
	// The stored paths were checked on load. Recheck new locations before saving.
	if (options && aliases.length) await assertConfigLocations(aliases, options);
	return aliases;
}

export function workspaceSummary(file: ConfigFile) {
	const {active, workspaces} = workspaceRegistry(file);
	return workspaces.map(({name, archived, config}) => ({
		name,
		archived,
		active: name === active,
		worktreeRoot: config.worktreeRoot,
		libraryRoot: config.libraryRoot,
		...(config.vault && {vault: {...config.vault}}),
		projectCount: config.projects.length,
	}));
}
export type WorkspaceSummary = ReturnType<typeof workspaceSummary>[number];

export interface ConfigPathOptions {
	/** An explicit config file, primarily useful for embedding and tests. */
	configPath?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	homeDir?: string;
}

export interface CreateConfigOptions {
	libraryRoot: string;
	worktreeRoot: string;
	projects?: readonly string[];
	archivedProjects?: readonly string[];
	profiles?: readonly ProjectProfile[];
	vault?: VaultBinding;
	cwd?: string;
}

export class ConfigError extends Error {
	readonly code: 'CONFIG_INVALID' | 'CONFIG_NOT_FOUND' | 'CONFIG_PATH_INVALID' | 'ROOTS_OVERLAP';

	constructor(message: string, code: ConfigError['code'] = 'CONFIG_INVALID', options?: ErrorOptions) {
		super(message, options);
		this.name = 'ConfigError';
		this.code = code;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Node decodes process.cwd() to text. When the replacement character occurs,
// native bytes distinguish a genuine Unicode name from an unrepresentable cwd.
function resolveConfigInput(input: string, cwd = '.'): string {
	if (path.isAbsolute(input) || path.isAbsolute(cwd)) return path.resolve(cwd, input);
	let current = process.cwd();
	if (current.includes('\uFFFD')) {
		try {
			current = decodePathBytes(realpathSync.native('.', {encoding: 'buffer'}));
		} catch (error) {
			throw new ConfigError(
				'Cannot resolve a relative path from the current directory. It must have a valid UTF-8 path.',
				'CONFIG_PATH_INVALID',
				{cause: error},
			);
		}
	}
	return path.resolve(current, cwd, input);
}

/**
 * Returns a real, absolute path even when the final path does not exist. The
 * closest existing ancestor is resolved through symlinks and the missing tail
 * is then appended.
 */
export async function canonicalizePath(input: string, cwd = '.'): Promise<string> {
	if (typeof input !== 'string' || input.trim() === '') {
		throw new ConfigError('A path must be a non-empty string.', 'CONFIG_PATH_INVALID');
	}
	if (!isWellFormedUnicode(input) || !isWellFormedUnicode(cwd)) {
		throw new ConfigError('Paths must contain well-formed Unicode.', 'CONFIG_PATH_INVALID');
	}

	return resolveAncestor(resolveConfigInput(input, cwd));
}

const offlineErrors = new Set(['ENODEV', 'ENXIO', 'ENETDOWN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ESTALE']);

async function resolveAncestor(absolute: string, saved = false): Promise<string> {
	const missingParts: string[] = [];
	let cursor = absolute;

	for (;;) {
		try {
			const resolvedAncestor = decodePathBytes(await realpath(cursor, {encoding: 'buffer'}));
			return path.resolve(resolvedAncestor, ...missingParts.reverse());
		} catch (error) {
			const nodeError = error as NodeJS.ErrnoException;
			if (saved && nodeError.code && offlineErrors.has(nodeError.code)) return absolute;
			if (nodeError.code !== 'ENOENT' && nodeError.code !== 'ENOTDIR') {
				throw new ConfigError(`Cannot resolve path "${absolute}": ${nodeError.message}`, 'CONFIG_PATH_INVALID', {
					cause: error,
				});
			}
		}

		if (saved) {
			// A missing drive keeps its registered boundary. A dangling link could
			// silently reconnect to a new workspace as soon as its target is created.
			const entry = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
			});
			if (entry?.isSymbolicLink())
				throw new ConfigError(
					'A saved workspace has a broken directory link. Restore the link before continuing.',
					'CONFIG_PATH_INVALID',
				);
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) {
			if (saved) return absolute;
			throw new ConfigError(`Cannot find an existing ancestor for "${absolute}".`, 'CONFIG_PATH_INVALID');
		}

		missingParts.push(path.basename(cursor));
		cursor = parent;
	}
}

export function normalizeProjectRelativePath(project: string): string {
	if (typeof project !== 'string' || project.includes('\0')) {
		throw new ConfigError('Project paths must be non-empty strings.');
	}
	// Common normalized repository names need no splitting or case folding.
	// All reserved components contain a dot and take the full validation path.
	if (/^[\w-]+(?:\/[\w-]+)*$/u.test(project)) return project;
	if (!isWellFormedUnicode(project)) {
		throw new ConfigError('Project paths must contain well-formed Unicode.');
	}

	const slashPath = project.replaceAll('\\', '/');
	if (slashPath === '' || slashPath === '.') {
		return '.';
	}

	if (slashPath.startsWith('/') || /^[a-zA-Z]:/u.test(slashPath)) {
		throw new ConfigError(`Project path "${project}" must be relative.`);
	}
	if (process.platform === 'win32' && slashPath.includes(':')) {
		throw new ConfigError(`Project path "${project}" cannot contain Windows alternate data streams.`);
	}

	const parts = slashPath.split('/').filter(part => part !== '' && part !== '.');
	if (parts.length === 0) {
		return '.';
	}

	if (parts.some(part => part === '..')) {
		throw new ConfigError(`Project path "${project}" cannot leave the configured root.`);
	}
	if (parts.some(isReservedSegment)) {
		throw new ConfigError(`Project path "${project}" contains a reserved metadata segment.`);
	}

	return parts.join('/');
}

function normalizeName(value: string, kind: 'profile' | 'workspace') {
	if (typeof value !== 'string' || !isWellFormedUnicode(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\:]/u.test(value)) {
		throw new ConfigError(`Use a ${kind} name without slashes, colons or control characters.`);
	}
	const name = value.normalize('NFC').trim();
	if (!name || (name.length > 48 && [...name].length > 48) || name === '.' || name === '..')
		throw new ConfigError(`Choose a ${kind} name of 1–48 characters.`);
	if (kind === 'profile' && name.toLowerCase() === 'shared')
		throw new ConfigError('Choose a profile name of 1–48 characters. “Shared” is reserved.');
	return name;
}

export const normalizeProfileName = (value: string) => normalizeName(value, 'profile');
export const normalizeWorkspaceName = (value: string) => normalizeName(value, 'workspace');

function validateProfiles(value: unknown, projects: ReadonlySet<string>, strictFields: boolean) {
	if (!Array.isArray(value) || !value.length)
		throw new ConfigError('A version 2 configuration needs a profile registry.');
	const ids = new Set<string>();
	const names = new Set<string>();
	const active = new Set<string>();
	for (const profile of value) {
		if (
			!isRecord(profile) ||
			(strictFields &&
				Object.keys(profile).some(key => !['id', 'project', 'name', 'active', 'archived'].includes(key))) ||
			typeof profile.id !== 'string' ||
			!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(profile.id) ||
			typeof profile.project !== 'string' ||
			!projects.has(payloadPathIdentity(profile.project)) ||
			normalizeProjectRelativePath(profile.project) !== profile.project ||
			typeof profile.name !== 'string' ||
			normalizeProfileName(profile.name) !== profile.name ||
			typeof profile.active !== 'boolean' ||
			typeof profile.archived !== 'boolean' ||
			(profile.archived && profile.active)
		) {
			throw new ConfigError('Invalid profile entry or project association.');
		}
		const project = payloadPathIdentity(profile.project);
		const key = project + '\0' + profile.name.toLowerCase();
		if (ids.has(profile.id) || names.has(key) || (profile.active && active.has(project))) {
			throw new ConfigError(
				'Profiles need unique IDs, unique project names and at most one active profile per project.',
			);
		}
		ids.add(profile.id);
		names.add(key);
		if (profile.active) active.add(project);
	}
}

const vaultIdentifier = /^[a-f0-9]{32}$/u;

export function validateConfig(value: unknown, inVaultRegistry = false): asserts value is RepoLibConfig {
	if (!isRecord(value)) {
		throw new ConfigError('Configuration must be a JSON object.');
	}
	if ('workspaces' in value || 'format' in value)
		throw new ConfigError('A workspace registry cannot be used as a single workspace.');

	if (value.schemaVersion !== CONFIG_SCHEMA_VERSION && value.schemaVersion !== 2 && value.schemaVersion !== 3) {
		throw new ConfigError(`Unsupported configuration schema version "${String(value.schemaVersion)}".`);
	}

	// Keep legacy readers' tolerance for extra settings out of the vault
	// format, even on plaintext entries saved alongside encrypted ones.
	const strictFields = inVaultRegistry || 'vault' in value;
	if (
		strictFields &&
		Object.keys(value).some(
			key =>
				!['schemaVersion', 'profiles', 'libraryRoot', 'worktreeRoot', 'projects', 'archivedProjects', 'vault'].includes(
					key,
				),
		)
	)
		throw new ConfigError('Unexpected settings in a vault workspace.');
	if ('vault' in value) {
		const {vault} = value;
		if (
			!isRecord(vault) ||
			typeof vault.id !== 'string' ||
			!vaultIdentifier.test(vault.id) ||
			typeof vault.member !== 'string' ||
			!vaultIdentifier.test(vault.member) ||
			Object.keys(vault).some(key => key !== 'id' && key !== 'member')
		)
			throw new ConfigError('Invalid encrypted vault configuration. Only vault and member IDs may be stored.');
	}

	for (const key of ['libraryRoot', 'worktreeRoot'] as const) {
		const root = value[key];
		if (typeof root !== 'string' || root.trim() === '' || root.includes('\0') || !path.isAbsolute(root)) {
			throw new ConfigError(`Configuration field "${key}" must be an absolute path.`);
		}
		if (!isWellFormedUnicode(root)) {
			throw new ConfigError(`Configuration field "${key}" must contain well-formed Unicode.`);
		}
		if (path.normalize(root) !== root) {
			throw new ConfigError(`Configuration field "${key}" must be normalized.`);
		}
	}

	if (rootsOverlap(value.libraryRoot as string, value.worktreeRoot as string)) {
		throw new ConfigError(
			'The library and worktree directories cannot be the same or contain one another.',
			'ROOTS_OVERLAP',
		);
	}

	if (!Array.isArray(value.projects)) {
		throw new ConfigError('Configuration field "projects" must be an array.');
	}

	if (value.schemaVersion === 3) {
		if (!Array.isArray(value.archivedProjects) || !value.archivedProjects.length)
			throw new ConfigError('A version 3 configuration needs archived projects.');
	} else if ('archivedProjects' in value) throw new ConfigError('Archived projects require configuration version 3.');
	const seen = new Set<string>();
	// Older schema-v1 writers used the host locale's collation. Ordering is not
	// an identity constraint: accept those files after locale changes as well.
	for (const project of Array.isArray(value.archivedProjects)
		? [...value.projects, ...value.archivedProjects]
		: value.projects) {
		const normalized = normalizeProjectRelativePath(project);
		if (project !== normalized) {
			throw new ConfigError(`Project path "${String(project)}" must be normalized.`);
		}
		const identity = payloadPathIdentity(normalized);
		if (seen.has(identity)) {
			throw new ConfigError(`Duplicate project path "${normalized}".`);
		}
		seen.add(identity);
	}
	if (value.schemaVersion === 2 || (value.schemaVersion === 3 && value.profiles !== undefined))
		validateProfiles(value.profiles, seen, strictFields);
	else if (value.profiles !== undefined) throw new ConfigError('A profile registry requires configuration version 2.');
}

export function validateWorkspaceRegistry(value: unknown): asserts value is WorkspaceRegistry {
	if (
		!isRecord(value) ||
		(value.format !== 'repo-lib-workspaces-1' && value.format !== 'repo-lib-vaults-1') ||
		!Array.isArray(value.workspaces) ||
		Object.keys(value).some(key => !['format', 'active', 'workspaces'].includes(key))
	)
		throw new ConfigError('Invalid or unsupported workspace registry.');
	const names = new Set<string>();
	const vaults = new Map<string, {root: string; members: Set<string>}>();
	const roots: string[] = [];
	const addRoot = (directory: string) => {
		const root = payloadPathIdentity(path.resolve(directory));
		roots.push(root.endsWith(path.sep) ? root : root + path.sep);
	};
	let selected = false;
	for (const entry of value.workspaces) {
		if (
			!isRecord(entry) ||
			typeof entry.name !== 'string' ||
			normalizeWorkspaceName(entry.name) !== entry.name ||
			typeof entry.archived !== 'boolean' ||
			Object.keys(entry).some(key => !['name', 'config', 'archived'].includes(key))
		)
			throw new ConfigError('Invalid workspace entry.');
		const key = entry.name.toLowerCase();
		if (names.has(key)) throw new ConfigError('Choose a unique workspace name.');
		names.add(key);
		if (entry.name === value.active && !entry.archived) selected = true;
		validateConfig(entry.config, value.format === 'repo-lib-vaults-1');
		const {worktreeRoot, libraryRoot, vault} = entry.config;
		addRoot(worktreeRoot);
		if (vault) {
			const existing = vaults.get(vault.id);
			if (existing) {
				if (existing.root !== libraryRoot || existing.members.has(vault.member))
					throw new ConfigError('Each vault needs one exact library root and distinct member IDs.');
				existing.members.add(vault.member);
				continue;
			}
			vaults.set(vault.id, {root: libraryRoot, members: new Set([vault.member])});
		}
		addRoot(libraryRoot);
	}
	if (!selected) throw new ConfigError('The active workspace is missing or archived.');
	const expectedFormat = vaults.size ? 'repo-lib-vaults-1' : 'repo-lib-workspaces-1';
	if (value.format !== expectedFormat)
		throw new ConfigError('The workspace registry format does not match its encrypted vaults.');
	// In code-unit order a root immediately precedes its first descendant.
	// Include the separator so a sibling such as "work-old" cannot intervene.
	roots.sort();
	if (roots.some((root, i) => i > 0 && root.startsWith(roots[i - 1]!))) throw workspaceOverlap();
}

export async function createConfig(options: CreateConfigOptions): Promise<RepoLibConfig> {
	const [libraryRoot, worktreeRoot] = await Promise.all([
		canonicalizePath(options.libraryRoot, options.cwd),
		canonicalizePath(options.worktreeRoot, options.cwd),
	]);

	const projects = sortPayloadPaths([...new Set((options.projects ?? []).map(normalizeProjectRelativePath))]);

	const archivedProjects = options.archivedProjects?.length
		? sortPayloadPaths(options.archivedProjects.map(normalizeProjectRelativePath))
		: undefined;
	const config: RepoLibConfig = {
		schemaVersion: archivedProjects ? 3 : options.profiles ? 2 : CONFIG_SCHEMA_VERSION,
		...(archivedProjects && {archivedProjects}),
		...(options.profiles && {profiles: [...options.profiles]}),
		...(options.vault !== undefined && {vault: {...options.vault}}),
		libraryRoot,
		worktreeRoot,
		projects,
	};
	validateConfig(config);
	return config;
}

export function getConfigPath(options: ConfigPathOptions = {}): string {
	const env = options.env ?? process.env;
	const explicit = options.configPath ?? env[CONFIG_PATH_ENV];
	if (explicit !== undefined) {
		if (explicit.trim() === '') {
			throw new ConfigError(`${CONFIG_PATH_ENV} cannot be empty.`, 'CONFIG_PATH_INVALID');
		}
		return checkedConfigPath(resolveConfigInput(explicit));
	}

	const targetPlatform = options.platform ?? currentPlatform();
	const home = options.homeDir ?? homedir();
	let configDirectory: string;

	if (targetPlatform === 'win32') {
		configDirectory = env.APPDATA ? resolveConfigInput(env.APPDATA) : path.join(home, 'AppData', 'Roaming');
	} else if (targetPlatform === 'darwin') {
		configDirectory = path.join(home, 'Library', 'Application Support');
	} else {
		configDirectory = env.XDG_CONFIG_HOME ? resolveConfigInput(env.XDG_CONFIG_HOME) : path.join(home, '.config');
	}

	return checkedConfigPath(path.join(configDirectory, 'repo-lib', 'config.json'));
}

function checkedConfigPath(configPath: string): string {
	if (!isWellFormedUnicode(configPath)) {
		throw new ConfigError('Configuration paths must contain well-formed Unicode.', 'CONFIG_PATH_INVALID');
	}
	return configPath;
}

/** Serialize the short write phase across the CLI and desktop. Never hold the
 * lock while waiting for input. A crash leaves a visible stop for inspection. */
export async function lockWorkspace(options: ConfigPathOptions = {}) {
	const directory = getConfigPath(options) + '.sync-lock';
	try {
		await mkdir(directory, {mode: 0o700});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		throw new ConfigError(
			`Another Repo Lib operation may still be writing. Wait for it to finish. After a crash, check your worktree, library and active profile before removing the empty lock directory “${directory}”.`,
		);
	}
	const original = await lstat(directory, {bigint: true});
	return {
		async [Symbol.asyncDispose]() {
			const current = await lstat(directory, {bigint: true});
			if (!current.isDirectory() || original.dev !== current.dev || original.ino !== current.ino)
				throw new ConfigError('The workspace lock changed. Check your files before syncing again.');
			await rmdir(directory);
		},
	};
}

export async function configExists(options: ConfigPathOptions = {}): Promise<boolean> {
	try {
		await lstat(getConfigPath(options));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

/** Configuration must never become payload or overwrite managed source files. */
export async function assertConfigOutsideRoots(
	file: ConfigFile,
	options: ConfigPathOptions = {},
	previous?: ConfigFile | null,
) {
	const roots = new Set(workspaceRoots(file));
	if (previous) {
		// Migration and import replace roots that the new registry's live
		// isolation checks no longer see. Protect their current targets too.
		const replaced = workspaceRoots(previous).filter(root => !roots.has(root));
		if (replaced.length) {
			for (const root of replaced.concat(await rootAliases(replaced))) roots.add(root);
		}
	}
	await assertConfigLocations(roots, options);
}

async function assertConfigLocations(folders: Iterable<string>, options: ConfigPathOptions) {
	const configPath = getConfigPath(options);
	const canonical = await canonicalizePath(configPath);
	// Check the parent as well. It may be an alias into a managed root.
	const locations = [configPath];
	if (canonical !== configPath) {
		locations.push(canonical, path.join(await canonicalizePath(path.dirname(configPath)), path.basename(configPath)));
	}
	const targets = locations.map(location => ({
		config: payloadPathIdentity(path.resolve(location)),
		lock: payloadPathIdentity(path.resolve(location + '.sync-lock')),
	}));
	for (const folder of folders) {
		const root = payloadPathIdentity(path.resolve(folder));
		if (
			targets.some(
				({config, lock}) => containsPath(root, config) || containsPath(root, lock) || containsPath(lock, root),
			)
		) {
			throw new ConfigError(
				'Keep the configuration and its .sync-lock directory outside the library and worktree roots. Move the config file and update REPO_LIB_CONFIG.',
				'CONFIG_PATH_INVALID',
			);
		}
	}
}

/** A link has a different writer lock, and atomic replacement would detach it from the original config. */
async function assertConfigFile(configPath: string, allowMissing = false): Promise<void> {
	try {
		const entry = await lstat(configPath);
		if (entry.isSymbolicLink())
			throw new ConfigError(
				'Use a regular configuration file outside the library and worktree roots. Point REPO_LIB_CONFIG to the file itself instead of a symbolic link.',
				'CONFIG_PATH_INVALID',
			);
		if (!entry.isFile()) {
			throw new ConfigError(`Configuration at "${configPath}" must be a regular file.`);
		}
	} catch (error) {
		if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
}

class InvalidConfigEncoding extends ConfigError {}

async function readConfig(options: ConfigPathOptions): Promise<unknown> {
	const configPath = getConfigPath(options);
	let bytes: Buffer;
	try {
		await assertConfigFile(configPath);
		bytes = await readFile(configPath);
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new ConfigError(
				`No repo-lib configuration exists at "${configPath}". Run "repo-lib init" first.`,
				'CONFIG_NOT_FOUND',
				{cause: error},
			);
		}
		throw new ConfigError(
			`Cannot read configuration at "${configPath}". It must be a readable UTF-8 JSON file.`,
			'CONFIG_INVALID',
			{cause: error},
		);
	}

	let raw: string;
	try {
		raw = decodePathBytes(bytes);
	} catch (error) {
		throw new InvalidConfigEncoding(`Configuration at "${configPath}" must be valid UTF-8 JSON.`, 'CONFIG_INVALID', {
			cause: error,
		});
	}
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new ConfigError(`Configuration at "${configPath}" is not valid JSON.`, 'CONFIG_INVALID', {cause: error});
	}
}

// In-memory operations use a single workspace. Neither side of a file
// replacement may use that shape for an encrypted workspace.
function assertNoBareVault(file: ConfigFile) {
	if ('vault' in file) throw new ConfigError('An encrypted workspace requires a vault registry.');
}

/** Listing and switching must still work with a disconnected drive. Check the
 * selected roots on use, without walking the other workspaces. */
export async function loadConfigFile(options: ConfigPathOptions = {}): Promise<ConfigFile> {
	const parsed = await readConfig(options);
	if (isRecord(parsed) && ('workspaces' in parsed || 'format' in parsed)) validateWorkspaceRegistry(parsed);
	else validateConfig(parsed);
	assertNoBareVault(parsed);
	await assertConfigOutsideRoots(parsed, options);
	return parsed;
}

export async function assertCanonicalConfig(config: RepoLibConfig): Promise<void> {
	// Projects are already validated and their stored order is preserved below.
	// Only roots need canonicalization; rebuilding the registry would sort and
	// validate every project again, then discard all of that work.
	const canonical = await createConfig({
		libraryRoot: config.libraryRoot,
		worktreeRoot: config.worktreeRoot,
	});

	if (canonical.libraryRoot !== config.libraryRoot || canonical.worktreeRoot !== config.worktreeRoot) {
		throw new ConfigError('The workspace configuration contains non-canonical root paths.');
	}
	if (!config.vault) {
		// A damaged or dangling marker must also prevent a plaintext fallback.
		try {
			await lstat(path.join(config.libraryRoot, VAULT_DIRECTORY));
		} catch (error) {
			if (isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
			throw new ConfigError('Cannot check the library for encrypted storage.', 'CONFIG_PATH_INVALID', {cause: error});
		}
		throw new ConfigError('This library contains an encrypted vault. Select a workspace linked to the vault.');
	}
}

export async function loadConfig(options: ConfigPathOptions = {}): Promise<RepoLibConfig> {
	const file = await loadConfigFile(options);
	const config = activeConfig(file);
	await drainAll([assertCanonicalConfig(config), assertWorkspaceIsolation(file, options)]);
	return config;
}

// Names can change. Match by worktree so migration cannot detach an inactive
// pair and ordinary edits cannot change an existing encrypted binding.
function assertVaultTransition(previous: WorkspaceRegistry, next: WorkspaceRegistry) {
	const byRoot = new Map(next.workspaces.map(({config}) => [config.worktreeRoot, config]));
	for (const {name, config} of previous.workspaces) {
		const updated = byRoot.get(config.worktreeRoot);
		if (
			config.vault &&
			(updated?.libraryRoot !== config.libraryRoot || !isDeepStrictEqual(updated.vault, config.vault))
		)
			throw new ConfigError('Cannot remove or change an existing encrypted vault binding.');
		if (!updated && name !== previous.active)
			throw new ConfigError('Keep all inactive and archived workspaces when updating a vault registry.');
	}
}

async function writeConfigFile(
	file: ConfigFile,
	options: ConfigPathOptions,
	previousConfig?: ConfigFile | null,
): Promise<void> {
	assertNoBareVault(file);
	if (previousConfig) assertNoBareVault(previousConfig);
	const priorRegistry = previousConfig && 'workspaces' in previousConfig ? previousConfig : undefined;
	if ('workspaces' in file || priorRegistry) {
		validateWorkspaceRegistry(file);
		if (priorRegistry && (priorRegistry.format === 'repo-lib-vaults-1' || file.format === 'repo-lib-vaults-1'))
			assertVaultTransition(priorRegistry, file);
		await assertWorkspaceIsolation(file, options);
	}
	await assertConfigOutsideRoots(file, options, previousConfig);
	const configPath = getConfigPath(options);
	const directory = path.dirname(configPath);
	// Registration is a read-modify-write operation; never replace newer settings
	// with the configuration loaded before an interactive prompt.
	const assertUnchanged = async (): Promise<void> => {
		if (previousConfig === null) {
			await assertConfigFile(configPath, true);
			if (await configExists(options))
				throw new ConfigError(
					'Initialization cannot replace an existing configuration. Choose another REPO_LIB_CONFIG path or back up and move the existing file first.',
				);
			return;
		}
		try {
			if (previousConfig === undefined) {
				// A direct save can repair malformed UTF-8 only when the caller
				// supplied that exact legacy pair. Never flatten a damaged registry.
				await assertConfigFile(configPath);
				if (!('workspaces' in file) && isDeepStrictEqual(JSON.parse(await readFile(configPath, 'utf8')), file)) return;
			} else if (isDeepStrictEqual(await readConfig(options), previousConfig)) return;
		} catch (error) {
			throw new ConfigError(
				'Configuration changed or became unreadable during registration. Its current contents were preserved; retry after other writers have stopped.',
				'CONFIG_INVALID',
				{cause: error},
			);
		}
		throw new ConfigError(
			'Configuration changed during registration. Its current contents were preserved; retry after other writers have stopped.',
		);
	};

	try {
		await assertUnchanged();
		await mkdir(directory, {recursive: true, mode: 0o700});
		await replaceFileAtomic(configPath, async temporaryPath => {
			await writeFile(temporaryPath, `${JSON.stringify(file, null, 2)}\n`, {
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
			});
			await drainAll([
				assertCanonicalConfig(activeConfig(file)),
				assertWorkspaceIsolation(file, options),
				assertConfigOutsideRoots(file, options, previousConfig),
			]);
			await assertUnchanged();
		});
		try {
			await chmod(configPath, 0o600);
		} catch {
			// Windows and some mounted filesystems do not support POSIX permissions.
		}
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError(
			`Cannot save configuration at "${configPath}".${error instanceof AtomicCleanupError ? ` ${error.message}` : ''}`,
			'CONFIG_INVALID',
			{cause: error},
		);
	}
}

/** Callers hold the shared lock only for the publication phase. */
export async function saveWorkspaceRegistry(
	registry: WorkspaceRegistry,
	options: ConfigPathOptions,
	previous: ConfigFile | null,
) {
	await writeConfigFile(registry, options, previous);
}

export async function saveConfig(
	config: RepoLibConfig | CreateConfigOptions,
	options: ConfigPathOptions = {},
	previousConfig?: ConfigFile | null,
): Promise<RepoLibConfig> {
	const normalized = await createConfig(config);
	let previous: ConfigFile | null | undefined = previousConfig;
	if (previousConfig === undefined) {
		// Direct writes may replace a legacy file, but must never flatten a
		// workspace list. Interactive workflows always supply a precondition.
		await assertConfigOutsideRoots(normalized, options);
		try {
			previous = await loadConfigFile(options);
		} catch (error) {
			if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') previous = null;
			else if (!(error instanceof InvalidConfigEncoding)) throw error;
		}
	} else if (previousConfig && !('workspaces' in previousConfig)) {
		try {
			previous = await loadConfigFile(options);
			if (!isDeepStrictEqual(activeConfig(previous), previousConfig)) throw new ConfigError('Workspace changed.');
			await assertCanonicalConfig(previousConfig);
		} catch (error) {
			throw new ConfigError(
				'Configuration changed during registration. Reload the workspace and try again.',
				'CONFIG_INVALID',
				{cause: error},
			);
		}
	}
	if (previous && 'workspaces' in previous) {
		const {active} = previous;
		const selected = activeConfig(previous);
		if (
			previousConfig === undefined &&
			(selected.libraryRoot !== normalized.libraryRoot || selected.worktreeRoot !== normalized.worktreeRoot)
		)
			throw new ConfigError('The active workspace changed. Reload before saving.');
		const workspaces = previous.workspaces.map(entry =>
			entry.name === active ? {...entry, config: normalized} : entry,
		);
		await writeConfigFile(registryFor(active, workspaces), options, previous);
	} else await writeConfigFile(normalized.vault ? workspaceRegistry(normalized) : normalized, options, previous);
	return normalized;
}

/** Read-only validation useful to callers that need clear missing-root errors. */
export async function assertConfiguredRootsExist(config: RepoLibConfig): Promise<void> {
	const checks = concurrentChecks();
	const check = async (label: 'library' | 'worktree', root: string) => {
		const {type} = await checkedPath(root, root, {
			allowRoot: true,
			location: label === 'library' ? 'library' : 'outside-metadata',
			checks,
		});
		if (type === 'missing')
			throw new ConfigError(`The configured ${label} root is unavailable: "${root}".`, 'CONFIG_PATH_INVALID');
		if (type !== 'directory') throw new ConfigError(`The configured ${label} root is not a directory: "${root}".`);
	};
	await drainAll([check('library', config.libraryRoot), check('worktree', config.worktreeRoot)]);
}
