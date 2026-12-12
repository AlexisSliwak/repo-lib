import {constants as fsConstants, realpathSync} from 'node:fs';
import {access, chmod, lstat, mkdir, readFile, realpath, rmdir, stat, writeFile} from 'node:fs/promises';
import {homedir, platform as currentPlatform} from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {AtomicCleanupError, replaceFileAtomic} from './atomic-file.js';
import {assertOutsideGitAdministration} from './filesystem.js';
import {
	decodePathBytes,
	isPathInside,
	isReservedPayloadPath,
	isWellFormedUnicode,
	rootsOverlap,
	sortPayloadPaths,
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

export interface RepoLibConfig {
	/** Version 2 prevents older writers from silently syncing the shared layer over a profile. */
	schemaVersion: typeof CONFIG_SCHEMA_VERSION | 2;
	profiles?: ProjectProfile[];
	libraryRoot: string;
	worktreeRoot: string;
	projects: string[];
}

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
	profiles?: readonly ProjectProfile[];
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

function comparable(value: string): string {
	const normalized = path.normalize(value);
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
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

	const absolute = resolveConfigInput(input, cwd);
	const missingParts: string[] = [];
	let cursor = absolute;

	for (;;) {
		try {
			const resolvedAncestor = decodePathBytes(await realpath(cursor, {encoding: 'buffer'}));
			return path.resolve(resolvedAncestor, ...missingParts.reverse());
		} catch (error) {
			const nodeError = error as NodeJS.ErrnoException;
			if (nodeError.code !== 'ENOENT' && nodeError.code !== 'ENOTDIR') {
				throw new ConfigError(`Cannot resolve path "${input}": ${nodeError.message}`, 'CONFIG_PATH_INVALID', {
					cause: error,
				});
			}
		}

		const parent = path.dirname(cursor);
		if (parent === cursor) {
			throw new ConfigError(`Cannot find an existing ancestor for "${input}".`, 'CONFIG_PATH_INVALID');
		}

		missingParts.push(path.basename(cursor));
		cursor = parent;
	}
}

export function normalizeProjectRelativePath(project: string): string {
	if (typeof project !== 'string' || project.includes('\0')) {
		throw new ConfigError('Project paths must be non-empty strings.');
	}
	if (!isWellFormedUnicode(project)) {
		throw new ConfigError('Project paths must contain well-formed Unicode.');
	}

	const slashPath = project.replaceAll('\\', '/');
	if (slashPath === '' || slashPath === '.') {
		return '.';
	}

	if (slashPath.startsWith('/') || /^[a-zA-Z]:/u.test(slashPath) || slashPath.startsWith('//')) {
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
	if (isReservedPayloadPath(parts.join('/'))) {
		throw new ConfigError(`Project path "${project}" contains a reserved metadata segment.`);
	}

	return parts.join('/');
}

export function normalizeProfileName(value: string) {
	if (typeof value !== 'string' || !isWellFormedUnicode(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\:]/u.test(value)) {
		throw new ConfigError('Use a profile name without slashes, colons or control characters.');
	}
	const name = value.normalize('NFC').trim();
	if (!name || [...name].length > 48 || name === '.' || name === '..' || name.toLowerCase() === 'shared') {
		throw new ConfigError('Choose a profile name of 1–48 characters. “Shared” is reserved.');
	}
	return name;
}

function validateProfiles(value: unknown, projects: ReadonlySet<string>) {
	if (!Array.isArray(value) || !value.length)
		throw new ConfigError('A version 2 configuration needs a profile registry.');
	const ids = new Set<string>();
	const names = new Set<string>();
	const active = new Set<string>();
	for (const profile of value) {
		if (
			!isRecord(profile) ||
			typeof profile.id !== 'string' ||
			!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(profile.id) ||
			typeof profile.project !== 'string' ||
			!projects.has(comparable(profile.project)) ||
			normalizeProjectRelativePath(profile.project) !== profile.project ||
			typeof profile.name !== 'string' ||
			normalizeProfileName(profile.name) !== profile.name ||
			typeof profile.active !== 'boolean' ||
			typeof profile.archived !== 'boolean' ||
			(profile.archived && profile.active)
		) {
			throw new ConfigError('Invalid profile entry or project association.');
		}
		const project = comparable(profile.project);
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

export function validateConfig(value: unknown): asserts value is RepoLibConfig {
	if (!isRecord(value)) {
		throw new ConfigError('Configuration must be a JSON object.');
	}

	if (value.schemaVersion !== CONFIG_SCHEMA_VERSION && value.schemaVersion !== 2) {
		throw new ConfigError(`Unsupported configuration schema version "${String(value.schemaVersion)}".`);
	}

	for (const key of ['libraryRoot', 'worktreeRoot'] as const) {
		const root = value[key];
		if (typeof root !== 'string' || root.trim() === '' || !path.isAbsolute(root)) {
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

	const seen = new Set<string>();
	// Older schema-v1 writers used the host locale's collation. Ordering is not
	// an identity constraint: accept those files after locale changes as well.
	for (const project of value.projects) {
		const normalized = normalizeProjectRelativePath(project);
		if (project !== normalized) {
			throw new ConfigError(`Project path "${String(project)}" must be normalized.`);
		}
		const identity = comparable(normalized);
		if (seen.has(identity)) {
			throw new ConfigError(`Duplicate project path "${normalized}".`);
		}
		seen.add(identity);
	}
	if (value.schemaVersion === 2) validateProfiles(value.profiles, seen);
	else if (value.profiles !== undefined) throw new ConfigError('A profile registry requires configuration version 2.');
}

export async function createConfig(options: CreateConfigOptions): Promise<RepoLibConfig> {
	const [libraryRoot, worktreeRoot] = await Promise.all([
		canonicalizePath(options.libraryRoot, options.cwd),
		canonicalizePath(options.worktreeRoot, options.cwd),
	]);

	if (rootsOverlap(libraryRoot, worktreeRoot)) {
		throw new ConfigError(
			'The library and worktree directories cannot be the same or contain one another.',
			'ROOTS_OVERLAP',
		);
	}

	const projects = sortPayloadPaths([...new Set((options.projects ?? []).map(normalizeProjectRelativePath))]);

	const config: RepoLibConfig = {
		schemaVersion: options.profiles ? 2 : CONFIG_SCHEMA_VERSION,
		...(options.profiles && {profiles: [...options.profiles]}),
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
		await access(getConfigPath(options), fsConstants.F_OK);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

/** Configuration must never become payload or overwrite managed source files. */
export async function assertConfigOutsideRoots(config: RepoLibConfig, options: ConfigPathOptions = {}): Promise<void> {
	const configPath = getConfigPath(options);
	const canonical = await canonicalizePath(configPath);
	// Reads follow the final symlink, while a staging rename replaces the entry
	// in its parent. Those locations can be on opposite sides of a managed root.
	const locations = [configPath];
	if (canonical !== configPath) {
		locations.push(canonical, path.join(await canonicalizePath(path.dirname(configPath)), path.basename(configPath)));
	}
	for (const root of [config.libraryRoot, config.worktreeRoot]) {
		if (locations.some(location => isPathInside(root, location))) {
			throw new ConfigError(
				'Configuration must be stored outside the library and worktree roots. Move the config file and update REPO_LIB_CONFIG.',
				'CONFIG_PATH_INVALID',
			);
		}
	}
}

/** Reject devices and FIFOs before reads can block or replacement can remove them. */
async function assertConfigFile(configPath: string, allowMissing = false): Promise<void> {
	try {
		if (!(await stat(configPath)).isFile()) {
			throw new ConfigError(`Configuration at "${configPath}" must be a regular file.`);
		}
	} catch (error) {
		if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
}

export async function loadConfig(options: ConfigPathOptions = {}): Promise<RepoLibConfig> {
	const configPath = getConfigPath(options);
	let raw: string;
	try {
		await assertConfigFile(configPath);
		raw = decodePathBytes(await readFile(configPath));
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

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (error) {
		throw new ConfigError(`Configuration at "${configPath}" is not valid JSON.`, 'CONFIG_INVALID', {cause: error});
	}

	validateConfig(parsed);
	// Projects are already validated and their stored order is preserved below.
	// Only roots need canonicalization; rebuilding the registry would sort and
	// validate every project again, then discard all of that work.
	const canonical = await createConfig({
		libraryRoot: parsed.libraryRoot,
		worktreeRoot: parsed.worktreeRoot,
	});
	await assertConfigOutsideRoots(canonical, options);

	if (canonical.libraryRoot !== parsed.libraryRoot || canonical.worktreeRoot !== parsed.worktreeRoot) {
		throw new ConfigError(`Configuration at "${configPath}" contains non-canonical root paths.`);
	}

	return parsed;
}

export async function saveConfig(
	config: RepoLibConfig | CreateConfigOptions,
	options: ConfigPathOptions = {},
	previousConfig?: RepoLibConfig | null,
): Promise<RepoLibConfig> {
	const normalized = await createConfig(config);
	await assertConfigOutsideRoots(normalized, options);
	const configPath = getConfigPath(options);
	const directory = path.dirname(configPath);
	// Registration is a read-modify-write operation; never replace newer settings
	// with the configuration loaded before an interactive prompt.
	const assertUnchanged = async (): Promise<void> => {
		if (previousConfig === undefined) return;
		if (previousConfig === null) {
			await assertConfigFile(configPath, true);
			if (await configExists(options))
				throw new ConfigError(
					'Initialization cannot replace an existing configuration. Choose another REPO_LIB_CONFIG path or back up and move the existing file first.',
				);
			return;
		}
		try {
			if (isDeepStrictEqual(await loadConfig(options), previousConfig)) return;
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
		await assertConfigFile(configPath, true);
		await mkdir(directory, {recursive: true, mode: 0o700});
		await replaceFileAtomic(configPath, async temporaryPath => {
			await writeFile(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, {
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
			});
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

	return normalized;
}

/** Read-only validation useful to callers that need clear missing-root errors. */
export async function assertConfiguredRootsExist(config: RepoLibConfig): Promise<void> {
	for (const [label, root] of [
		['library', config.libraryRoot],
		['worktree', config.worktreeRoot],
	] as const) {
		await assertOutsideGitAdministration(root, label === 'library');
		try {
			const rootStat = await stat(root);
			if (!rootStat.isDirectory()) {
				throw new ConfigError(`The configured ${label} root is not a directory: "${root}".`);
			}
		} catch (error) {
			if (error instanceof ConfigError) {
				throw error;
			}
			throw new ConfigError(`The configured ${label} root is unavailable: "${root}".`, 'CONFIG_PATH_INVALID', {
				cause: error,
			});
		}
	}
}
