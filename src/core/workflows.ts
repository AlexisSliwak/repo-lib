import {activeVault, assertMounted, inVault, staleReview} from './vault-context.js';
import {
	profileRegistration,
	setupFingerprint,
	withVault,
	VaultSession,
	prepareVault,
	credentialExclusions,
} from './vault-session.js';
import {libraryMkdir, libraryRead} from './vault-io.js';
import {createHash, randomUUID} from 'node:crypto';
import {compareLinked, fileDigest, type LinkChange} from './linked-files.js';
import {isDeepStrictEqual} from 'node:util';
import {isVaultRequest, type VaultRequest} from './requests.js';
import {vaultId} from './vault-keyring.js';
import {
	prepareTransfer,
	snapshot,
	sameSnapshot,
	registry as backupRegistry,
	copySnapshot,
	applyTransfer,
	transferText,
	type Transfer,
} from './backups.js';
import {
	applyProfileSwitch,
	inspectProfileFile,
	matches,
	verifyProfileFile,
	verifyProfileFiles,
	writeProfileFile,
	type ProfileWrite,
} from './profile-files.js';
import {
	isProfileRequest,
	type ProfileRequest,
	type ProjectRequest,
	type RestoreSource,
	type WorkspaceRequest,
} from './requests.js';
import {
	SHARED,
	assertLayer,
	fileLayer,
	inventory,
	switchInventories,
	layerExclusions,
	libraryLayers,
	profileRoot,
	projectProfiles,
	removalKey,
	type ProfileView,
	type Inventory,
	type LibraryLayer,
} from './profiles.js';
import {lstat, mkdir, readdir, realpath, rename, rm, rmdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	type ConfigPathOptions,
	type VaultBinding,
	type WorkspaceRegistry,
	type ConfigFile,
	type WorkspaceSummary,
	getConfigPath,
	ConfigError,
	type RepoLibConfig,
	type ProjectProfile,
	normalizeProfileName,
	normalizeProjectRelativePath,
	projectBoundaries,
	normalizeWorkspaceName,
	activeConfig,
	workspaceRegistry,
	workspaceSummary,
	withWorkspace,
	validateWorkspaceRegistry,
	assertWorkspaceIsolation,
	protectedWorkspaceRoots,
	assertCanonicalConfig,
	assertConfiguredRootsExist,
	assertConfigOutsideRoots,
	canonicalizePath,
	createConfig,
	loadConfig as readConfig,
	loadConfigFile,
	lockWorkspace as lockConfig,
	saveConfig,
	saveWorkspaceRegistry,
	validateConfig,
} from './config.js';
import {CancelledError, RepoLibError, RecoveryRequiredError} from './errors.js';
import {connectionAddress, displayRemoteAddress} from './remote-url.js';
import {drainAll, limitConcurrency, mapConcurrent, sharePending} from './concurrency.js';
import {
	assertSafePath,
	assertOutsideGitAdministration,
	addPayloadPath,
	getPathType,
	payloadInspector,
	collectSelectedFiles,
	copyFileAtomic,
	captureCopyState,
	assertCopyState,
	sameFileState,
	type CopyFileState,
	type FileState,
	maxReviewBytes,
	METADATA_CONCURRENCY,
	concurrentChecks,
	traversalChecks,
	type DirectoryChecks,
	readReviewText,
	crossesNestedGitWorktree,
	filesEqual,
	planTrackedLibraryCleanup,
	assertSameCleanupPlan,
	removeTrackedLibraryPaths,
	walkRegularFiles,
} from './filesystem.js';
import {
	createNestedProjectMatcher,
	decodePathBytes,
	fromPortablePath,
	isPathInside,
	isReservedPayloadPath,
	PROFILE_DIRECTORY,
	VAULT_DIRECTORY,
	rootsOverlap,
	isWellFormedUnicode,
	hasWindowsStreamPath,
	payloadPathIdentity,
	sortPayloadPaths,
} from './path-policy.js';
import {
	checkoutTrackedPathMatcher,
	discoverGitRepositories,
	findGitRoot,
	getRemotes,
	effectiveAddress,
	fetchTrackingBranch,
	GitRepositoryNotFoundError,
	checkPullSource,
	hasCleanTrackedWorktree,
	localBranchDistance,
	hasLocalCommit,
	assertPullSnapshot,
	PullPreflightError,
	readBranchTracking,
	runGit,
	getTrackedFileSet,
	getUntrackedNonIgnoredFiles,
	getUntrackedNonIgnoredFileSet,
	pullFastForward,
	type GitRemote,
} from './git.js';
import {readRemoteMarker, writeRemoteMarker} from './markers.js';
import {
	assertRegisteredProjectIdentity,
	getProjectBoundaries,
	getNestedProjects,
	isRegisteredProject,
	isArchivedProject,
	projectPaths,
	relativeProjectPath,
	resolveCurrentProject,
	type ProjectContext,
} from './projects.js';

async function loadConfig(options: ConfigPathOptions) {
	const config = await readConfig(options);
	assertMounted(config);
	return config;
}

// All writers use the same order. The local configuration lock covers selection
// and Git. SQLite orders library access even across unrelated configurations.
async function lockWorkspace(options: ConfigPathOptions) {
	const local = await lockConfig(options);
	const session = activeVault();
	try {
		await session?.begin();
		return {
			async commit() {
				await session?.commit();
			},
			async [Symbol.asyncDispose]() {
				try {
					session?.rollback();
				} finally {
					await local[Symbol.asyncDispose]();
				}
			},
		};
	} catch (error) {
		try {
			session?.rollback();
		} finally {
			await local[Symbol.asyncDispose]();
		}
		throw error;
	}
}

export interface SelectOption {
	label: string;
	value: string;
	detail?: string;
}
export interface TextField {
	initial?: string;
	detail?: string;
	localRepository?: boolean;
}
const addressField = {
	initial: '',
	localRepository: true,
	detail: 'Use a fetch URL without a password, token or query string. You can also choose a local Git repository.',
};

/** Only display fields cross the desktop boundary. A transfer always covers the entire snapshot. */
export interface TransferReview {
	files: {project: string; file: string; scope: string; size: string}[];
}

export interface WorkflowUi {
	readonly vaultKeys?: import('./vault-keyring.js').VaultKeyring;
	/** Setup is private from the first encrypted choice, even with file credentials. */
	onVaultSetup?(): void;
	secret?(message: string, minimumCharacters?: number): Promise<string>;
	readonly signal?: AbortSignal;
	text(message: string, placeholder?: string, field?: TextField): Promise<string>;
	select(message: string, options: readonly SelectOption[]): Promise<string>;
	confirm(message: string, acceptLabel?: string): Promise<boolean>;
	reviewTransfer?(message: string, label: string, plan: TransferReview): Promise<boolean>;
	/** A reviewer can accept the whole plan, decline, or return the exact files to apply. */
	reviewSync?(plan: SyncReview, preview: ReadReviewFile): Promise<boolean | string[]>;
	info(message: string): void;
	warn(message: string): void;
	success(message: string): void;
	/** Replace a busy message without logging filenames or retaining progress history. */
	progress?(message: string): void;
	busy<T>(message: string, operation: () => Promise<T>): Promise<T>;
}

export interface SyncReview {
	linkedFiles?: string[];
	atRisk?: string[];
	/** In a linked review, create and replace go to this checkout. */
	publish?: string[];
	remember?: string[];
	direction: 'store' | 'restore' | 'linked';
	sourceRoot: string;
	destinationRoot: string;
	create: string[];
	replace: string[];
	removeFromLibrary: string[];
	/** Profile changes have a single outcome, so a partial switch is invalid. */
	profileChange?: {
		label: string;
		explanation: string;
		operation: 'switch' | 'customize' | 'duplicate' | 'share' | 'reset';
	};
	removeFromWorktree?: string[];
	labels?: Record<string, string>;
	/** Stable owner IDs for profile-specific copies. All other copies are Shared. */
	copyProfiles?: Record<string, string>;
	notice?: string;
}

export function isReviewSelection(plan: SyncReview, value: unknown): value is string[] {
	const paths = [
		...plan.create,
		...plan.replace,
		...(plan.publish ?? []),
		...(plan.remember ?? []),
		...plan.removeFromLibrary,
		...(plan.removeFromWorktree ?? []),
	];
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.length > paths.length ||
		(plan.profileChange && value.length !== paths.length)
	)
		return false;
	const available = new Set(paths);
	for (const file of value) {
		if (typeof file !== 'string' || !available.delete(file)) return false;
	}
	return true;
}

export type ReviewContents = {beforeBytes: number | null; afterBytes: number | null} & (
	| {kind: 'text'; before: string; after: string}
	| {kind: 'binary' | 'large'}
);
export type ReadReviewFile = (relativePath: string, signal: AbortSignal) => Promise<ReviewContents>;

export interface WorkflowOptions extends ConfigPathOptions {
	cwd?: string;
	/** Desktop selections name an exact checkout. CLI callers may start in any subdirectory. */
	selectedProject?: {
		vault?: import('./config.js').VaultBinding;
		root: string;
		libraryRoot: string;
		worktreeRoot: string;
		activeProfile?: string;
		profiles?: readonly ProjectProfile[];
	};
}

function checkSelectedProject(options: WorkflowOptions, config: RepoLibConfig, gitRoot: string): void {
	const selected = options.selectedProject;
	if (
		selected &&
		(selected.root !== gitRoot ||
			!isDeepStrictEqual(selected.vault, config.vault) ||
			selected.libraryRoot !== config.libraryRoot ||
			selected.worktreeRoot !== config.worktreeRoot)
	) {
		throw new RepoLibError(
			'The selected project or workspace changed. Reload the library and select the project again.',
		);
	}
}

export interface SyncSummary {
	copied: string[];
	removed: string[];
	skipped: string[];
	notSelected?: string[];
}

interface ActiveProject<Context = ProjectContext> {
	config: RepoLibConfig;
	options: WorkflowOptions;
	context: Context;
	remoteUrl?: string;
	verifyRestore?: () => Promise<void>;
	gitUpdated?: boolean;
	inventory?: Inventory;
	checkOwner(checks?: DirectoryChecks, options?: {skipSafePath?: boolean}): Promise<void>;
}

interface PlannedCopy {
	/** Kept in the operation, never sent to a renderer or status report. */
	comparison?: Awaited<ReturnType<typeof compareLinked>>;
	relativePath: string;
	layer: LibraryLayer;
	state: CopyFileState;
}

// At most eight comparison file handles and eight 1 MiB read buffers at once.
const COPY_PLAN_CONCURRENCY = 4;

function layerFor(active: ActiveProject, relative: string): LibraryLayer {
	return active.inventory ? fileLayer(active.inventory, relative) : {root: active.context.libraryPath};
}

function checkProfileSelection(config: RepoLibConfig, project: string, options: WorkflowOptions) {
	const expected = options.selectedProject;
	if (!expected || (expected.activeProfile === undefined && !expected.profiles)) return;
	const profiles = projectProfiles(config, project);
	if (
		expected.activeProfile !== undefined &&
		(profiles.find(entry => entry.active)?.id ?? '') !== expected.activeProfile
	)
		throw new RepoLibError('The active profile changed. Reload the project before continuing.');
	// A profile name can refer to a different saved copy after a rename.
	if (expected.profiles && !isDeepStrictEqual(expected.profiles, profiles))
		throw new RepoLibError('The project profiles changed. Reload the project before continuing.');
}

async function checkoutGuard(root: string, libraryRoot?: string) {
	const readOwner = (checks?: DirectoryChecks) =>
		drainAll([
			libraryRoot
				? checks
					? checks.directoryIdentity(libraryRoot, 'Library')
					: readDirectoryIdentity(libraryRoot, 'Library')
				: Promise.resolve(undefined),
			checks ? checks.directoryIdentity(root, 'Checkout') : readDirectoryIdentity(root, 'Checkout'),
			lstat(path.join(root, '.git'), {bigint: true}),
		]);
	const [library, checkout, git] = await readOwner();
	return async (checks?: DirectoryChecks, options?: {skipSafePath?: boolean}) => {
		if (!options?.skipSafePath) await assertSafePath(root, root, {allowRoot: true, allowMissing: false, checks});
		const [storage, now, metadata] = await readOwner(checks);
		if (storage?.dev !== library?.dev || storage?.ino !== library?.ino)
			throw new RepoLibError('The library directory changed during review. Reload the project and try again.');
		if (
			now.dev !== checkout.dev ||
			now.ino !== checkout.ino ||
			metadata.dev !== git.dev ||
			metadata.ino !== git.ino ||
			(git.isFile() && (git.ctimeNs !== metadata.ctimeNs || git.size !== metadata.size))
		) {
			throw new RepoLibError('The selected checkout changed during review. Reload the project and try again.');
		}
	};
}

// A different checkout can occupy the same path while a source picker is open.
async function verifyRegistration(
	gitRoot: string,
	remotes: readonly GitRemote[],
	checkOwner: () => Promise<void>,
	signal?: AbortSignal,
) {
	await checkOwner();
	if (!isDeepStrictEqual(await getRemotes({gitRoot}, signal), remotes))
		throw new RepoLibError('Git remotes changed during setup. Review the restore source and try again.');
	await checkOwner();
	signal?.throwIfAborted();
}

function expandHome(input: string): string {
	if (input === '~') {
		return homedir();
	}
	if (input.startsWith(`~${path.sep}`) || input.startsWith('~/')) {
		return path.join(homedir(), input.slice(2));
	}
	return input;
}

async function withCwd(options: WorkflowOptions): Promise<string> {
	if (options.cwd !== undefined && path.isAbsolute(options.cwd)) return path.resolve(options.cwd);
	const cwd = decodePathBytes(await realpath('.', {encoding: 'buffer'}));
	return path.resolve(cwd, options.cwd ?? '.');
}

async function readDirectoryIdentity(target: string, label: string) {
	let value;
	try {
		value = await lstat(target, {bigint: true});
	} catch (error) {
		throw new RepoLibError(`${label} does not exist: "${target}".`, 1, {cause: error});
	}
	if (!value.isDirectory() || value.isSymbolicLink()) {
		throw new RepoLibError(`${label} must be a real directory, not a link: "${target}".`);
	}
	return value;
}

async function ensureDirectory(target: string, label: string) {
	try {
		await mkdir(target, {recursive: true});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw new RepoLibError(`Cannot create ${label.toLowerCase()}: "${target}".`, 1, {
				cause: error,
			});
		}
	}
	return readDirectoryIdentity(target, label);
}

async function assertInitDirectoryIdentity(
	target: string,
	expected: {dev: bigint; ino: bigint},
	label: string,
): Promise<void> {
	await assertSafePath(target, target, {allowRoot: true, allowMissing: false});
	const current = await readDirectoryIdentity(target, label);
	if (current.dev !== expected.dev || current.ino !== expected.ino) {
		throw new RepoLibError(`${label} changed during initialization. Inspect the directory before retrying.`);
	}
}

async function assertLibraryDestination(target: string): Promise<boolean> {
	try {
		const value = await lstat(target);
		if (!value.isDirectory() || value.isSymbolicLink()) {
			throw new RepoLibError(`Library destination must be a real directory: "${target}".`);
		}
		const entries = await readdir(target);
		if (entries.length > 0) {
			throw new RepoLibError(`Library destination must be empty: "${target}".`);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

function uniqueRemotes(remotes: readonly GitRemote[]): GitRemote[] {
	const seen = new Set<string>();
	return remotes.filter(remote => {
		const key = `${remote.name}\0${remote.url}`;
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}

function assertMarkerAddress(address: string) {
	if (displayRemoteAddress(address) !== address) {
		throw new RepoLibError(
			'Choose a fetch address without embedded credentials or hidden parameters. Update the remote in Git and use a credential helper or SSH agent, then retry.',
		);
	}
}

async function selectRemote(
	ui: WorkflowUi,
	remotes: readonly GitRemote[],
	message = 'Select the remote repository to associate with this project',
): Promise<GitRemote> {
	const candidates = uniqueRemotes(remotes);
	if (candidates.length === 0) {
		throw new RepoLibError('No Git remotes are available.');
	}
	if (candidates.length === 1) {
		return candidates[0]!;
	}
	const value = await ui.select(
		message,
		candidates.map((remote, index) => ({
			label: `${remote.name} — ${displayRemoteAddress(remote.url)}`,
			value: String(index),
		})),
	);
	const chosen = candidates[Number(value)];
	if (chosen === undefined) {
		throw new RepoLibError('The selected Git remote is no longer available.');
	}
	return chosen;
}

async function activeProject(
	ui: WorkflowUi,
	options: WorkflowOptions,
	join?: {config: RepoLibConfig; project: string; file: string},
): Promise<ActiveProject<Omit<ProjectContext, 'nestedProjects'>>> {
	ui.signal?.throwIfAborted();
	let config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const cwd = await withCwd(options);
	const gitRoot = await findGitRoot(cwd, ui.signal);
	checkSelectedProject(options, config, gitRoot);
	const relativePath = relativeProjectPath(config, gitRoot);
	if (isArchivedProject(config, relativePath))
		throw new RepoLibError('This project is archived. Use "repo-lib project unarchive" before registering or syncing.');
	checkProfileSelection(config, relativePath, options);
	if (join && (!config.vault || join.project !== relativePath || !isDeepStrictEqual(config, join.config)))
		throw staleReview();
	// Validate native containment before a lexical mapping can pair one project's
	// payload paths with a distinct Unicode-folding sibling's Git index.
	await assertSafePath(config.worktreeRoot, gitRoot, {allowRoot: true, allowMissing: false});
	await assertRegisteredProjectIdentity(config, relativePath);
	const paths = projectPaths(config, relativePath);
	const checkOwner = await checkoutGuard(gitRoot, config.libraryRoot);

	await assertLibraryProjectPath(config, paths.libraryPath);
	ui.signal?.throwIfAborted();
	if (!config.vault) await libraryMkdir(paths.libraryPath, {recursive: true, mode: 0o700});
	const [remotes, markerUrl] = await drainAll([
		getRemotes({gitRoot}, ui.signal),
		readRemoteMarker(paths.libraryPath),
	] as const);
	ui.signal?.throwIfAborted();
	let remoteUrl = markerUrl;

	if (remoteUrl !== undefined && !remotes.some(remote => remote.url === remoteUrl)) {
		throw new RepoLibError(
			`The URL in "${path.join(paths.libraryPath, 'remote-repo.txt')}" does not match any configured Git remote.`,
		);
	}

	const chosen = remoteUrl === undefined && remotes.length > 0 ? await selectRemote(ui, remotes) : undefined;
	if (chosen) {
		assertMarkerAddress(chosen.url);
		remoteUrl = chosen.url;
	}
	ui.signal?.throwIfAborted();
	const registering = !isRegisteredProject(config, relativePath);
	if (join) {
		if (!registering) throw staleReview();
		await activeVault()!.checkFresh();
		await confirmOrCancel(
			ui,
			[
				'Register ' +
					transferText(JSON.stringify(relativePath)) +
					' to join ' +
					transferText(JSON.stringify(join.file)) +
					'?',
				remoteUrl
					? 'Save restore address ' + displayRemoteAddress(remoteUrl) + '.'
					: 'This is a local-only project. Tracked source is not backed up.',
				'Registration stays in place if you decline the separate file review. No checkout files will change.',
			].join('\n'),
			'Register project',
		);
		ui.signal?.throwIfAborted();
	}
	if (chosen || registering) {
		await using _lock = await lockWorkspace(options);
		if (!isDeepStrictEqual(await loadConfig(options), config))
			throw new RepoLibError('Configuration changed during remote selection. Reload before registering.');
		await verifyRegistration(gitRoot, remotes, checkOwner, ui.signal);
		await assertLibraryProjectPath(config, paths.libraryPath);
		if (config.vault) {
			if (registering) activeVault()!.tree.checkProjectOwnership([...projectBoundaries(config), relativePath]);
			await libraryMkdir(paths.libraryPath, {recursive: true});
		}
		if (chosen) {
			try {
				await writeRemoteMarker(paths.libraryPath, chosen.url, {exclusive: true});
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
					throw new RepoLibError(
						'Remote association changed during registration; its current contents were preserved. Retry after other writers have stopped.',
						1,
						{cause: error},
					);
				}
				throw error;
			}

			ui.info('Associated ' + relativePath + ' with ' + chosen.name + '.');
		} else if ((await readRemoteMarker(paths.libraryPath)) !== markerUrl) {
			throw new RepoLibError('Remote association changed during registration. Reload before registering.');
		}
		ui.signal?.throwIfAborted();
		await _lock.commit();
		if (registering)
			config = await saveConfig({...config, projects: [...config.projects, relativePath]}, options, config);
	} else await assertLibraryProjectPath(config, paths.libraryPath);

	return {
		config,
		options,
		context: {
			...paths,
			gitRoot,
		},
		checkOwner,
		...(remoteUrl === undefined ? {} : {remoteUrl}),
	};
}

/** Explicit desktop registration shares the first-use registration path with sync commands. */
export async function registerWorkflow(ui: WorkflowUi, options: WorkflowOptions): Promise<string> {
	return withVault(ui, options, async () => {
		const project = await activeProject(ui, options);
		if (!project.remoteUrl) ui.warn('Local-only project. Its tracked source is not backed up by repo-lib.');
		ui.success(`Registered ${project.context.relativePath}.`);
		return project.context.relativePath;
	});
}

/** Read configuration independently of sync registration so a stale association is repairable. */
async function repositorySettings(options: WorkflowOptions, signal?: AbortSignal) {
	const config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, signal);
	checkSelectedProject(options, config, context.gitRoot);
	await assertLibraryProjectPath(config, context.libraryPath);
	const readGitDirectory = async () => {
		const {stdout} = await runGit(context, ['rev-parse', '--is-shallow-repository', '--absolute-git-dir'], {
			signal,
			localOnly: true,
		});
		// Git directory names may themselves contain newlines.
		const output = decodePathBytes(stdout);
		const prefix = /^(true|false)\r?\n/u.exec(output);
		if (!prefix) throw new RepoLibError('Cannot read the local Git directory and history state.');
		const gitDirectory = await readDirectoryIdentity(
			output.slice(prefix[0].length).replace(/\r?\n$/u, ''),
			'Git directory',
		);
		return {gitDirectory, shallow: prefix[1] === 'true'};
	};
	const [marker, remotes, tracking, directory, details] = await drainAll([
		readRemoteMarker(context.libraryPath),
		getRemotes(context, signal),
		readBranchTracking(context, signal),
		readDirectoryIdentity(context.gitRoot, 'Checkout'),
		readGitDirectory(),
	] as const);
	return {config, context, marker, remotes: uniqueRemotes(remotes), tracking, directory, ...details};
}

const secondaryUrl =
	'Git tracks the first fetch URL of a named remote. Add a separate remote name for this URL to set its upstream.';

function firstFetchUrls(remotes: readonly GitRemote[]) {
	const first = new Map<string, GitRemote>();
	for (const remote of remotes) if (!first.has(remote.name)) first.set(remote.name, remote);
	return first;
}

export interface RepositoryInfo {
	branch: string | null;
	upstream: string | null;
	distance?: {ahead: number; behind: number};
	upstreamHint?: string;
	source: string | null;
	remotes: {
		name: string;
		address: string;
		selected: boolean;
		selectable: boolean;
		branchRemote: boolean;
		primary: boolean;
	}[];
	status: string;
	ready: boolean;
}

function selectableAddress(url: string) {
	try {
		return displayRemoteAddress(url) === connectionAddress(url);
	} catch (error) {
		if (error instanceof RepoLibError) return false;
		throw error;
	}
}

export async function repositoryInfoWorkflow(
	options: WorkflowOptions,
	signal?: AbortSignal,
	ui?: WorkflowUi,
): Promise<RepositoryInfo & {profileId: string | undefined}> {
	return withVault(ui ?? (signal ? {signal} : {}), options, async () => {
		const {config, context, marker, remotes, tracking, shallow} = await repositorySettings(options, signal);
		const primary = firstFetchUrls(remotes);
		// Remote names can contain slashes. The upstream's display name is ambiguous.
		const branchRemote = tracking.remoteConfig.at(-1);
		const urls = remotes.map(remote => ({
			name: remote.name,
			address: displayRemoteAddress(remote.url),
			selected: remote.url === marker,
			selectable: selectableAddress(remote.url),
			branchRemote: branchRemote !== '.' && remote.name === branchRemote,
			primary: primary.get(remote.name) === remote,
		}));
		const usable = urls.some(remote => remote.selectable);
		const repair = 'Update a URL in Git or add a remote before choosing a restore source.';
		let status = !urls.length
			? 'Local only. Restore copies private files without updating tracked source.'
			: usable
				? 'Choosing a restore source saves its URL for this project. Your Git remotes and branch upstream stay unchanged.'
				: 'No usable fetch URL. ' + repair;
		let ready = false;
		// Neither local read depends on the other.
		const measuring =
			tracking.branch && tracking.upstream ? localBranchDistance(context, signal, shallow) : Promise.resolve(undefined);
		const checkSource = async () => {
			if (!marker || !urls.some(remote => remote.selected)) return undefined;
			try {
				await checkPullSource(
					context,
					marker,
					await hasCleanTrackedWorktree(context, signal),
					tracking,
					signal,
					remotes,
				);
				return undefined;
			} catch (error) {
				if (!(error instanceof PullPreflightError)) throw error;
				return error;
			}
		};
		const [unready, distance] = await drainAll([checkSource(), measuring]);
		if (marker && !urls.some(remote => remote.selected))
			status = 'Saved source is missing from Git. ' + (usable ? 'Choose a configured restore source.' : repair);
		else if (marker) {
			status = unready?.message ?? 'Local checks passed. Restore will check the remote for a fast-forward.';
			ready = !unready;
		}
		let upstreamHint: string | undefined;
		if (!tracking.branch) upstreamHint = 'Check out a local Git branch first.';
		else if (!urls.length) upstreamHint = 'Add a remote before setting the upstream.';
		else if (!usable) upstreamHint = 'Setting an upstream requires a usable fetch URL.';
		else if (!urls.some(remote => remote.selected && remote.selectable))
			upstreamHint = 'Choose a restore source before setting the upstream.';
		else if (![...primary.values()].some(remote => remote.url === marker)) upstreamHint = secondaryUrl;
		// A successful comparison already resolved both commits locally.
		else if (!distance && !(await hasLocalCommit(context, signal)))
			upstreamHint = 'A local commit is required. Check your checkout before setting its upstream.';
		return {
			profileId: projectProfiles(config, context.relativePath).find(item => item.active)?.id,
			...(distance && {distance}),
			...(upstreamHint && {upstreamHint}),
			branch: tracking.branch ?? null,
			upstream: tracking.upstream ?? null,
			source: marker ? displayRemoteAddress(marker) : null,
			remotes: urls,
			status,
			ready,
		};
	});
}

async function checkedAddress(
	cwd: string | {gitRoot: string},
	input: string,
	options: WorkflowOptions,
	signal?: AbortSignal,
) {
	const address = connectionAddress(input);
	const effective = connectionAddress(await effectiveAddress(cwd, address, signal));
	if (address !== effective && (await effectiveAddress(cwd, effective, signal)) !== effective) {
		throw new RepoLibError('Git would redirect this source again. Choose its final fetch URL.');
	}
	const local = /^file:\/\//iu.test(effective) ? fileURLToPath(effective) : effective;
	if (path.isAbsolute(local)) {
		const source = await canonicalizePath(local);
		const libraries = await protectedWorkspaceRoots(await loadConfigFile(options), true);
		if (libraries.some(root => isPathInside(root, source, {allowEqual: true})))
			throw new RepoLibError('Choose a Git source outside the private library of every workspace.');
	}
	return {address, effective};
}

export async function configureRemoteWorkflow(
	ui: WorkflowUi,
	action: 'addRemote' | 'chooseRemote' | 'setUpstream',
	options: WorkflowOptions,
	source?: RestoreSource,
) {
	return withVault(ui, options, async () => {
		if (source && action !== 'chooseRemote') throw new RepoLibError('Choose a restore source separately.');
		const initial = await repositorySettings(options, ui.signal);
		const {context, config, marker} = initial;
		const current = async () => {
			const fresh = await repositorySettings(options, ui.signal);
			if (
				fresh.config.libraryRoot !== config.libraryRoot ||
				fresh.config.worktreeRoot !== config.worktreeRoot ||
				fresh.context.gitRoot !== context.gitRoot ||
				fresh.directory.dev !== initial.directory.dev ||
				fresh.directory.ino !== initial.directory.ino ||
				fresh.gitDirectory.dev !== initial.gitDirectory.dev ||
				fresh.gitDirectory.ino !== initial.gitDirectory.ino ||
				fresh.marker !== marker
			)
				throw new RepoLibError('Project or restore source changed. Reopen repository settings.');
			ui.signal?.throwIfAborted();
			return fresh;
		};
		if (action === 'addRemote') {
			const name = await ui.text('Remote name', 'origin', {initial: initial.remotes.length ? '' : 'origin'});
			if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(name) || name.endsWith('.lock') || name.includes('..')) {
				throw new RepoLibError('Use a Git remote name made of letters, digits, dots, underscores or dashes.');
			}
			if (initial.remotes.some(remote => remote.name === name))
				throw new RepoLibError('That remote name already exists.');
			const input = await ui.text(
				'Repository URL or absolute local path',
				'https://host/team/project.git',
				addressField,
			);
			const {address, effective} = await checkedAddress(context, input, options, ui.signal);
			await confirmOrCancel(
				ui,
				`Add "${name}" pointing to "${displayRemoteAddress(effective)}" in "${context.worktreePath}"? This saves the remote in Git configuration shared by linked worktrees.`,
				'Add remote',
			);
			await using _lock = await lockWorkspace(options);
			const fresh = await current();
			if (
				fresh.remotes.some(remote => remote.name === name) ||
				(await checkedAddress(context, address, options, ui.signal)).effective !== effective
			) {
				throw new RepoLibError('Remote settings changed. Review the address again.');
			}
			await runGit(context, ['remote', 'add', '--', name, address], {signal: ui.signal});
			ui.success(`Added Git remote "${name}".`);
			return;
		}
		const optionsForAction =
			action === 'chooseRemote'
				? initial.remotes
				: [...firstFetchUrls(initial.remotes).values()].filter(remote => remote.url === marker);
		if (!optionsForAction.length) {
			if (action === 'setUpstream' && initial.remotes.some(remote => remote.url === marker))
				throw new RepoLibError(secondaryUrl);
			throw new RepoLibError('Add a Git remote and choose its restore source first.');
		}
		const chosen = source
			? optionsForAction.find(remote => remote.name === source.remote && remote.url === source.address)
			: await selectRemote(ui, optionsForAction, 'Choose a Git remote and fetch URL');
		if (!chosen) throw new RepoLibError('The chosen remote changed. Review the settings again.');
		assertMarkerAddress(chosen.url);
		const checkRemote = async () => {
			const fresh = await current();
			if (!fresh.remotes.some(remote => remote.name === chosen.name && remote.url === chosen.url))
				throw new RepoLibError('The chosen remote changed. Review the settings again.');
			return fresh;
		};
		if (action === 'chooseRemote') {
			if (chosen.url === marker) {
				ui.info('This URL is already the restore source.');
				return;
			}
			const approved = await checkedAddress(context, chosen.url, options, ui.signal);
			if (approved.effective !== chosen.url)
				throw new RepoLibError('Git would reinterpret this source. Use an unambiguous fetch URL.');
			await confirmOrCancel(
				ui,
				`Use "${chosen.name}" (${displayRemoteAddress(chosen.url)}) as the restore source for "${context.relativePath}"? The Git branch and upstream stay as configured.`,
				'Use this source',
			);
			await using _lock = await lockWorkspace(options);
			await checkRemote();
			if ((await checkedAddress(context, chosen.url, options, ui.signal)).effective !== chosen.url)
				throw new RepoLibError('The fetch address changed. Review the source again.');
			await writeRemoteMarker(
				context.libraryPath,
				chosen.url,
				marker === undefined
					? {exclusive: true}
					: {
							beforeReplace: async () => {
								await checkRemote();
							},
						},
			);
			await _lock.commit();
			ui.success(`Saved the restore source for "${context.relativePath}".`);
			return;
		}
		const branch = initial.tracking.branch;
		if (!branch) throw new RepoLibError('Check out a local branch before setting an upstream.');
		if (!(await hasLocalCommit(context, ui.signal)))
			throw new RepoLibError('The local branch needs a commit available locally before it can track an upstream.');
		const target = await ui.text(`Remote branch on ${chosen.name}`, branch, {initial: branch});
		const verifyTracking = async () => {
			const fresh = await checkRemote();
			if (fresh.remotes.find(remote => remote.name === chosen.name)?.url !== chosen.url) {
				throw new RepoLibError(secondaryUrl);
			}
			if (
				fresh.tracking.branch !== branch ||
				!isDeepStrictEqual(fresh.tracking.remoteConfig, initial.tracking.remoteConfig) ||
				!isDeepStrictEqual(fresh.tracking.mergeConfig, initial.tracking.mergeConfig)
			)
				throw new RepoLibError('Branch or upstream changed. Review the settings again.');
			const checked = await checkedAddress(context, chosen.url, options, ui.signal);
			if (checked.effective !== checked.address)
				throw new RepoLibError('Git would reinterpret this source. Use an unambiguous fetch URL.');
		};
		await confirmOrCancel(
			ui,
			`Fetch "${target}" from "${displayRemoteAddress(chosen.url)}" and set "${branch}" to track "${chosen.name}/${target}"? This also changes the default upstream used by Git outside Repo Lib.`,
			'Set upstream',
		);
		await verifyTracking();
		const ref = await ui.busy('Fetching the selected branch', () =>
			fetchTrackingBranch(context, chosen, target, ui.signal),
		);
		await using _lock = await lockWorkspace(options);
		await verifyTracking();
		await runGit(context, ['branch', '--set-upstream-to=' + ref, '--', branch], {signal: ui.signal});
		ui.success(`"${branch}" now tracks "${chosen.name}/${target}".`);
	});
}

const archiveNotice =
	'Archiving saves version 3 of this workspace. Older desktop and CLI builds cannot open it until all projects are unarchived.';

export async function projectWorkflow(
	ui: WorkflowUi,
	request: ProjectRequest,
	options: WorkflowOptions = {},
	expected?: RepoLibConfig,
): Promise<string | undefined> {
	return withVault(ui, options, async () => {
		const config = await loadConfig(options);
		if (expected && !isDeepStrictEqual(config, expected)) throw staleReview();
		const archived = config.archivedProjects ?? [];
		if (request.action === 'list') {
			for (const id of config.projects) ui.info(transferText(id));
			for (const id of archived) ui.info(transferText(id) + ' · archived');
			if (!config.projects.length && !archived.length) ui.info('No registered projects.');
			return;
		}
		const {action, target} = request;
		if (!(action === 'unarchive' ? archived : config.projects).includes(target))
			throw new RepoLibError('Choose an exact project path from "repo-lib project list" in the appropriate state.');
		await assertConfiguredRootsExist(config);
		if (action === 'reclone') return cloneCheckout(ui, config, options, {config, name: target});
		if (action === 'move') return reconnectProject(ui, config, target, request.destination, options);
		const archive = action === 'archive';
		const name = transferText(JSON.stringify(target));
		const verb = archive ? 'Archive' : 'Unarchive';
		const next = {
			...config,
			projects: archive ? config.projects.filter(id => id !== target) : [...config.projects, target],
			archivedProjects: archive ? [...archived, target] : archived.filter(id => id !== target),
		};
		await confirmOrCancel(
			ui,
			[
				`${verb} ${name}?`,
				archive
					? 'Exclude this project and all its profiles from checks, sync and new backups. Unarchive it to include it again.'
					: 'Include this project in checks, sync and new backups again. Backups require its Git checkout.',
				'The checkout, saved files, profile selections and restore address stay in place.',
				...(config.vault
					? ['Existing links stay connected. Changes published by other worktrees still apply to linked copies.']
					: []),
				...(archive && !archived.length ? [archiveNotice] : []),
			].join('\n'),
			verb + ' project',
		);
		await using lock = await lockWorkspace(options);
		if (!isDeepStrictEqual(await loadConfig(options), config)) throw staleReview();
		await assertConfiguredRootsExist(config);
		ui.signal?.throwIfAborted();
		// Publish any pending profile recovery before changing the registration version.
		await lock.commit();
		await saveConfig(next, options, config);
		ui.success(`${verb}d ${name}. No checkout files changed.`);
		return archive ? undefined : target;
	});
}

// Keep the profile destination stable across a failed configuration write. A
// retry can recognize it only by rechecking the entire copy, including its bytes.
function movedProfile(profile: ProjectProfile, project: string) {
	const hex = createHash('sha256')
		.update(JSON.stringify([profile.id, project]))
		.digest('hex');
	const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
	return {...profile, project, id};
}

async function reconnectProject(
	ui: WorkflowUi,
	config: RepoLibConfig,
	target: string,
	destination: string,
	options: WorkflowOptions,
) {
	if (!destination || normalizeProjectRelativePath(destination) !== destination || destination === '.')
		throw new RepoLibError('Choose the exact worktree-relative path of the moved checkout.');
	const before = projectPaths(config, target);
	const after = projectPaths(config, destination);
	if (
		getNestedProjects(config, target).length ||
		projectBoundaries(config).some(id => rootsOverlap(projectPaths(config, id).worktreePath, after.worktreePath))
	)
		throw new RepoLibError('Choose a separate checkout. A project with registered children cannot be moved this way.');
	const profiles = projectProfiles(config, target).map(item => movedProfile(item, destination));
	const incoming: RepoLibConfig = {
		worktreeRoot: config.worktreeRoot,
		libraryRoot: config.libraryRoot,
		...(config.vault && {vault: config.vault}),
		projects: [destination],
		schemaVersion: profiles.length ? 2 : 1,
		...(profiles.length && {profiles}),
	};
	const next: RepoLibConfig = {
		...config,
		schemaVersion: 3,
		projects: config.projects.map(id => (id === target ? destination : id)),
		archivedProjects: [...(config.archivedProjects ?? []), target],
		...(profiles.length && {profiles: [...(config.profiles ?? []), ...profiles]}),
	};
	validateConfig(next);
	const validate = async () => {
		ui.signal?.throwIfAborted();
		if (!isDeepStrictEqual(await loadConfig(options), config)) throw staleReview();
		await assertConfiguredRootsExist(config);
		await assertSafePath(config.worktreeRoot, before.worktreePath);
		if ((await getPathType(before.worktreePath)) !== 'missing')
			throw new RepoLibError('Move the checkout yourself first. Repo Lib only reconnects a missing project.');
		await assertSafePath(config.worktreeRoot, after.worktreePath, {allowMissing: false});
		if ((await findGitRoot(after.worktreePath, ui.signal)) !== after.worktreePath)
			throw new RepoLibError('Choose the root of a Git checkout in this worktree.');
		await assertLibraryProjectPath(config, before.libraryPath);
		await assertLibraryProjectPath(config, after.libraryPath);
		await activeVault()?.checkFresh();
	};
	await validate();
	const checkOwner = await checkoutGuard(after.worktreePath, config.libraryRoot);
	const remotes = await getRemotes({gitRoot: after.worktreePath}, ui.signal);
	const recheck = async () => {
		await validate();
		await verifyRegistration(after.worktreePath, remotes, checkOwner, ui.signal);
	};
	const read = () => snapshot(incoming, ui.signal, undefined, {config, project: target});
	const source = await ui.busy('Checking the saved copies against the moved checkout', read);
	const url = source.sources[0]?.[1];
	if (url && !remotes.some(remote => remote.url === url))
		throw new RepoLibError('The new checkout has no Git remote matching the saved restore address.');
	const existing = (await getPathType(after.libraryPath)) !== 'missing';
	const verify = async () => {
		const copy = await snapshot(incoming, ui.signal);
		if (copy.checksum !== source.checksum)
			throw new RepoLibError('The destination differs from the saved project. No existing files will be replaced.');
		return copy;
	};
	const prior = existing ? await verify() : undefined;
	const checkVacant = async () => {
		for (const directory of source.directories) {
			const root = path.join(config.libraryRoot, directory);
			await assertLibraryProjectPath(config, root);
			if ((await getPathType(root)) !== 'missing') throw staleReview();
		}
	};
	if (!prior) await checkVacant();
	await recheck();
	const message = [
		`Reconnect ${transferText(JSON.stringify(target))} at ${transferText(after.worktreePath)}?`,
		prior
			? 'Use the existing verified copy. No saved files will be replaced.'
			: 'Copy all saved files and profiles to ' + transferText(after.libraryPath) + '.',
		'Archive the original entry. Its saved files stay in place and are excluded from future backups. No checkout files or Git settings change.',
		...(!url ? ['Local-only project. Verify this is the right checkout. Tracked source is not backed up.'] : []),
		...(config.vault ? ['The new copies are private. Links stay with the archived project.'] : []),
		...(!config.archivedProjects ? [archiveNotice] : []),
		...transferReview(source),
	].join('\n');
	if (!(await confirmTransfer(ui, message, 'Reconnect project', source))) throw new CancelledError();
	await using lock = await lockWorkspace(options);
	await recheck();
	if (!sameSnapshot(source, await read())) throw staleReview();
	if (prior) {
		if (!sameSnapshot(prior, await verify())) throw staleReview();
	} else await checkVacant();
	let published = false;
	try {
		if (!prior) {
			await recheck();
			await ui.busy('Copying and verifying the saved files', async () => {
				// Never merge private files into a directory that appeared after approval.
				for (const relative of source.directories) {
					ui.signal?.throwIfAborted();
					const root = path.join(config.libraryRoot, relative);
					await assertLibraryProjectPath(config, root);
					await libraryMkdir(path.dirname(root), {recursive: true, mode: 0o700});
					await assertLibraryProjectPath(config, root);
					await libraryMkdir(root, {mode: 0o700});
				}
				await copySnapshot(source, incoming, ui.signal);
				await verify();
			});
		}
		if (!sameSnapshot(source, await read())) throw staleReview();
		await recheck();
		await lock.commit();
		published = true;
		await saveConfig(next, options, config);
	} catch (error) {
		if (published)
			throw new RecoveryRequiredError(
				'The verified copy is saved. Check the project list and repeat the move with the same paths for a fresh review if needed.',
				1,
				{cause: error},
			);
		if (!config.vault && !prior)
			ui.warn(
				'Inspect the new private folders before retrying. The original project is unchanged.\n' +
					source.directories.map(directory => transferText(path.join(config.libraryRoot, directory))).join('\n'),
			);
		throw error;
	}
	ui.success(`Reconnected ${transferText(JSON.stringify(destination))}. Review any private files you want to restore.`);
	return destination;
}

/** Clone into a newly reserved directory. Registration never imports private payload. */
export async function cloneRepositoryWorkflow(
	ui: WorkflowUi,
	expected: Pick<RepoLibConfig, 'worktreeRoot' | 'libraryRoot' | 'vault'>,
	options: WorkflowOptions = {},
): Promise<string> {
	return withVault(ui, options, () => cloneCheckout(ui, expected, options));
}

async function cloneCheckout(
	ui: WorkflowUi,
	expected: WorkspaceIdentity,
	options: WorkflowOptions,
	recovery?: {config: RepoLibConfig; name: string},
) {
	const workspace = async () => {
		const config = await loadConfig(options);
		if (
			config.worktreeRoot !== expected.worktreeRoot ||
			config.libraryRoot !== expected.libraryRoot ||
			!isDeepStrictEqual(config.vault, expected.vault) ||
			(recovery && !isDeepStrictEqual(config, recovery.config))
		)
			throw new RepoLibError('The workspace changed. Reload before cloning.');
		await assertConfiguredRootsExist(config);
		return config;
	};
	const config = await workspace();
	const savedAddress = async (project: string) => {
		const {libraryPath} = projectPaths(config, project);
		await assertLibraryProjectPath(config, libraryPath);
		const url = await readRemoteMarker(libraryPath);
		if (!url) throw new RepoLibError('This project has no saved restore address. Recreate its Git checkout manually.');
		return url;
	};
	const input = recovery
		? await savedAddress(recovery.name)
		: await ui.text('Repository URL or absolute local path', 'https://host/team/project.git', addressField);
	const {address, effective} = await checkedAddress(config.worktreeRoot, input, options, ui.signal);
	const suggestion =
		address
			.replace(/[/\\]+$/u, '')
			.split(/[/\\:]/u)
			.at(-1)
			?.replace(/\.git$/iu, '') ?? '';
	if (recovery && address !== effective)
		throw new RepoLibError('Git would redirect the saved restore address. Review the fetch URL before cloning.');
	const name =
		recovery?.name ??
		(await ui.text('New folder in the worktree', 'Project folder', {
			initial: suggestion,
			detail: 'Choose a new folder name. The clone and its library entry will share this name.',
		}));
	if (
		!recovery &&
		(!name ||
			name === '.' ||
			name === '..' ||
			name !== name.trim() ||
			/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) ||
			/[. ]$/u.test(name) ||
			/^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name) ||
			isReservedPayloadPath(name))
	) {
		throw new RepoLibError('Choose a new, portable folder name directly inside the worktree.');
	}
	const paths = projectPaths(config, name);
	const checkDestination = async () => {
		const fresh = await workspace();
		if (
			(!recovery && isRegisteredProject(fresh, name)) ||
			isArchivedProject(fresh, name) ||
			getNestedProjects(fresh, name).length
		)
			throw new RepoLibError('That folder already belongs to a registered project.');
		await assertSafePath(config.worktreeRoot, paths.worktreePath);
		await assertLibraryProjectPath(config, paths.libraryPath);
		if (recovery) {
			if (!fresh.projects.includes(name) || (await savedAddress(name)) !== input) throw staleReview();
			await activeVault()?.checkFresh();
		} else if ((await getPathType(paths.libraryPath)) !== 'missing')
			throw new RepoLibError('A library folder with this name already exists. Choose another folder.');
		return fresh;
	};
	await checkDestination();
	if ((await getPathType(paths.worktreePath)) !== 'missing')
		throw new RepoLibError('The checkout destination already exists. Use Add project for an existing checkout.');
	await confirmOrCancel(
		ui,
		recovery
			? `Re-clone tracked source from "${displayRemoteAddress(effective)}" into "${transferText(paths.worktreePath)}"? Saved copies, profiles and the restore address stay unchanged. Restore private files separately. Submodules stay uninitialized.`
			: `Clone tracked source from "${displayRemoteAddress(effective)}" into "${paths.worktreePath}" and create its library entry at "${paths.libraryPath}"? Submodules stay uninitialized.`,
		recovery ? 'Re-clone project' : 'Clone repository',
	);
	await checkDestination();
	if ((await checkedAddress(config.worktreeRoot, address, options, ui.signal)).effective !== effective)
		throw new RepoLibError('The fetch address changed. Review the clone again.');
	let parentGit: string | undefined;
	try {
		parentGit = await findGitRoot(path.dirname(paths.worktreePath), ui.signal);
	} catch (error) {
		if (!(error instanceof GitRepositoryNotFoundError)) throw error;
	}
	if (parentGit) {
		const relative = path.relative(parentGit, paths.worktreePath).split(path.sep).join('/');
		const index = await getTrackedFileSet({gitRoot: parentGit}, ui.signal);
		const tracks = await checkoutTrackedPathMatcher(parentGit, index);
		if (
			tracks(relative) ||
			[...index].some(entry => isPathInside(paths.worktreePath, path.resolve(parentGit!, fromPortablePath(entry))))
		)
			throw new RepoLibError('The enclosing Git index already owns this destination.');
	}
	ui.signal?.throwIfAborted();
	{
		await using _reservation = await lockWorkspace(options);
		await checkDestination();
		ui.signal?.throwIfAborted();
		await mkdir(paths.worktreePath, {mode: 0o700});
	}
	const directory = await readDirectoryIdentity(paths.worktreePath, 'Clone destination');
	const verifyCheckout = async () => {
		await assertSafePath(config.worktreeRoot, paths.worktreePath, {allowMissing: false});
		await assertInitDirectoryIdentity(paths.worktreePath, directory, 'Clone destination');
	};
	try {
		await verifyCheckout();
		const transport = await checkedAddress(paths.worktreePath, effective, options, ui.signal);
		if (transport.effective !== effective) throw new RepoLibError('The fetch address changed. Review the clone again.');
		await ui.busy('Cloning tracked source', () =>
			runGit(
				paths.worktreePath,
				['clone', '--no-local', '--no-recurse-submodules', '--origin', 'origin', '--', effective, '.'],
				{signal: ui.signal},
			),
		);
		await verifyCheckout();
		const origins = (await getRemotes({gitRoot: paths.worktreePath}, ui.signal)).filter(
			remote => remote.name === 'origin',
		);
		const origin = origins[0]?.url;
		if (
			origins.length !== 1 ||
			!origin ||
			(origin !== effective &&
				!(path.isAbsolute(origin) && path.isAbsolute(effective) && path.relative(effective, origin) === ''))
		) {
			throw new RepoLibError(
				'The cloned origin differs from the approved address. Inspect the checkout before registering it.',
			);
		}
		await using _lock = await lockWorkspace(options);
		const fresh = await checkDestination();
		ui.signal?.throwIfAborted();
		if (recovery) {
			await verifyCheckout();
			ui.success(`Re-cloned "${transferText(name)}". Use Restore files only to review your private files.`);
			return name;
		}
		await libraryMkdir(paths.libraryPath, {mode: 0o700});
		await verifyCheckout();
		await assertLibraryProjectPath(fresh, paths.libraryPath);
		await writeRemoteMarker(paths.libraryPath, origin, {exclusive: true});
		await _lock.commit();
		await saveConfig({...fresh, projects: [...fresh.projects, name]}, options, fresh);
		ui.success(`Cloned and registered "${name}".`);
		return name;
	} catch (error) {
		// Only remove an empty directory still owned by this operation. Keep completed source for recovery.
		try {
			await verifyCheckout();
			await rmdir(paths.worktreePath);
		} catch {
			ui.warn(`Inspect "${paths.worktreePath}" before retrying. Use Add project if the clone completed.`);
		}
		throw error;
	}
}

async function currentProjectConfig(
	active: ActiveProject<Omit<ProjectContext, 'nestedProjects'>>,
): Promise<RepoLibConfig> {
	const [, current] = await drainAll([active.checkOwner(), loadConfig(active.options)]);
	const project = active.context.relativePath;
	if (!isDeepStrictEqual(projectProfiles(current, project), projectProfiles(active.config, project)))
		throw new RepoLibError('The profiles changed during review. Reload the project and try again.');
	if (
		current.libraryRoot !== active.config.libraryRoot ||
		current.worktreeRoot !== active.config.worktreeRoot ||
		!isRegisteredProject(current, active.context.relativePath)
	) {
		throw new RepoLibError('The workspace changed. Reload the project and review the sync again.');
	}
	await assertRegisteredProjectIdentity(current, active.context.relativePath);
	return current;
}

/** Acquire boundaries at the caller's use point, after any approval or Git update. */
async function withProjectBoundaries(
	active: ActiveProject<Omit<ProjectContext, 'nestedProjects'>>,
	signal?: AbortSignal,
) {
	const config = await currentProjectConfig(active);
	const tracked = new Set<string>();
	const context = {
		...active.context,
		nestedProjects: await getProjectBoundaries(config, active.context.relativePath, signal, undefined, tracked),
	};
	const state: ActiveProject = {...active, config, context};
	if (projectProfiles(config, context.relativePath).length) state.inventory = await inventory(config, context, signal);
	return {active: state, tracked};
}

function nestedRoots(context: ProjectContext, kind: 'worktree' | 'library'): string[] {
	return context.nestedProjects.map(project => (kind === 'worktree' ? project.worktreePath : project.libraryPath));
}

function assertLibraryProjectPath(config: RepoLibConfig, libraryPath: string, checks?: DirectoryChecks) {
	return assertSafePath(config.libraryRoot, libraryPath, {
		allowRoot: true,
		location: 'library',
		rejectNested: true,
		checks,
	});
}

function reportSkipped(ui: WorkflowUi, skipped: readonly string[]): void {
	// Reserved metadata is always excluded; report actual payload omissions once.
	const visible = [...new Set(skipped)].filter(item => !item.endsWith(' (reserved)'));
	if (visible.length === 0) return;
	const preview = visible.slice(0, 10);
	if (visible.length > preview.length) preview.push(`…and ${visible.length - preview.length} more.`);
	ui.warn(`Skipped ${visible.length} ${visible.length === 1 ? 'path' : 'paths'}:\n${preview.join('\n')}`);
}

/** Approval can outlive both the index snapshot and project boundary checks. */
async function assertCopyPlanBoundaries(
	ui: WorkflowUi,
	config: RepoLibConfig,
	context: ProjectContext,
	copies: readonly PlannedCopy[],
	verifyState?: {restoring: boolean; active: ActiveProject},
	readIndex = () => getTrackedFileSet(context, ui.signal),
): Promise<void> {
	await assertLibraryProjectPath(config, context.libraryPath);
	if (copies.length === 0) return;
	const isTracked = await checkoutTrackedPathMatcher(context.worktreePath, await readIndex());
	ui.signal?.throwIfAborted();
	const inspect = payloadInspector();
	const checkLayer = sharePending<LibraryLayer, void>();
	const observed = await mapConcurrent(
		copies,
		METADATA_CONCURRENCY,
		async copy => {
			const {relativePath, layer} = copy;
			if (isTracked(relativePath)) {
				throw new RepoLibError(
					`Cannot copy "${relativePath}" because it or an ancestor became tracked while preparing synchronization. No payload files were copied; completed registration, Git updates and pruning remain. Retry after other Git operations have stopped.`,
				);
			}
			if (layer.profile) await checkLayer(layer, () => assertLayer(config, layer));
			const roots = [...new Set([context.worktreePath, context.libraryPath, layer.root])];
			const types = await drainAll(roots.map(root => inspect(root, relativePath)));
			for (const type of types) {
				if (type === 'non-directory') throw new RepoLibError(`A non-directory blocks path "${relativePath}".`);
				if (type === 'link')
					throw new RepoLibError(`Symbolic links and junctions are not followed: "${relativePath}".`);
				if (type === 'nested-project') {
					throw new RepoLibError(
						`Cannot copy "${relativePath}" because a nested Git project appeared while preparing synchronization. No payload files were copied; completed registration, Git updates and pruning remain.`,
					);
				}
			}
			if (!verifyState) return undefined;
			const work = types[0]!;
			const stored = types[roots.indexOf(layer.root)]!;
			return {copy, work, stored};
		},
		ui.signal,
	);
	if (verifyState) {
		const {restoring, active} = verifyState;
		for (const item of observed) {
			if (!item) continue;
			const {copy, work, stored} = item;
			const {source, destination} = copyLocations(active, copy, restoring);
			const sourceEntry = restoring ? stored : work;
			const destEntry = restoring ? work : stored;
			if (typeof sourceEntry === 'string' && sourceEntry !== 'missing')
				throw new RepoLibError(
					`Cannot copy "${source}" because the source is a ${sourceEntry === 'special' ? 'special file' : sourceEntry}.`,
				);
			if (typeof destEntry === 'string' && destEntry !== 'missing')
				throw new RepoLibError(
					`Cannot copy "${destination}" because the destination is a ${destEntry === 'special' ? 'special file' : destEntry}.`,
				);
			const sourceState = sourceEntry === 'missing' ? null : sourceEntry;
			const destState = destEntry === 'missing' ? null : destEntry;
			const changedTarget = !sameFileState(copy.state.source, sourceState)
				? source
				: !sameFileState(copy.state.destination, destState)
					? destination
					: null;
			if (changedTarget) {
				throw new RepoLibError(
					`File changed since the copy was planned: "${changedTarget}". No replacement was made for this file; retry after other writers have stopped.`,
				);
			}
		}
	}
}

function copyLocations(active: ActiveProject, copy: Pick<PlannedCopy, 'relativePath' | 'layer'>, restoring: boolean) {
	const local = fromPortablePath(copy.relativePath);
	const library = copy.layer.root;
	const {worktreePath} = active.context;
	const sourceRoot = restoring ? library : worktreePath;
	const destinationRoot = restoring ? worktreePath : library;
	return {
		sourceRoot,
		destinationRoot,
		source: path.join(sourceRoot, local),
		destination: path.join(destinationRoot, local),
	};
}

async function copyPlannedFile(
	ui: WorkflowUi,
	active: ActiveProject,
	copy: PlannedCopy,
	restoring: boolean,
	verifyScope: ReturnType<typeof lockedProfileScope>,
	checks?: DirectoryChecks,
) {
	ui.signal?.throwIfAborted();
	const {source, destination, sourceRoot, destinationRoot} = copyLocations(active, copy, restoring);
	const tree = activeVault()?.tree;
	const target = restoring ? source : destination;
	const hash = tree?.linked(target) ? createHash('sha256') : undefined;
	await copyFileAtomic(source, destination, destinationRoot, copy.state, sourceRoot, {
		libraryRoot: active.config.libraryRoot,
		signal: ui.signal,
		...(checks && {checks}),
		async beforeCopy(shared) {
			await drainAll([
				active.checkOwner(shared, {skipSafePath: true}),
				...(copy.layer.profile
					? [
							assertLibraryProjectPath(active.config, active.context.libraryPath, shared),
							assertLayer(active.config, copy.layer, shared),
						]
					: []),
			]);
		},
		...(hash &&
			tree && {
				linked: {
					onChunk: (bytes: Buffer) => hash.update(bytes),
					beforePublish: async shared => {
						// Staging a large file can outlive the earlier Git and file checks.
						await verifyScope([copy.relativePath], ui.signal, shared);
						const digest = hash.digest('hex');
						if (copy.comparison) {
							const local = restoring ? await fileDigest(destination, copy.state.destination!, ui.signal) : digest;
							if (local !== copy.comparison.localDigest) throw staleReview();
						}
						// If staging or publication fails the writer discards this match too.
						tree.rememberMatch(target, digest);
					},
				},
			}),
	});
	return Boolean(hash && tree);
}

async function applyCopyPlan(
	ui: WorkflowUi,
	active: ActiveProject,
	plan: readonly PlannedCopy[],
	restoring: boolean,
	commit: () => Promise<void>,
	readIndex: () => Promise<ReadonlySet<string>>,
	cleanup?: () => Promise<boolean>,
): Promise<string[]> {
	ui.signal?.throwIfAborted();
	await active.checkOwner();
	await assertCopyPlanBoundaries(
		ui,
		active.config,
		active.context,
		plan,
		active.verifyRestore ? undefined : {restoring, active},
		readIndex,
	);
	// Report a newly tracked payload by name before the broader clean-worktree check.
	if (active.verifyRestore) {
		await active.verifyRestore();
		await mapConcurrent(
			plan,
			METADATA_CONCURRENCY,
			async copy => {
				const {source, destination} = copyLocations(active, copy, restoring);
				await assertCopyState(source, destination, copy.state);
			},
			ui.signal,
		);
	}
	const copied: string[] = [];
	try {
		if (cleanup) {
			const removedAny = await cleanup();
			if (removedAny && plan.length) await assertCopyPlanBoundaries(ui, active.config, active.context, plan);
		}
		const verifyScope = lockedProfileScope(active);
		const tree = activeVault()?.tree;
		const linked: string[] = [];
		const canStageConcurrently =
			!restoring &&
			Boolean(active.config.vault) &&
			plan.length > 1 &&
			(!tree || plan.every(copy => !tree.linked(copyLocations(active, copy, false).destination)));
		if (canStageConcurrently) {
			// Encrypted library writes stay uncommitted inside SQLite until commit().
			// Staging concurrently shares in-flight boundary checks and rolls back
			// atomically on any failure, while reporting copied paths in review order.
			const checks = concurrentChecks();
			await mapConcurrent(plan, 24, copy => copyPlannedFile(ui, active, copy, false, verifyScope, checks), ui.signal);
			for (const copy of plan) copied.push(copy.relativePath);
		} else {
			for (const copy of plan) {
				if (await copyPlannedFile(ui, active, copy, restoring, verifyScope)) linked.push(copy.relativePath);
				copied.push(copy.relativePath);
			}
		}
		if (verifyScope.reused && linked.length) await verifyProfileScope(active, linked, ui.signal);
		// Native replacements survive a failed publication of the encrypted matches.
		await commit();
		return copied;
	} catch (error) {
		if (copied.length && (restoring || !active.config.vault))
			ui.warn(`Already copied (${copied.length})\n${copied.join('\n')}`);
		throw error;
	}
}

type CopySelection =
	| {
			direction: 'store';
			/** CLI approval binds the source before planning. Desktop review comes after planning. */
			bulkAdditions?: ReadonlyMap<string, FileState | null>;
			discoveryOnly?: boolean;
			explicit?: boolean;
			skipped: string[];
	  }
	| {direction: 'restore'; isTracked(path: string): boolean; skipped: string[]; filesOnly?: boolean};

interface PendingCleanup {
	files: ReadonlyMap<string, {state: FileState; relative: string; layer: LibraryLayer}>;
	apply(index: ReadonlySet<string>, selected?: ReadonlySet<string>): Promise<boolean>;
}

async function previewContents(
	beforePath: string,
	before: FileState | null | undefined,
	afterPath: string | undefined,
	after: FileState | null | undefined,
	signal: AbortSignal,
): Promise<ReviewContents> {
	const sizes = {beforeBytes: before ? Number(before.size) : null, afterBytes: after ? Number(after.size) : null};
	if ((sizes.beforeBytes ?? 0) > maxReviewBytes || (sizes.afterBytes ?? 0) > maxReviewBytes)
		return {kind: 'large', ...sizes};
	const oldText = before ? await readReviewText(beforePath, before, signal) : '';
	const newText = after && afterPath ? await readReviewText(afterPath, after, signal) : '';
	if (oldText === null || newText === null) return {kind: 'binary', ...sizes};
	return {kind: 'text', before: oldText, after: newText, ...sizes};
}

// An IPC request can arrive on a separate async chain. A comparison may
// outlive its scan, so reopen only its exact snapshot without retaining a key.
function scopedReader(read: ReadReviewFile, persistent?: {ui: WorkflowUi; options: WorkflowOptions}): ReadReviewFile {
	const session = activeVault();
	if (!session) return read;
	const revision = session.revision;
	if (persistent) {
		const {
			options,
			ui: {vaultKeys},
		} = persistent;
		const generation = vaultKeys?.generation;
		const id = session.id;
		return async (file, signal) => {
			if (vaultKeys && (!vaultKeys.has(id) || vaultKeys.generation !== generation)) throw staleReview();
			return withVault({signal, ...(vaultKeys && {vaultKeys})}, options, () => read(file, signal), revision);
		};
	}
	return (file, signal) =>
		inVault(session, async () => {
			await session.checkFresh();
			if (session.revision !== revision || session.writing) throw staleReview();
			const result = await read(file, signal);
			await session.checkFresh();
			if (session.revision !== revision || session.writing) throw staleReview();
			return result;
		});
}

function reviewFileReader(
	active: ActiveProject,
	changes: readonly PlannedCopy[] | Map<string, PlannedCopy>,
	plan: Pick<SyncReview, 'direction' | 'publish'>,
	cleanup?: PendingCleanup,
): ReadReviewFile {
	// A completed inspection already owns an index of its previewable snapshots.
	const copies: ReadonlyMap<string, PlannedCopy> =
		changes instanceof Map ? changes : new Map(changes.map(copy => [copy.relativePath, copy]));
	const publishing = new Set(plan.publish);
	return async (relative, signal) => {
		const copy = copies.get(relative);
		const removal = cleanup?.files.get(relative);
		if (!copy && !removal) throw new RepoLibError('File is outside the current review.');
		const {context} = active;
		const file = removal?.relative ?? relative;
		const layer = (copy ?? removal)!.layer;
		const local = fromPortablePath(file);
		const stored = path.join(layer.root, local);
		const {source, destination} = copy
			? copyLocations(active, copy, plan.direction !== 'store' && !publishing.has(relative))
			: {source: stored, destination: stored};
		const check = async () => {
			signal.throwIfAborted();
			const config = await currentProjectConfig(active);
			await assertOutsideGitAdministration(context.worktreePath);
			await assertLibraryProjectPath(config, context.libraryPath);
			const index = new Set<string>();
			const children = await getProjectBoundaries(config, context.relativePath, signal, undefined, index);
			const worktreeFile = path.join(context.worktreePath, local);
			if (createNestedProjectMatcher(children.map(child => child.worktreePath))(worktreeFile)) {
				throw new RepoLibError('File now belongs to a nested project.');
			}
			await assertLayer(config, layer);
			// A new override can hide the shared copy even when the shared bytes did not change.
			const primary = active.inventory?.primary;
			if (copy && !layer.profile && primary?.profile) {
				await assertLayer(config, primary);
				if ((await inspectProfileFile(primary.root, file)).state)
					throw new RepoLibError('The active profile now has a separate copy. Reload the project.');
			}
			for (const root of new Set([context.worktreePath, context.libraryPath, layer.root])) {
				const target = path.join(root, local);
				if (await crossesNestedGitWorktree(root, target))
					throw new RepoLibError('File now belongs to a nested project.');
				if (copy || root !== context.worktreePath) await assertSafePath(root, target);
			}
			const tracked = await checkoutTrackedPathMatcher(context.worktreePath, index);
			if (tracked(file) !== Boolean(removal)) throw new RepoLibError('File tracking changed during review.');
			if (copy) await assertCopyState(source, destination, copy.state);
			signal.throwIfAborted();
		};
		await check();
		const result = await previewContents(
			removal ? stored : destination,
			removal?.state ?? copy?.state.destination,
			source,
			copy?.state.source,
			signal,
		);
		await check();
		return result;
	};
}

/** A profile switch cannot safely replace a directory with a file.
 * Check the other environments before introducing such a conflict. */
async function checkProfilePath(
	active: ActiveProject,
	file: string,
	layer: LibraryLayer,
	shared?: {
		layers?: readonly LibraryLayer[] | undefined;
		checkLayer?: ReturnType<typeof sharePending<LibraryLayer, void>>;
		inspect?: ReturnType<typeof payloadInspector>;
	},
) {
	if (!active.inventory) return;
	const layers = shared?.layers ?? libraryLayers(active.config, active.context);
	const checkLayer = shared?.checkLayer ?? sharePending<LibraryLayer, void>();
	const inspect = shared?.inspect ?? payloadInspector();
	await drainAll(
		layers
			.filter(other => layer.root !== other.root)
			.map(async other => {
				await checkLayer(other, () => assertLayer(active.config, other));
				const existing = await inspectProfileFile(other.root, file, inspect);
				if (layer.profile && !other.profile && existing.state)
					throw new RepoLibError(
						`A shared version of “${file}” appeared. Review the sync again before adding a private copy.`,
					);
			}),
	);
}

/** Ask once about the complete set of destructive changes, after checking every destination. */
async function confirmOrCancel(ui: WorkflowUi, message: string, accept?: string) {
	if (!(await ui.confirm(message, accept))) throw new CancelledError();
}

async function confirmCliSync(
	ui: WorkflowUi,
	active: ActiveProject,
	restoring: boolean,
	differing: readonly string[],
	removals?: PendingCleanup['files'],
	creations?: readonly string[],
) {
	if (!differing.length && !removals?.size && !creations?.length) return;
	const label = (relative: string, {profile}: LibraryLayer) =>
		`${JSON.stringify(relative)} · ${profile?.name ?? SHARED}${profile?.archived ? ' (archived)' : ''}`;
	if (creations?.length)
		ui.info('Create in this checkout\n' + creations.map(file => label(file, layerFor(active, file))).join('\n'));
	if (differing.length) {
		const paths = differing.map(file =>
			active.inventory ? label(file, layerFor(active, file)) : JSON.stringify(file).slice(1, -1),
		);
		const action = creations ? 'Restore will overwrite' : restoring ? 'Pull will overwrite' : 'Will overwrite';
		const kind = restoring ? 'untracked' : 'library';
		ui.warn(
			`${action} ${differing.length} differing ${kind} ${differing.length === 1 ? 'file' : 'files'}:\n${paths.join('\n')}`,
		);
	}

	let prompt = restoring
		? 'Overwrite these worktree files with the library copies?'
		: 'Overwrite these library files with the worktree copies?';
	if (creations) prompt = 'Restore the listed private files in this checkout? Git will stay unchanged.';
	if (removals?.size) {
		const paths = [...removals.values()].map(({relative, layer}) =>
			active.inventory ? label(relative, layer) : JSON.stringify(relative),
		);
		ui.warn(
			`Git tracks these paths. The library copies may contain different data. Repo Lib cannot undo removal.\n${paths.join('\n')}`,
		);
		const target = restoring ? 'worktree' : 'library';
		const overwrite = differing.length ? ` and overwrite the listed ${target} files` : '';
		prompt = `Permanently remove ${paths.length} library ${paths.length === 1 ? 'copy' : 'copies'}${overwrite}?`;
	}
	if (await ui.confirm(prompt)) return;
	if (active.gitUpdated)
		throw new CancelledError('Cancelled. Git was updated, but no private files were restored or removed.');
	throw new CancelledError(
		'Cancelled. No private files were copied or removed. Any completed registration stays in place.',
	);
}

/** Drain read-only inspections in input order before prompting or publishing. */
async function syncCopies(
	ui: WorkflowUi,
	active: ActiveProject,
	files: readonly string[],
	selection: CopySelection,
	cleanup?: PendingCleanup,
): Promise<Pick<SyncSummary, 'copied' | 'notSelected'>> {
	const {libraryPath, worktreePath} = active.context;
	if (active.inventory && !ui.reviewSync && files.length) {
		const shared = files.filter(file => !layerFor(active, file).profile);
		ui.info(
			`Active profile · ${active.inventory.view.current}. ${shared.length} shared, ${files.length - shared.length} profile-specific.`,
		);
		if (selection.direction === 'store' && shared.length)
			ui.warn('Changes to shared copies affect every profile without an override.');
	}
	const restoring = selection.direction === 'restore';
	const reviewLibrary = active.inventory ? active.config.libraryRoot : libraryPath;
	const sourceRoot = restoring ? reviewLibrary : worktreePath;
	const destinationRoot = restoring ? worktreePath : reviewLibrary;
	await assertLibraryProjectPath(active.config, libraryPath);
	const inspect = payloadInspector();
	const checkLayer = sharePending<LibraryLayer, void>();
	const allLayers = active.inventory ? libraryLayers(active.config, active.context) : undefined;
	const staleAddition = () =>
		new RepoLibError('A proposed addition changed during approval. Run push --all again to review the current files.');
	const snapshots = await mapConcurrent(
		files,
		METADATA_CONCURRENCY,
		async relativePath => {
			const layer = layerFor(active, relativePath);
			if (layer.profile) await checkLayer(layer, () => assertLayer(active.config, layer));
			const work = await inspect(worktreePath, relativePath);
			const approved = selection.direction === 'store' && selection.bulkAdditions?.get(relativePath);
			if (approved && typeof work === 'string') throw staleAddition();
			if (!restoring && !selection.explicit && typeof work === 'string') {
				return work === 'missing' ? undefined : `${relativePath} (${work})`;
			}
			if (restoring && selection.filesOnly && selection.isTracked(relativePath)) return relativePath + ' (tracked)';
			if (restoring && (work === 'nested-project' || selection.isTracked(relativePath)))
				return `${relativePath} (nested-project)`;
			const shared = work === 'nested-project' ? work : await inspect(libraryPath, relativePath);
			const stored = layer.profile && shared !== 'nested-project' ? await inspect(layer.root, relativePath) : shared;
			if (work === 'non-directory' || stored === 'non-directory')
				throw new RepoLibError(`A non-directory blocks path "${relativePath}".`);
			if (stored === 'nested-project') {
				if (restoring || (selection.explicit && work !== 'nested-project' && shared === 'nested-project'))
					return `${relativePath} (nested-project)`;
				throw new RepoLibError(
					`Cannot compare "${relativePath}" because a nested Git project appeared while preparing synchronization. No private files were copied or removed. Any completed registration stays in place.`,
				);
			}
			const copy = {relativePath, layer};
			let state: CopyFileState;
			if (typeof work !== 'string' && typeof stored !== 'string') {
				state = restoring ? {source: stored, destination: work} : {source: work, destination: stored};
			} else {
				// Check missing destinations again so a concurrent creation gets an overwrite review.
				const {source, destination} = copyLocations(active, copy, restoring);
				state = await captureCopyState(source, destination);
			}
			if (approved && !sameFileState(approved, state.source)) throw staleAddition();
			if (!restoring && !state.destination)
				await checkProfilePath(active, relativePath, layer, {layers: allLayers, checkLayer, inspect});
			if (!restoring && selection.discoveryOnly && state.destination) {
				throw new RepoLibError('A discovered file is already in the library. Run discovery again.');
			}
			return {...copy, state};
		},
		ui.signal,
	);
	const session = activeVault();
	const inspected = await mapConcurrent(
		snapshots,
		COPY_PLAN_CONCURRENCY,
		async (item): Promise<PlannedCopy | string | undefined> => {
			if (!item || typeof item === 'string' || !item.state.destination) return item;
			const {source, destination} = copyLocations(active, item, restoring);
			const saved = restoring ? source : destination;
			if (session?.tree.linked(saved)) {
				const comparison = await compareLinked(
					saved,
					restoring ? item.state.source : item.state.destination,
					restoring ? destination : source,
					restoring ? item.state.destination : item.state.source,
					session.tree.lastMatch(saved),
					ui.signal,
				);
				await assertCopyState(source, destination, item.state);
				return comparison.change && comparison.change !== 'match' ? {...item, comparison} : undefined;
			}
			if (item.state.destination.size !== item.state.source.size) return item;
			return (await filesEqual(source, destination, ui.signal, item.state)) ? undefined : item;
		},
		ui.signal,
	);

	let changed: PlannedCopy[] = [];
	const differing: string[] = [];
	for (const item of inspected) {
		if (typeof item === 'string') {
			selection.skipped.push(item);
		} else if (item) {
			changed.push(item);
			if (item.state.destination) differing.push(item.relativePath);
		}
	}
	let removals = cleanup ? [...cleanup.files.keys()] : [];
	let selectedRemovals: Set<string> | undefined;
	let notSelected: string[] = [];
	const atRisk = changed
		.filter(({comparison}) => comparison && comparison.change !== (restoring ? 'incoming' : 'local'))
		.map(copy => copy.relativePath);
	const linkedFiles: string[] = [];
	if (session) {
		for (const {relativePath, layer} of changed) {
			if (session.tree.linked(path.join(layer.root, fromPortablePath(relativePath)))) linkedFiles.push(relativePath);
		}
		for (const [key, {relative, layer}] of cleanup?.files ?? []) {
			if (session.tree.linked(path.join(layer.root, fromPortablePath(relative)))) linkedFiles.push(key);
		}
		await session.checkFresh();
	}
	const linkNotice = linkedFiles.length
		? [
				restoring
					? 'Linked files are restored only into this worktree.'
					: 'Updating a linked file changes the saved copy for every worktree that joined it. Other checkouts stay unchanged.',
				...(atRisk.length
					? [
							'This would overwrite changes or files with no known match. Check each version or use Sync linked files first.',
						]
					: []),
				...(removals.length ? ['Removing a linked copy leaves other members’ copies in place.'] : []),
			].join(' ')
		: '';
	const filesOnly = restoring && selection.filesOnly;
	if (ui.reviewSync && (changed.length || removals.length)) {
		const review: SyncReview = {
			direction: selection.direction,
			sourceRoot,
			destinationRoot,
			create: changed.filter(item => !item.state.destination).map(item => item.relativePath),
			replace: differing,
			removeFromLibrary: removals,
		};
		if (active.inventory) {
			const labels = changed.map(item => [
				item.relativePath,
				`${item.relativePath} · ${item.layer.profile?.name ?? SHARED}`,
			]);
			for (const key of removals) {
				const removal = cleanup!.files.get(key)!;
				labels.push([key, `${removal.relative} · ${removal.layer.profile?.name ?? SHARED}`]);
			}
			review.labels = Object.fromEntries(labels);
			review.copyProfiles = Object.fromEntries(
				changed.flatMap(({relativePath, layer}) => (layer.profile ? [[relativePath, layer.profile.id]] : [])),
			);
			if (active.inventory.view.profiles.length)
				review.notice = `Active profile · ${active.inventory.view.current}. Shared copies apply to every profile without its own version.`;
			if (removals.length)
				review.notice = [review.notice, 'Each removal affects only the named library copy.'].filter(Boolean).join(' ');
		}
		if (filesOnly)
			review.notice = ['Only private files will be restored. Git and tracked copies stay unchanged.', review.notice]
				.filter(Boolean)
				.join(' ');
		if (linkNotice) {
			review.linkedFiles = linkedFiles;
			if (atRisk.length) review.atRisk = atRisk;
			review.notice = [review.notice, linkNotice].filter(Boolean).join(' ');
		}
		const approved = await ui.reviewSync(review, scopedReader(reviewFileReader(active, changed, review, cleanup)));
		if (approved === false) throw new CancelledError('Sync cancelled before changing any private files.');
		if (approved !== true) {
			if (!isReviewSelection(review, approved)) throw new RepoLibError('Choose files from the current sync review.');
			if (approved.length < changed.length + removals.length) {
				const selected = new Set(approved);
				notSelected = [...review.create, ...review.replace, ...removals]
					.filter(file => !selected.has(file))
					.map(file => (review.labels && Object.hasOwn(review.labels, file) ? review.labels[file]! : file));
				changed = changed.filter(copy => selected.has(copy.relativePath));
				removals = removals.filter(file => selected.has(file));
				selectedRemovals = new Set(removals);
			}
		}
	} else if (!ui.reviewSync) {
		if (linkNotice) ui.warn(linkNotice + '\nLinked files\n' + linkedFiles.map(file => JSON.stringify(file)).join('\n'));
		if (atRisk.length)
			ui.warn('Linked changes at risk\n' + atRisk.map(file => transferText(JSON.stringify(file))).join('\n'));
		await confirmCliSync(
			ui,
			active,
			restoring,
			differing,
			cleanup?.files,
			filesOnly ? changed.filter(copy => !copy.state.destination).map(copy => copy.relativePath) : undefined,
		);
	}
	if (!changed.length && !removals.length) return {copied: []};
	await using _lock = await lockWorkspace(active.options);
	const current = await currentProjectConfig(active);
	const bulk = selection.direction === 'store' && selection.bulkAdditions?.size;
	const reviewBoundaries = Boolean(ui.reviewSync || active.inventory || removals.length);
	// Capture before reading the approved plan's index. Recheck before each use
	// and read Git again after pruning, even if the index appears unchanged.
	const witness = reviewBoundaries ? await scopeWitness(active, ui.signal) : undefined;
	const tracked = witness && new Set<string>();
	const readIndex = async () => {
		ui.signal?.throwIfAborted();
		if (tracked && witness && sameScopeWitness(witness, await scopeWitness(active, ui.signal, witness))) return tracked;
		if (reviewBoundaries && !isDeepStrictEqual(current, await currentProjectConfig(active)))
			throw new RepoLibError('The workspace changed during synchronization. Review the changes again.');
		return getTrackedFileSet(active.context, ui.signal);
	};
	if (reviewBoundaries || differing.length || bulk) {
		const children = reviewBoundaries
			? await getProjectBoundaries(current, active.context.relativePath, ui.signal, undefined, tracked)
			: getNestedProjects(current, active.context.relativePath);
		const isProtected = createNestedProjectMatcher(children.map(child => child.worktreePath));
		for (const relative of [...changed.map(file => file.relativePath), ...removals]) {
			const file = cleanup?.files.get(relative)?.relative ?? relative;
			if (isProtected(path.join(worktreePath, fromPortablePath(file)))) {
				throw new RepoLibError(`"${relative}" now belongs to a nested project. Review the sync again.`);
			}
		}
	}
	// Explicitly added and previously stored files may be ignored. Only files
	// entering through bulk discovery must still satisfy the current ignore rules.
	if (selection.direction === 'store' && selection.bulkAdditions?.size) {
		const additions = selection.bulkAdditions;
		const pending = changed.filter(file => additions.has(file.relativePath));
		if (pending.length > 0) {
			const eligible = await getUntrackedNonIgnoredFileSet(
				active.context,
				pending.map(file => file.relativePath),
				ui.signal,
			);
			const stale = pending.find(file => !eligible.has(file.relativePath));
			if (stale) {
				throw new RepoLibError(
					`Git no longer lists "${stale.relativePath}" as untracked and non-ignored. No payload files were copied. Retry push to review the current additions.`,
				);
			}
		}
	}
	const checkCleanup =
		cleanup && selectedRemovals?.size !== 0
			? async () => cleanup.apply(await readIndex(), selectedRemovals)
			: undefined;
	if (active.inventory) {
		const fresh = await inventory(current, active.context, ui.signal);
		if (!restoring) {
			const additions = changed.filter(item => !item.state.destination);
			if (additions.length) {
				const layers = libraryLayers(current, active.context);
				const checkLayer = sharePending<LibraryLayer, void>();
				const inspect = payloadInspector();
				await mapConcurrent(
					additions,
					METADATA_CONCURRENCY,
					({relativePath, layer}) => checkProfilePath(active, relativePath, layer, {layers, checkLayer, inspect}),
					ui.signal,
				);
			}
		}
		for (const {relativePath, layer} of changed) {
			if (fileLayer(fresh, relativePath).root !== layer.root)
				throw new RepoLibError('A file changed profile ownership during review. Review the sync again.');
		}
	}
	const copied = await applyCopyPlan(ui, active, changed, restoring, _lock.commit, readIndex, checkCleanup);
	return notSelected.length ? {copied, notSelected} : {copied};
}

/** A tracked path can have multiple independent copies, each with its own review key. */
async function scanForSync(ui: WorkflowUi, active: ActiveProject, tracked: ReadonlySet<string>, discoverOnly = false) {
	const {context, config} = active;
	ui.signal?.throwIfAborted();
	const removed: string[] = [];
	const skipped: string[] = [];
	const isTracked = await checkoutTrackedPathMatcher(context.worktreePath, tracked);
	if (discoverOnly) return {isTracked, files: [], removed, skipped, pending: undefined};
	await assertLibraryProjectPath(config, context.libraryPath);
	const layers = libraryLayers(config, context);
	const args = (layer: LibraryLayer) =>
		[layerExclusions(context, layer.root), context.worktreePath, ui.signal] as const;
	const filesForCleanup = new Map<string, {state: FileState; relative: string; layer: LibraryLayer}>();
	const describe = (layer: LibraryLayer, file: string) => (layer.profile ? `${file} · ${layer.profile.name}` : file);
	const previews = await mapConcurrent(
		layers,
		METADATA_CONCURRENCY,
		async layer => {
			if (layer.profile) await assertLayer(config, layer);
			return planTrackedLibraryCleanup(layer.root, tracked, ...args(layer));
		},
		ui.signal,
	);
	for (const [index, layer] of layers.entries()) {
		const preview = previews[index]!;
		for (const [relative, state] of preview.files)
			filesForCleanup.set(removalKey(layer, relative), {state, relative, layer});
		for (const entry of preview.skipped) skipped.push(`${describe(layer, entry.relativePath)} (${entry.reason})`);
	}
	const pending: PendingCleanup | undefined =
		ui.reviewSync || active.inventory || filesForCleanup.size
			? {
					files: filesForCleanup,
					async apply(freshIndex, selected) {
						await assertLibraryProjectPath(config, context.libraryPath);
						const checkedLayers = await mapConcurrent(
							layers,
							METADATA_CONCURRENCY,
							async layer => {
								if (layer.profile) await assertLayer(config, layer);
								const approved = new Map<string, FileState>();
								for (const [key, file] of filesForCleanup)
									if (file.layer === layer && (!selected || selected.has(key))) approved.set(file.relative, file.state);
								const candidates = selected
									? new Set([...approved.keys()].filter(file => freshIndex.has(file)))
									: freshIndex;
								const fresh = await planTrackedLibraryCleanup(layer.root, candidates, ...args(layer));
								assertSameCleanupPlan(approved, fresh.files);
								return approved.size ? {layer, approved} : undefined;
							},
							ui.signal,
						);
						const approvedLayers = checkedLayers.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
						for (const {layer, approved} of approvedLayers) {
							await active.checkOwner();
							await assertLayer(config, layer);
							const result = await removeTrackedLibraryPaths(
								layer.root,
								new Set(approved.keys()),
								...args(layer),
								approved,
							);
							for (const file of result.removed) removed.push(describe(layer, file));
							if (result.removed.length !== approved.size)
								throw new RepoLibError(
									'Library paths changed while applying the approved removals. Review the remaining changes.',
								);
						}
						return approvedLayers.length > 0;
					},
				}
			: undefined;
	const payload =
		active.inventory ??
		(await walkRegularFiles(
			context.libraryPath,
			{excludedRoots: nestedRoots(context, 'library'), mirrorRoot: context.worktreePath},
			ui.signal,
		));
	for (const item of payload.skipped) skipped.push(`${item.relativePath} (${item.reason})`);
	const files = payload.files.filter(file => !isTracked(file));
	return {isTracked, files, removed, skipped, pending};
}

type VaultSetupRequest = Exclude<VaultRequest, {file: string}>;
type WorkspaceIdentity = Pick<RepoLibConfig, 'libraryRoot' | 'worktreeRoot' | 'vault'>;
async function readWorkspace(options: ConfigPathOptions) {
	try {
		return await loadConfigFile(options);
	} catch (error) {
		if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') return null;
		throw error;
	}
}

function checkVaultSelection(previous: ConfigFile | null, expected: WorkspaceIdentity | null | undefined) {
	const config = previous && activeConfig(previous);
	if (
		expected !== undefined &&
		(config?.libraryRoot !== expected?.libraryRoot ||
			config?.worktreeRoot !== expected?.worktreeRoot ||
			!isDeepStrictEqual(config?.vault, expected?.vault))
	)
		throw staleReview();
	return config;
}

function shareablePath(file: string, root: string) {
	if (
		!file ||
		!isWellFormedUnicode(file) ||
		isReservedPayloadPath(file) ||
		file.includes('\0') ||
		file.split('/').some(part => !part || part === '.' || part === '..' || path.basename(part) !== part) ||
		path.isAbsolute(file) ||
		hasWindowsStreamPath(path.join(root, fromPortablePath(file))) ||
		!isPathInside(root, path.join(root, fromPortablePath(file)), {allowEqual: false})
	)
		throw new RepoLibError('Choose one project-relative file. Reserved paths, links and directories cannot be shared.');
}

/** Only this member's effective linked base files participate. All copies enter
 * the review in restore orientation, then outgoing snapshots are reversed. */
async function syncLinkedFiles(ui: WorkflowUi, options: WorkflowOptions, file: string, session: VaultSession) {
	const {active, rows, changes} = await inspectSavedFiles(ui, options, true, undefined, file);
	await session.checkFresh();
	if (!rows.length) {
		if (file) throw new RepoLibError('This linked file is unavailable in the current project.');
		ui.info('No linked files in this view. Share or join a saved base file first.');
		return;
	}
	const {context} = active;
	const publish: string[] = [];
	const replace: string[] = [];
	const create: string[] = [];
	const remember: string[] = [];
	const skipped: string[] = [];
	const selected: PlannedCopy[] = [];
	const display = (name: string) => transferText(JSON.stringify(name));
	for (const row of rows) {
		const name = row.file;
		if (row.condition === 'blocked' || row.condition === 'tracked') {
			if (file)
				throw new RepoLibError('Cannot sync a tracked or unavailable file. Check Git, links and file permissions.');
			skipped.push(display(name) + (row.condition === 'tracked' ? ' (tracked)' : ' (unavailable)'));
			continue;
		}
		const copy = changes.get(name);
		if (!copy) continue;
		let change = row.linkChange;
		if (change === 'conflict' || change === 'unknown') {
			const reason = change === 'conflict' ? 'Both copies changed' : 'No previous match is known';
			if (!file) {
				skipped.push(display(name) + ' (' + reason + ')');
				continue;
			}
			const choice = await ui.select(reason + ' for ' + display(name) + '. Which change should be reviewed?', [
				{value: 'skip', label: 'Keep both copies unchanged'},
				{value: 'local', label: 'Use this worktree’s file for all joined members'},
				{value: 'incoming', label: 'Replace this worktree’s file with the saved copy'},
			]);
			if (choice === 'skip') {
				ui.info('Kept both copies unchanged.');
				return;
			}
			if (choice !== 'local' && choice !== 'incoming') throw staleReview();
			change = choice;
			await session.checkFresh();
		}
		if (change === 'local') {
			if (!copy.state.destination) throw staleReview();
			publish.push(name);
			selected.push({...copy, state: {source: copy.state.destination, destination: copy.state.source}});
		} else {
			if (change === 'match') remember.push(name);
			else if (change === 'incoming') (copy.state.destination ? replace : create).push(name);
			else throw staleReview();
			selected.push(copy);
		}
	}
	if (skipped.length)
		ui.warn('Left unchanged. Sync a single linked file to resolve a conflict.\n' + skipped.join('\n'));
	if (!selected.length) {
		if (!skipped.length) ui.success('All linked files match. Nothing to sync.');
		return;
	}
	const notice = [
		'Updates to the library affect every member that joined the file. Only this checkout can receive files. Git stays unchanged.',
		...(remember.length ? ['Remembering a match records the current agreement without rewriting either file.'] : []),
		...(skipped.length
			? [transferCount(skipped.length, 'file') + ' left out. Check conflicts and unavailable files separately.']
			: []),
	].join(' ');
	const review: SyncReview = {
		direction: 'linked',
		sourceRoot: context.libraryPath,
		destinationRoot: context.worktreePath,
		publish,
		replace,
		create,
		remember,
		removeFromLibrary: [],
		linkedFiles: selected.map(copy => copy.relativePath),
		notice,
	};
	let approved = selected;
	if (ui.reviewSync) {
		const answer = await ui.reviewSync(review, scopedReader(reviewFileReader(active, selected, review)));
		if (answer === false) throw new CancelledError('Linked sync cancelled. Both copies are unchanged.');
		if (answer !== true) {
			if (!isReviewSelection(review, answer)) throw new RepoLibError('Choose files from this linked sync review.');
			const include = new Set(answer);
			approved = selected.filter(copy => include.has(copy.relativePath));
		}
	} else {
		for (const [title, group] of [
			['Update the library for all joined members', publish],
			['Replace in this worktree', replace],
			['Restore missing files here', create],
			['Remember matching files', remember],
		] as const)
			if (group.length) ui.info(title + '\n' + group.map(display).join('\n'));
		await confirmOrCancel(ui, notice + '\nSync these linked files?', 'Sync linked files');
	}
	const sending = new Set(publish);
	const matching = new Set(remember);
	const names = approved.map(copy => copy.relativePath);
	const localWrites: string[] = [];
	await using lock = await lockWorkspace(options);
	const verifyScope = lockedProfileScope(active);
	await verifyScope(names, ui.signal);
	const fresh = await reportInventory(active.config, context, ui.signal, 'linked');
	await mapConcurrent(
		approved,
		METADATA_CONCURRENCY,
		async copy => {
			const name = copy.relativePath;
			const {source, destination} = copyLocations(active, copy, !sending.has(name));
			if (fileLayer(fresh, name).profile || !session.tree.linked(sending.has(name) ? destination : source))
				throw staleReview();
			await assertCopyState(source, destination, copy.state);
		},
		ui.signal,
	);
	// Stage every outgoing copy in the vault transaction before changing the
	// checkout. The worktree has its own atomic replacement boundary per file.
	try {
		const outgoing = approved.filter(copy => sending.has(copy.relativePath));
		if (outgoing.length > 1) {
			const checks = concurrentChecks();
			await mapConcurrent(
				outgoing,
				24,
				copy => copyPlannedFile(ui, active, copy, false, verifyScope, checks),
				ui.signal,
			);
		} else {
			for (const copy of outgoing) await copyPlannedFile(ui, active, copy, false, verifyScope);
		}
		for (const copy of approved) {
			if (sending.has(copy.relativePath) || matching.has(copy.relativePath)) continue;
			await copyPlannedFile(ui, active, copy, true, verifyScope);
			localWrites.push(copy.relativePath);
		}
		await verifyProfileScope(active, names, ui.signal);
		const finalChecks = approved.filter(({relativePath: name}) => sending.has(name) || matching.has(name));
		if (finalChecks.length) {
			const inspect = payloadInspector();
			const hasMatches = finalChecks.some(({relativePath: name}) => matching.has(name));
			const verified = await mapConcurrent(
				finalChecks,
				hasMatches ? COPY_PLAN_CONCURRENCY : METADATA_CONCURRENCY,
				async copy => {
					const {relativePath: name, comparison} = copy;
					const {source: saved, destination: local} = copyLocations(active, copy, true);
					const captured = sending.has(name) ? copy.state.source : copy.state.destination;
					const current = await inspectProfileFile(context.worktreePath, name, inspect);
					if (!comparison || !captured || !sameFileState(captured, current.state)) throw staleReview();
					if (matching.has(name)) {
						if (comparison.localDigest !== (await fileDigest(local, captured, ui.signal))) throw staleReview();
						return {saved, digest: comparison.localDigest};
					}
					return undefined;
				},
				ui.signal,
			);
			for (const match of verified) if (match) session.tree.rememberMatch(match.saved, match.digest);
		}
		await lock.commit();
	} catch (error) {
		if (localWrites.length)
			ui.warn('Already restored here. Check these files before retrying.\n' + localWrites.map(display).join('\n'));
		throw error;
	}
	ui.success('Synced ' + transferCount(approved.length, 'linked file') + '. Other checkouts are unchanged.');
}

async function changeVaultLink(
	ui: WorkflowUi,
	request: Extract<VaultRequest, {file: string}>,
	options: WorkflowOptions,
	config: RepoLibConfig,
) {
	const session = activeVault();
	if (!session) throw new RepoLibError('Link or create an encrypted library first.');
	const {action} = request;
	let file = request.file;
	if (file) shareablePath(file, session.root);
	if (action === 'sync') {
		await syncLinkedFiles(ui, options, file, session);
		return session.binding;
	}
	const pickOffer = async (project: string) => {
		const offers = session.tree.offers(project);
		if (!offers.length)
			throw new RepoLibError(
				'No new shared files are available. Another worktree can share a saved base file from this project.',
			);
		await session.checkFresh();
		const choice = await ui.select(
			'Choose a shared file to join',
			offers.map(name => ({label: transferText(name), value: name})),
		);
		if (!offers.includes(choice)) throw staleReview();
		return choice;
	};
	let registered: ActiveProject<Omit<ProjectContext, 'nestedProjects'>> | undefined;
	if (action === 'join') {
		const root = await findGitRoot(await withCwd(options), ui.signal);
		const relative = relativeProjectPath(config, root);
		if (!isRegisteredProject(config, relative)) {
			checkSelectedProject(options, config, root);
			checkProfileSelection(config, relative, options);
			await assertConfiguredRootsExist(config);
			await assertSafePath(config.worktreeRoot, root, {allowRoot: true, allowMissing: false});
			await assertRegisteredProjectIdentity(config, relative);
			await assertLibraryProjectPath(config, projectPaths(config, relative).libraryPath);
			if (!file) file = await pickOffer(relative);
			else if (!session.tree.offers(relative).includes(file))
				throw new RepoLibError('This file is unavailable or already exists in the current library view.');
			shareablePath(file, root);
			registered = await activeProject(ui, options, {config, project: relative, file});
		}
	}
	const tracked = new Set<string>();
	const {active, state} = await profileProject(options, ui.signal, undefined, tracked);
	const {context} = active;
	const project = context.relativePath;
	if (
		!isDeepStrictEqual(active.config, registered?.config ?? config) ||
		(registered && registered.context.relativePath !== project)
	)
		throw staleReview();
	const pickedOffer = action === 'join' && !file;
	if (pickedOffer) file = await pickOffer(project);
	shareablePath(file, context.worktreePath);
	const inspect = payloadInspector();
	const [stored, local] = await drainAll([
		inspectProfileFile(context.libraryPath, file, inspect),
		inspectProfileFile(context.worktreePath, file, inspect),
	]);
	const target = stored.path;
	const display = transferText(JSON.stringify(file));
	const linked = session.tree.linked(target);
	if (action === 'join') {
		if (stored.state)
			throw new RepoLibError('A private saved file already exists. Joining never replaces a saved copy.');
		if (!session.tree.offers(project).includes(file))
			throw new RepoLibError('No matching shared file is available for this project.');
		await checkProfilePath(active, file, {root: context.libraryPath});
	} else {
		if (!stored.state || fileLayer(state, file).profile)
			throw new RepoLibError('Choose an existing base file. Profile overrides stay private.');
		if (action === 'share' && linked) throw new RepoLibError('This file is already linked.');
		if (action === 'detach' && !linked) throw new RepoLibError('This file is already private to this worktree.');
	}
	const checkLocked = async (verify: (files: readonly string[], signal?: AbortSignal) => Promise<unknown>) => {
		await verify([file], ui.signal);
		await verifyProfileFiles([stored, local], ui.signal);
		if (session.tree.linked(target) !== linked) throw staleReview();
	};
	if (pickedOffer) {
		await checkLocked((files, signal) => verifyProfileScope(active, files, signal));
	} else {
		const scope = {
			config: active.config,
			isChild: createNestedProjectMatcher(context.nestedProjects.map(child => child.worktreePath)),
			tracked: await checkoutTrackedPathMatcher(context.worktreePath, tracked),
		};
		await drainAll([
			assertScopeStorage(active.config, active, []),
			assertFilesInScope(active, scope, [file], ui.signal),
			verifyProfileFiles([stored, local], ui.signal),
		]);
		if (session.tree.linked(target) !== linked) throw staleReview();
	}
	await session.checkFresh();
	const verb = action === 'share' ? 'Share' : action === 'join' ? 'Join' : 'Detach';
	const detail =
		action === 'share'
			? 'Other linked worktrees can see this filename and choose to join. Updates from any joined worktree replace the same saved version.'
			: action === 'join'
				? 'This worktree will use the same saved version as the other members. Future updates from any member replace it. Sync linked files separately to copy it here.'
				: 'Keep the current saved bytes as an independent private copy. Other members keep their versions.';
	await confirmOrCancel(
		ui,
		[
			verb + ' ' + display + ' in ' + transferText(JSON.stringify(project)) + '?',
			detail,
			'No checkout files will be changed. Profile overrides stay private.',
		].join('\n'),
		verb + ' file',
	);
	await using lock = await lockWorkspace(options);
	const verifyScope = lockedProfileScope(active);
	await checkLocked((files, signal) => verifyScope(files, signal));
	session.tree.share(action, project, target);
	// Do not publish a reference to a damaged or incompletely stored value.
	const saved = await fileDigest(target, undefined, ui.signal);
	// Joining a peer never imports its checkout history. A pre-existing
	// different file needs an explicit choice on the first sync.
	if (action !== 'detach' && local.state && !state.owners.get(payloadPathIdentity(file))?.profile) {
		await verifyScope([file], ui.signal);
		if (saved === (await fileDigest(local.path, local.state, ui.signal))) session.tree.rememberMatch(target, saved);
	}
	await verifyProfileScope(active, [file], ui.signal);
	await verifyProfileFile(local);
	await lock.commit();
	ui.success(
		display +
			(action === 'detach'
				? ' is now private to this worktree.'
				: ' is now linked. No checkout files changed. Use Sync linked files or repo-lib vault sync to review changes.'),
	);
	return session.binding;
}

/** Vault commands use the same config preconditions and project boundaries
 * as sync. A file link changes the saved view only. */
export async function vaultWorkflow(
	ui: WorkflowUi,
	request: VaultRequest,
	options: WorkflowOptions = {},
	expected?: WorkspaceIdentity | null,
): Promise<VaultBinding | undefined> {
	ui.signal?.throwIfAborted();
	if (!isVaultRequest(request)) throw new RepoLibError('Invalid encrypted library request.');
	const previous = await readWorkspace(options);
	const selected = checkVaultSelection(previous, expected);
	if ('file' in request || request.action === 'info' || request.action === 'verify') {
		if (!selected?.vault)
			throw new RepoLibError(
				'No encrypted library is active. Use "repo-lib vault create", "repo-lib vault encrypt" or "repo-lib vault link".',
			);
		if (request.action === 'verify') {
			const {binding, files, addresses, bytes} = await withVault(ui, options, async () => {
				if (!isDeepStrictEqual(await loadConfig(options), selected)) throw staleReview();
				const session = activeVault()!;
				const result = await ui.busy('Checking encrypted files in this workspace…', () =>
					session.tree.verify(ui.signal, (completed, total) =>
						ui.progress?.(`Verifying saved data · ${completed} of ${total}`),
					),
				);
				if (!isDeepStrictEqual(await readWorkspace(options), previous)) throw staleReview();
				return {binding: session.binding, ...result};
			});
			ui.success(
				'Verified ' +
					transferCount(files, 'saved file') +
					' (' +
					transferSize(bytes) +
					')' +
					(addresses ? ' and ' + addresses + (addresses === 1 ? ' restore address' : ' restore addresses') : '') +
					' in this workspace, including all profiles. No checkout files were compared or changed.',
			);
			return binding;
		}
		return withVault(ui, options, async () => {
			const config = await loadConfig(options);
			if (!isDeepStrictEqual(config, selected)) throw staleReview();
			if ('file' in request) return changeVaultLink(ui, request, options, config);
			const session = activeVault()!;
			ui.info(
				[
					'Encrypted library unlocked',
					transferText(config.libraryRoot),
					transferCount(config.projects.length, 'project') +
						' · ' +
						transferCount(session.tree.linkedCount, 'linked file') +
						' in this worktree',
					'New files are private. Share and join individual base files to link them.',
				].join('\n'),
			);
			const available = session.tree.offersForProjects(config.projects);
			for (const project of config.projects) {
				const offers = available.get(project);
				if (offers?.length)
					ui.info(
						'Available to join in ' +
							transferText(JSON.stringify(project)) +
							'\n' +
							offers.map(file => transferText(JSON.stringify(file))).join('\n'),
					);
			}
			return session.binding;
		});
	}
	return (await setupVault(ui, request, options, previous)).vault;
}

async function checkedFolder(ui: WorkflowUi, label: string, detail: string, cwd: string, initial?: string) {
	const raw = await ui.text(label, initial, {detail});
	if (!raw.trim()) throw new RepoLibError('Choose a folder.');
	const absolute = path.resolve(cwd, expandHome(raw));
	if ((await canonicalizePath(absolute)) !== absolute)
		throw new ConfigError('Use the real folder path, with no links or aliases.', 'ROOTS_OVERLAP');
	return absolute;
}

// Bind destinations that do not exist yet to the nearest existing parent.
// Creation must remain exclusive and leave existing folders in place.
async function folderWitness(folder: string, label: string) {
	let existing = folder;
	while ((await getPathType(existing)) === 'missing') {
		const parent = path.dirname(existing);
		if (parent === existing) throw new RepoLibError('A parent folder is unavailable.');
		existing = parent;
	}
	const identity = await readDirectoryIdentity(existing, label);
	return async () => {
		await assertInitDirectoryIdentity(existing, identity, label);
		if ((await canonicalizePath(folder)) !== folder) throw staleReview();
		if (existing !== folder && (await getPathType(folder)) !== 'missing') throw staleReview();
	};
}

function encryptedRegistry(
	previous: ConfigFile | null,
	name: string,
	config: RepoLibConfig,
	replace: boolean,
): WorkspaceRegistry {
	const base = previous && workspaceRegistry(previous);
	const next: WorkspaceRegistry = !base
		? {active: name, format: 'repo-lib-vaults-1', workspaces: [{config, name, archived: false}]}
		: replace
			? {
					format: 'repo-lib-vaults-1',
					active: base.active,
					workspaces: base.workspaces.map(workspace =>
						workspace.name === base.active ? {...workspace, config} : workspace,
					),
				}
			: withWorkspace(base, name, config);
	validateWorkspaceRegistry(next);
	return next;
}

async function setupVault(
	ui: WorkflowUi,
	request: VaultSetupRequest,
	options: WorkflowOptions,
	previous: ConfigFile | null,
): Promise<RepoLibConfig> {
	ui.onVaultSetup?.();
	const {action} = request;
	const old = previous && activeConfig(previous);
	const linking = action === 'link',
		backingUp = action === 'backup',
		recovering = action === 'recover',
		migrating = action === 'encrypt';
	if (migrating && (!old || old.vault)) throw new RepoLibError('Select a plaintext workspace to encrypt.');
	if (backingUp && !old?.vault) throw new RepoLibError('Select an encrypted workspace for the backup.');
	if (previous && (migrating || backingUp)) {
		await assertWorkspaceIsolation(previous, options);
		await assertCanonicalConfig(activeConfig(previous));
	}
	const name = normalizeWorkspaceName(
		request.name ??
			(previous && !migrating && !backingUp
				? await ui.text('Workspace name', 'Work or Personal', {
						initial: '',
						detail: 'Choose a new name. The existing workspaces will stay in the list.',
					})
				: 'Default'),
	);
	if (
		previous &&
		!migrating &&
		!backingUp &&
		workspaceRegistry(previous).workspaces.some(workspace => workspace.name.toLowerCase() === name.toLowerCase())
	)
		throw new RepoLibError('A workspace with this name already exists. Choose a unique name.');
	const cwd = await withCwd(options);
	const backupRoot = recovering
		? await checkedFolder(
				ui,
				'Encrypted backup folder',
				'Choose the backup itself. A working library cannot be imported as a backup.',
				cwd,
			)
		: undefined;
	const libraryRoot = await checkedFolder(
		ui,
		backingUp
			? 'New encrypted backup folder'
			: linking
				? 'Existing encrypted library folder'
				: 'Encrypted library folder',
		linking
			? 'Choose the exact library used by another worktree.'
			: 'Use a new or empty private folder on a local disk outside Git. Keep the passphrase or protected key file elsewhere.',
		cwd,
	);
	const worktreeRoot =
		backingUp || migrating
			? old!.worktreeRoot
			: await checkedFolder(
					ui,
					'Worktree directory',
					recovering
						? 'Choose existing matching Git checkouts outside other workspaces. Nothing will be restored into them.'
						: 'Choose a separate folder for your Git projects. No private files will be imported or restored.',
					cwd,
					previous || recovering ? undefined : cwd,
				);
	const protectedRoots = previous ? await protectedWorkspaceRoots(previous) : [];
	if (
		rootsOverlap(worktreeRoot, libraryRoot) ||
		(!backingUp && !migrating && protectedRoots.some(root => rootsOverlap(root, worktreeRoot))) ||
		(!linking && protectedRoots.some(root => rootsOverlap(root, libraryRoot))) ||
		(backupRoot && [libraryRoot, worktreeRoot, ...protectedRoots].some(root => rootsOverlap(root, backupRoot)))
	)
		throw new ConfigError(
			'Keep the new library, backup, worktree and existing workspace folders separate.',
			'ROOTS_OVERLAP',
		);
	const roots = [libraryRoot, worktreeRoot, ...(backupRoot ? [backupRoot] : [])];
	const excluded = await credentialExclusions(previous, options, roots);
	// Never read even a header via a worktree, a configuration alias or Git.
	const base = await createConfig({libraryRoot, worktreeRoot});
	await assertConfigOutsideRoots(base, options, previous);
	await assertOutsideGitAdministration(worktreeRoot);
	await assertOutsideGitAdministration(libraryRoot, true);
	if (backupRoot) await assertConfigOutsideRoots({...base, libraryRoot: backupRoot}, options, previous);
	if (
		linking &&
		previous &&
		workspaceRegistry(previous).workspaces.some(
			({config}) =>
				rootsOverlap(config.worktreeRoot, libraryRoot) ||
				(rootsOverlap(config.libraryRoot, libraryRoot) && (!config.vault || config.libraryRoot !== libraryRoot)),
		)
	)
		throw new RepoLibError('Choose the exact encrypted library folder outside every worktree.');
	const reopening =
		linking || (!backingUp && (await getPathType(path.join(libraryRoot, VAULT_DIRECTORY))) === 'directory');
	if (!reopening) await assertLibraryDestination(libraryRoot);
	const checkLibrary = await folderWitness(libraryRoot, 'Encrypted folder');
	const checkWorktree = await folderWitness(worktreeRoot, 'Worktree');
	const checkPlain = migrating ? await folderWitness(old!.libraryRoot, 'Plaintext library') : undefined;
	using existing = reopening
		? await VaultSession.open(ui, libraryRoot, excluded, options, {kind: 'library'})
		: undefined;
	using sourceSession = backupRoot
		? await VaultSession.open(ui, backupRoot, excluded, options, {kind: 'backup', worktree: worktreeRoot})
		: backingUp
			? await VaultSession.open(ui, old!.libraryRoot, excluded, options, {kind: 'library', config: old!})
			: undefined;
	const sourceConfig = backupRoot
		? {...sourceSession!.backup!, worktreeRoot, libraryRoot: backupRoot}
		: backingUp || migrating
			? old!
			: undefined;
	const data = sourceConfig ? backupRegistry(sourceConfig) : backupRegistry(base);
	// Excluded project and profile associations must remain usable with the preserved plaintext library.
	const previousCopy =
		migrating && old?.archivedProjects?.length
			? path.join(path.dirname(getConfigPath(options)), 'before-encryption-' + randomUUID() + '.json')
			: undefined;
	const destination: RepoLibConfig = {...data, libraryRoot, worktreeRoot};
	const makeNext = (vault: VaultBinding) => encryptedRegistry(previous, name, {...destination, vault}, migrating);
	const planned = backingUp ? undefined : makeNext({id: existing?.id ?? vaultId(), member: vaultId()});
	async function revalidate() {
		ui.signal?.throwIfAborted();
		if (!isDeepStrictEqual(await readWorkspace(options), previous))
			throw new ConfigError('The configuration changed during setup. Reload the workspace list and try again.');
		if (planned) await assertWorkspaceIsolation(planned, options);
		if (previous) {
			if (!linking && (await protectedWorkspaceRoots(previous)).some(root => rootsOverlap(root, libraryRoot)))
				throw staleReview();
			if (migrating || backingUp) {
				await assertCanonicalConfig(activeConfig(previous));
				await assertWorkspaceIsolation(previous, options);
			}
			if (backupRoot && (await protectedWorkspaceRoots(previous)).some(root => rootsOverlap(root, backupRoot)))
				throw staleReview();
		}
		await assertConfigOutsideRoots(base, options, previous);
		await assertOutsideGitAdministration(worktreeRoot);
		await assertOutsideGitAdministration(libraryRoot, true);
		await checkPlain?.();
		await sourceSession?.checkFresh();
		if (backingUp) await sourceSession!.checkMemberRoots(libraryRoot);
		await existing?.checkFresh();
		if (existing && !existing.tree.registrations.includes(worktreeRoot)) await existing.checkMemberRoots(worktreeRoot);
	}
	await revalidate();
	const sourceView = <T>(fn: () => Promise<T>) => (sourceSession ? inVault(sourceSession, fn) : fn());
	const progress = ui.progress && sourceConfig ? transferProgress(ui) : undefined;
	const scan = (report = progress?.scan) => sourceView(() => snapshot(sourceConfig!, ui.signal, report));
	const source = sourceConfig
		? await ui.busy('Checking all saved profiles, restore addresses and Git indexes', scan)
		: undefined;
	// If the library commit survived but saving the local selection failed,
	// a new full review can finish only the original, unchanged enrollment.
	const receipt = (folder: Awaited<ReturnType<typeof readDirectoryIdentity>>) =>
		setupFingerprint(options, [
			action,
			migrating ? workspaceRegistry(previous!).active : name,
			worktreeRoot,
			String(folder.dev),
			String(folder.ino),
			libraryRoot,
			source?.config.libraryRoot,
			source?.checksum,
		]);
	let pending: string | undefined;
	if (existing) {
		const overlaps = existing.tree.registrations.some(root => rootsOverlap(root, worktreeRoot));
		if (overlaps && (await getPathType(worktreeRoot)) === 'directory') {
			pending = existing.tree.pendingEnrollment(
				worktreeRoot,
				receipt(await readDirectoryIdentity(worktreeRoot, 'Worktree')),
			);
		}
		if (!pending && !linking)
			throw new RepoLibError(
				'Choose a new or empty folder. This encrypted library does not match an unfinished setup.',
			);
		if (overlaps && !pending)
			throw new RepoLibError('This work folder overlaps a worktree already linked to this library.');
	}
	const title = backingUp
		? 'Create encrypted backup'
		: recovering
			? 'Recover encrypted backup'
			: linking
				? 'Link worktree'
				: migrating
					? 'Encrypt library'
					: 'Create encrypted library';
	const message = [
		title + '?',
		...(pending ? ['Finish the earlier setup using the existing verified copy. No saved files will be replaced.'] : []),
		...(!backingUp ? ['Workspace “' + transferText(migrating ? workspaceRegistry(previous!).active : name) + '”'] : []),
		...(source ? ['Source ' + transferText(source.config.libraryRoot), ...transferReview(source)] : []),
		'Worktree ' + transferText(worktreeRoot),
		(linking ? 'Library ' : 'Destination ') + transferText(libraryRoot),
		...(migrating ? ['The old plaintext library stays in place, unencrypted. Only the new copy becomes active.'] : []),
		...(previousCopy
			? [
					'Keep the original workspace configuration, including archived projects, at ' +
						transferText(previousCopy) +
						'. Archived files remain in the plaintext library.',
				]
			: []),
		...(backingUp
			? [
					'Only the active worktree is included, with all its profiles. Linked files become independent copies. Other worktrees and their private files are excluded.',
				]
			: [
					'No checkout files change. New files are private to this worktree. Sharing requires a separate choice for each file.',
				]),
		...(previous && !backingUp && !('workspaces' in previous) ? [multiWorkspaceNotice] : []),
		...(!backingUp ? ['Older versions cannot use the encrypted workspace list.'] : []),
		'Use a local disk with reliable locking. Never sync an open library through a network or cloud folder.',
		'The passphrase unlocks the whole library. Keep it safe. There is no password reset.',
	].join('\n');
	if (source) {
		if (!(await confirmTransfer(ui, message, title, source))) throw new CancelledError();
	} else await confirmOrCancel(ui, message, title);
	await revalidate();
	if (backingUp) ui.info('Choose credentials for the backup. Keep them available for recovery.');
	if (recovering) ui.info('Choose credentials for the new working library.');
	using credentials = existing ? undefined : await prepareVault(ui, excluded, options);
	await revalidate();
	await checkLibrary();
	await checkWorktree();
	await mkdir(path.dirname(getConfigPath(options)), {recursive: true, mode: 0o700});
	await using _lock = await lockConfig(options);
	await revalidate();
	await checkLibrary();
	await checkWorktree();
	if (!existing) await assertLibraryDestination(libraryRoot);
	const reporting = source && progress?.apply({source, importing: recovering}, true);
	if (source && !sameSnapshot(source, await scan(reporting?.recheck))) throw staleReview();
	if (source) await readDirectoryIdentity(worktreeRoot, 'Worktree');
	const worktree = await ensureDirectory(worktreeRoot, 'Worktree');
	await revalidate();
	await checkLibrary();
	ui.signal?.throwIfAborted();
	let complete = false;
	try {
		using created = credentials
			? await VaultSession.create(ui, libraryRoot, credentials, backingUp ? data : undefined)
			: undefined;
		const target = existing ?? created!;
		await target.begin();
		if (pending) {
			if (target.tree.pendingEnrollment(worktreeRoot, receipt(worktree)) !== pending) throw staleReview();
			target.resumeEnrollment(worktreeRoot, pending);
		} else target.enroll(backingUp ? '' : worktreeRoot);
		if (source) {
			await ui.busy('Encrypting and verifying saved files', () =>
				sourceView(() =>
					inVault(target, async () => {
						if (!pending) {
							reporting?.startCopy();
							await copySnapshot(source, destination, ui.signal, reporting?.copied, reporting?.staging);
						}
						const copy = await snapshot(destination, ui.signal, reporting?.verifyCopy);
						if (copy.checksum !== source.checksum)
							throw new RepoLibError('Encrypted copy verification failed. The original workspace remains selected.');
					}),
				),
			);
			if (!sameSnapshot(source, await scan(reporting?.verifySource))) throw staleReview();
		}
		await revalidate();
		await assertInitDirectoryIdentity(worktreeRoot, worktree, 'Worktree');
		if (previousCopy) await saveConfig(old!, {...options, configPath: previousCopy}, null);
		if (!backingUp) target.tree.recordEnrollment(receipt(worktree));
		await target.commit();
		complete = true;
		if (backingUp) {
			ui.success(
				'Verified encrypted backup created at ' + transferText(libraryRoot) + '. The current library is unchanged.',
			);
			return old!;
		}
		const next = makeNext(target.binding);
		// The binding is immutable. Later commits by peers preserve this
		// enrollment and must not strand it between publication and selection.
		await target.checkPublishedLocation();
		await saveWorkspaceRegistry(next, options, previous);
		target.remember();
		if (migrating)
			ui.warn(
				'Your original plaintext files remain in ' + transferText(old!.libraryRoot) + '. Keep that copy protected.',
			);
		ui.success(
			title +
				' complete. ' +
				(source
					? 'Verified the saved files and profiles. No checkout files changed.'
					: 'Add or register a project to get started.'),
		);
		return activeConfig(next);
	} catch (error) {
		if (complete)
			throw new RecoveryRequiredError(
				'The library commit succeeded. Check the workspace list. If the workspace is missing, repeat the same setup with the same folders and credentials for a fresh review. Keep the encrypted folder at ' +
					transferText(libraryRoot) +
					'.',
				1,
				{cause: error},
			);
		if (!existing)
			ui.warn(
				'If an incomplete encrypted folder remains at ' +
					transferText(libraryRoot) +
					', inspect it before starting again in a new folder.',
			);
		throw error;
	}
}

const multiWorkspaceNotice =
	'This saves a workspace list in your configuration. Older versions of Repo Lib cannot open it. Each workspace keeps its own projects and profiles.';

export async function workspaceWorkflow(
	ui: WorkflowUi,
	request: WorkspaceRequest,
	options: WorkflowOptions = {},
	expected?: readonly WorkspaceSummary[],
) {
	ui.signal?.throwIfAborted();
	const previous = await loadConfigFile(options);
	const registry = workspaceRegistry(previous);
	const summary = expected || request.action === 'list' ? workspaceSummary(previous) : [];
	if (expected && !isDeepStrictEqual(summary, expected))
		throw new RepoLibError('The workspace list changed. Reload before choosing a workspace.');
	if (request.action === 'list') {
		for (const item of summary) {
			ui.signal?.throwIfAborted();
			const status = item.active ? ' (active)' : item.archived ? ' (archived)' : '';
			ui.info(
				`${item.name}${status} · ${item.projectCount} ${item.projectCount === 1 ? 'project' : 'projects'}\n  Worktree: ${JSON.stringify(item.worktreeRoot)}\n  Library:  ${JSON.stringify(item.libraryRoot)}`,
			);
		}
		return;
	}
	const named = (name: string) => {
		const key = name.toLowerCase();
		return registry.workspaces.find(item => item.name.toLowerCase() === key);
	};
	if (request.action === 'add') {
		const name = normalizeWorkspaceName(
			request.name ??
				(await ui.text('Workspace name', 'Work or Personal', {
					initial: '',
					detail: 'Choose a unique name of up to 48 characters, including archived workspace names.',
				})),
		);
		if (named(name)) throw new RepoLibError('A workspace with this name already exists. Choose a unique name.');
		const mode = await setupMode(ui, true);
		if (mode === 'create' || mode === 'link' || mode === 'recover')
			return (await setupVault(ui, {action: mode, name}, options, previous)).vault;
		if (mode === 'backup') await transferWorkflow(ui, 'import', options, undefined, {name, previous});
		else await initializeLibrary(ui, options, mode, {name, previous});
		return;
	}
	const target = named(normalizeWorkspaceName(request.target));
	if (!target) throw new RepoLibError('Workspace not found. Run "repo-lib workspace list" to see the saved names.');
	const current = target.name === registry.active;
	let active = registry.active;
	let updated = target;
	let message: string;
	switch (request.action) {
		case 'switch':
			if (target.archived) throw new RepoLibError('Unarchive this workspace before switching to it.');
			if (current) {
				ui.info(`“${target.name}” is already active.`);
				return;
			}
			active = target.name;
			message = `Switched to “${active}”. No files were copied or restored.`;
			break;
		case 'rename': {
			const name = normalizeWorkspaceName(
				request.name ??
					(await ui.text('New workspace name', '', {
						initial: target.name,
						detail: 'Only the name changes. Both folders stay where they are.',
					})),
			);
			if (name === target.name) return;
			const duplicate = named(name);
			if (duplicate && duplicate !== target) throw new RepoLibError('Choose a unique workspace name.');
			if (!('workspaces' in previous)) await confirmOrCancel(ui, multiWorkspaceNotice, 'Save workspace list');
			updated = {...target, name};
			if (current) active = name;
			message = `Renamed “${target.name}” to “${name}”.`;
			break;
		}
		case 'archive':
		case 'unarchive': {
			const archived = request.action === 'archive';
			if (target.archived === archived)
				throw new RepoLibError(
					archived ? 'This workspace is already archived.' : 'This workspace is already available.',
				);
			if (current) throw new RepoLibError('Switch to another workspace before archiving this one.');
			updated = {...target, archived};
			message = `${archived ? 'Archived' : 'Unarchived'} “${target.name}”. All files and settings were kept.`;
			break;
		}
	}
	const workspaces =
		updated === target ? registry.workspaces : registry.workspaces.map(item => (item === target ? updated : item));
	ui.signal?.throwIfAborted();
	await using _lock = await lockWorkspace(options);
	if (request.action === 'switch') {
		await drainAll([
			assertCanonicalConfig(target.config),
			assertConfiguredRootsExist(target.config),
			assertWorkspaceIsolation({...registry, active, workspaces}, options),
		]);
	}
	ui.signal?.throwIfAborted();
	await saveWorkspaceRegistry({...registry, active, workspaces}, options, previous);
	ui.success(message);
	return undefined;
}

export async function initWorkflow(ui: WorkflowUi, options: SetupOptions = {}): Promise<RepoLibConfig> {
	ui.signal?.throwIfAborted();
	// An unreadable workspace can still own the only mapping between profiles and private files.
	const previous = await loadConfigFile(options).catch((error: unknown) => {
		if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') return null;
		throw error;
	});
	if (previous)
		throw new RepoLibError(
			'A workspace is already configured. Use "repo-lib workspace add <name>" to set up another worktree and library.',
		);
	const mode = await setupMode(ui, false);
	if (mode === 'create' || mode === 'link' || mode === 'recover') return setupVault(ui, {action: mode}, options, null);
	return initializeLibrary(ui, options, mode);
}

interface SetupOptions extends WorkflowOptions {
	/** Confirm the expanded paths together before desktop setup creates either folder. */
	reviewFolders?: boolean;
}
interface WorkspaceAddition {
	name: string;
	previous: ConfigFile;
}

function setupMode(ui: WorkflowUi, adding: boolean) {
	ui.warn('Keep the library private and outside Git. Plaintext libraries store files without encryption.');
	return ui.select('How should the library be created?', [
		{
			label: 'Create an encrypted library',
			value: 'create',
			detail: 'Protect saved files with a passphrase or protected key file. Add projects individually.',
		},
		{
			label: 'Link to an encrypted library',
			value: 'link',
			detail: 'Use an existing library from a different worktree. Files stay private until shared.',
		},
		{
			label: 'Recover an encrypted backup',
			value: 'recover',
			detail: 'Verify an encrypted backup against existing checkouts and create a new library.',
		},
		{
			label: 'Create an empty plaintext library',
			value: 'empty',
			detail: 'Add one project at a time or clone a repository after setup. No folder scan.',
		},
		{
			label: 'Build a plaintext library from an existing worktree',
			value: 'existing',
			detail:
				'Scan your projects folder for Git repositories and choose their restore sources. Private files are added separately.',
		},
		...(adding
			? [
					{
						label: 'Import a plaintext workspace backup',
						value: 'backup',
						detail:
							'Verify a backup against existing checkouts and open it as a new workspace. Current libraries stay in place.',
					},
				]
			: []),
	]);
}

async function initializeLibrary(
	ui: WorkflowUi,
	options: SetupOptions,
	mode: string,
	addition?: WorkspaceAddition,
): Promise<RepoLibConfig> {
	const cwd = await withCwd(options);
	// The terminal pre-fills defaults. A second pair needs two fresh paths.
	const libraryInput = await ui.text('Library directory', addition ? undefined : path.join(homedir(), 'repo-library'), {
		detail: 'Choose an empty or new private folder outside every Git checkout. Saved files are unencrypted.',
	});
	const worktreeInput = await ui.text('Worktree directory', addition ? undefined : cwd, {
		detail:
			'Choose the folder containing your Git projects. Keep it separate from the library and all other workspaces.',
	});
	const baseConfig = await createConfig({
		libraryRoot: expandHome(libraryInput),
		worktreeRoot: expandHome(worktreeInput),
		cwd,
	});
	const {libraryRoot, worktreeRoot} = baseConfig;
	if (addition) validateWorkspaceRegistry(withWorkspace(addition.previous, addition.name, baseConfig));
	const checkRoots = async () => {
		if (addition) await assertWorkspaceIsolation(withWorkspace(addition.previous, addition.name, baseConfig), options);
		await drainAll([
			assertConfigOutsideRoots(baseConfig, options),
			assertOutsideGitAdministration(libraryRoot, true),
			assertOutsideGitAdministration(worktreeRoot),
		]);
	};
	const recheckSetup = async () => {
		if (addition && !isDeepStrictEqual(await loadConfigFile(options), addition.previous))
			throw new RepoLibError('The configuration changed during setup. Reload the workspace list and try again.');
		await assertCanonicalConfig(baseConfig);
		await checkRoots();
	};
	await checkRoots();
	ui.signal?.throwIfAborted();
	const destinationExisted = await assertLibraryDestination(baseConfig.libraryRoot);
	const destinationIdentity = destinationExisted ? await lstat(baseConfig.libraryRoot, {bigint: true}) : undefined;
	if (addition || options.reviewFolders) {
		const before =
			(await getPathType(worktreeRoot)) === 'missing'
				? undefined
				: await readDirectoryIdentity(worktreeRoot, 'Worktree directory');
		const message = [
			addition
				? `Add “${addition.name}” and make it active for the desktop and CLI?`
				: 'Create your local library with these folders?',
			`Worktree: ${transferText(worktreeRoot)}`,
			`Library: ${transferText(libraryRoot)}`,
			addition
				? 'Your existing workspaces stay intact. Setup copies no project files.'
				: mode === 'existing'
					? 'Scan for Git projects and save their restore sources. No private files will be copied.'
					: 'Start with an empty library. No projects will be scanned or copied.',
			...(!addition || 'workspaces' in addition.previous ? [] : [multiWorkspaceNotice]),
		].join('\n');
		await confirmOrCancel(ui, message, addition ? 'Add workspace' : 'Create library');
		ui.signal?.throwIfAborted();
		await recheckSetup();
		if (before) await assertInitDirectoryIdentity(worktreeRoot, before, 'Worktree directory');
		else if ((await getPathType(worktreeRoot)) !== 'missing')
			throw new RepoLibError('The worktree appeared during setup. Review its contents before trying again.');
	}
	const worktreeIdentity = await ensureDirectory(baseConfig.worktreeRoot, 'Worktree directory');
	await mkdir(path.dirname(baseConfig.libraryRoot), {recursive: true});
	const stagingRoot = path.join(path.dirname(baseConfig.libraryRoot), `.repo-lib-init-${process.pid}-${randomUUID()}`);
	if (!destinationExisted) await mkdir(stagingRoot, {recursive: false, mode: 0o700});

	const projects: string[] = [];
	const remoteUrls = new Map<string, string>();
	const verifications: Array<() => Promise<void>> = [];
	let stagingIdentity: {readonly dev: bigint; readonly ino: bigint} | undefined;
	let published = false;
	const assertStagingIdentity = async (target = stagingRoot): Promise<void> => {
		await assertSafePath(stagingRoot, target, {allowRoot: true, allowMissing: target !== stagingRoot});
		const current = await lstat(stagingRoot, {bigint: true});
		if (stagingIdentity === undefined || current.dev !== stagingIdentity.dev || current.ino !== stagingIdentity.ino) {
			throw new RepoLibError('Initialization staging directory changed; its current contents were preserved.');
		}
	};
	try {
		if (!destinationExisted) stagingIdentity = await lstat(stagingRoot, {bigint: true});
		ui.signal?.throwIfAborted();
		if (mode === 'existing') {
			const repositories = await ui.busy('Discovering Git projects', () =>
				discoverGitRepositories(baseConfig.worktreeRoot, ui.signal),
			);
			const repositoriesWithRemotes = await ui.busy('Reading Git remotes', () =>
				mapConcurrent(
					repositories,
					4,
					async repository => ({
						repository,
						checkOwner: await checkoutGuard(repository),
						remotes: await getRemotes({gitRoot: repository}, ui.signal),
					}),
					ui.signal,
				),
			);
			for (const {repository, remotes, checkOwner} of repositoriesWithRemotes) {
				ui.signal?.throwIfAborted();
				const relativePath = relativeProjectPath(baseConfig, repository);
				const projectStage = path.join(stagingRoot, fromPortablePath(relativePath));
				if (remotes.length === 0) {
					ui.warn(`${relativePath} has no remote. Its tracked source will not be stored by repo-lib.`);
					const register = await ui.confirm(
						`Register ${relativePath} as a local-only project? You can add a remote and run repo-lib push later.`,
					);
					if (!register) {
						continue;
					}
					ui.signal?.throwIfAborted();
					if (!destinationExisted) {
						await assertStagingIdentity(projectStage);
						await mkdir(projectStage, {recursive: true, mode: 0o700});
					}
				} else {
					const chosen = await selectRemote(ui, remotes);
					assertMarkerAddress(chosen.url);
					ui.signal?.throwIfAborted();
					remoteUrls.set(relativePath, chosen.url);
					if (!destinationExisted) {
						await assertStagingIdentity(projectStage);
						await writeRemoteMarker(projectStage, chosen.url);
					}
				}
				projects.push(relativePath);
				verifications.push(() => verifyRegistration(repository, remotes, checkOwner, ui.signal));
			}
		}

		ui.signal?.throwIfAborted();
		// Reject incompatible registrations while new entries are still private
		// staging, before publishing or populating an existing empty destination.
		validateConfig({...baseConfig, projects});
		// Setup and an initial import can both start without a configuration.
		if (!addition) {
			await assertInitDirectoryIdentity(baseConfig.worktreeRoot, worktreeIdentity, 'Worktree directory');
			await recheckSetup();
			await mkdir(path.dirname(getConfigPath(options)), {recursive: true, mode: 0o700});
		}
		await using _lock = await lockWorkspace(options);
		await assertInitDirectoryIdentity(baseConfig.worktreeRoot, worktreeIdentity, 'Worktree directory');
		await recheckSetup();
		if (verifications.length)
			await ui.busy('Rechecking project sources', () => mapConcurrent(verifications, 4, verify => verify(), ui.signal));
		if (destinationIdentity !== undefined) {
			// Keep the directory itself: replacing it loses Windows ACLs, ownership,
			// and POSIX permission bits. New children inherit its existing access policy.
			const assertDestinationIdentity = () =>
				assertInitDirectoryIdentity(baseConfig.libraryRoot, destinationIdentity, 'Library destination');
			await assertDestinationIdentity();
			await assertLibraryDestination(baseConfig.libraryRoot);
			const created = new Set([baseConfig.libraryRoot]);
			try {
				for (const project of projects) {
					ui.signal?.throwIfAborted();
					await assertDestinationIdentity();
					let directory = baseConfig.libraryRoot;
					for (const component of project === '.' ? [] : project.split('/')) {
						ui.signal?.throwIfAborted();
						directory = path.join(directory, component);
						await assertSafePath(baseConfig.libraryRoot, directory);
						if (!created.has(directory)) {
							await mkdir(directory, {recursive: false, mode: 0o700});
							created.add(directory);
						}
					}
					const remoteUrl = remoteUrls.get(project);
					if (remoteUrl !== undefined) {
						await assertSafePath(baseConfig.libraryRoot, directory, {allowRoot: true, allowMissing: false});
						await writeRemoteMarker(directory, remoteUrl, {exclusive: true});
					}
				}
				ui.signal?.throwIfAborted();
			} catch (error) {
				ui.warn(
					`Initialization could not finish. The library at "${baseConfig.libraryRoot}" and any completed entries were preserved. Inspect its contents before retrying initialization.`,
				);
				throw error;
			}
		} else {
			await assertStagingIdentity();
			// POSIX rename would replace a directory created while choices were
			// pending, discarding its identity and permissions even when empty.
			if ((await getPathType(baseConfig.libraryRoot)) !== 'missing') {
				throw new RepoLibError(
					'Library destination appeared during initialization; its current contents were preserved. Inspect it before retrying.',
				);
			}
			await rename(stagingRoot, baseConfig.libraryRoot);
			published = true;
		}
		let config: RepoLibConfig;
		try {
			await assertInitDirectoryIdentity(baseConfig.worktreeRoot, worktreeIdentity, 'Worktree directory');
			if (addition) {
				config = await createConfig({...baseConfig, projects});
				await saveWorkspaceRegistry(
					withWorkspace(addition.previous, addition.name, config),
					options,
					addition.previous,
				);
			} else config = await saveConfig({...baseConfig, projects}, options, null);
		} catch (error) {
			// The published path can already contain files from another writer.
			// A configuration failure must not recursively delete that directory.
			ui.warn(
				`Configuration could not be saved. The library at "${baseConfig.libraryRoot}" was preserved. Inspect its contents before retrying initialization.`,
			);
			throw error;
		}
		ui.success(
			mode === 'empty'
				? `Created an empty library at ${config.libraryRoot}.`
				: `Created ${projects.length} project ${projects.length === 1 ? 'entry' : 'entries'} at ${config.libraryRoot}.`,
		);
		if (addition) ui.success(`“${addition.name}” is now active.`);
		return config;
	} catch (error) {
		if (!destinationExisted && !published) {
			try {
				// Cleanup owns the original temporary directory, not a replacement
				// or an ancestor redirected while registration choices were pending.
				await assertStagingIdentity();
				await rm(stagingRoot, {force: true, recursive: true});
			} catch {
				ui.warn(
					`Initialization staging at "${stagingRoot}" could not be safely cleaned. Any remaining contents were preserved; inspect this path before retrying.`,
				);
			}
		}
		throw error;
	}
}

export async function addWorkflow(
	ui: WorkflowUi,
	pathsToAdd: readonly string[],
	options: WorkflowOptions = {},
): Promise<SyncSummary> {
	if (pathsToAdd.length === 0) {
		throw new RepoLibError('repo-lib add requires at least one file or directory.', 2);
	}
	return withVault(ui, options, async () => {
		const {active, tracked} = await withProjectBoundaries(await activeProject(ui, options), ui.signal);
		const cwd = await canonicalizePath(await withCwd(options));
		const selected = pathsToAdd.map(value => path.resolve(cwd, value));
		const collected = await collectSelectedFiles(
			active.context.worktreePath,
			selected,
			nestedRoots(active.context, 'worktree'),
			ui.signal,
			active.context.libraryPath,
		);
		const isTracked = await checkoutTrackedPathMatcher(active.context.worktreePath, tracked);
		const eligible = collected.files.filter(file => !isTracked(file));
		const skippedDestinations: string[] = [];
		const result = await syncCopies(ui, active, eligible, {
			direction: 'store',
			explicit: true,
			skipped: skippedDestinations,
		});
		const {copied} = result;

		const skipped = [
			...skippedDestinations,
			...collected.files.filter(isTracked).map(file => `${file} (tracked)`),
			...collected.skipped.map(item => `${item.relativePath} (${item.reason})`),
		];
		ui.signal?.throwIfAborted();
		reportSkipped(ui, skipped);
		if (copied.length === 0 && eligible.length > skippedDestinations.length) {
			ui.success('The selected library files are already up to date.');
		} else if (copied.length === 0) {
			ui.warn('No eligible untracked files were added.');
		} else {
			ui.success(`Added ${copied.length} ${copied.length === 1 ? 'file' : 'files'} to the library.`);
		}
		return {...result, removed: [], skipped};
	});
}

export async function pushWorkflow(
	ui: WorkflowUi,
	includeAll: boolean,
	options: WorkflowOptions = {},
): Promise<SyncSummary> {
	return withVault(ui, options, () => storeWorkflow(ui, options, includeAll ? 'all' : 'refresh'));
}

/** Discovery never refreshes known files or proposes a tracked-file cleanup. */
export async function discoverWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<SyncSummary> {
	return withVault(ui, options, () => storeWorkflow(ui, options, 'discover'));
}

async function storeWorkflow(ui: WorkflowUi, options: WorkflowOptions, mode: 'all' | 'refresh' | 'discover') {
	const registered = await activeProject(ui, options);
	if (registered.remoteUrl === undefined) {
		ui.warn('This project has no remote. Tracked source code is not backed up by repo-lib.');
		if (!ui.reviewSync) await confirmOrCancel(ui, 'Continue and sync untracked library payload only?');
	}
	// Human approval can outlive an index snapshot. Pruning must use membership
	// read after registration/confirmation, especially when a file was untracked.
	const {active, tracked} = await withProjectBoundaries(registered, ui.signal);
	const {isTracked, files, removed, skipped, pending} = await scanForSync(ui, active, tracked, mode === 'discover');
	const {worktreePath, libraryPath} = active.context;
	const candidates = new Map<string, string>();
	for (const file of files) {
		ui.signal?.throwIfAborted();
		await addPayloadPath(candidates, libraryPath, file);
	}
	const newlyDiscovered = new Map<string, FileState | null>();
	if (mode !== 'refresh') {
		const isChild = createNestedProjectMatcher(nestedRoots(active.context, 'worktree'));
		const discovered = await getUntrackedNonIgnoredFiles(active.context, ui.signal, {
			isTracked,
			libraryRoot: libraryPath,
			isChild,
			skipped,
			onLink(file, ignored) {
				// Ignore rules apply to additions. A known file still needs the bulk refresh guard.
				if (candidates.has(payloadPathIdentity(file))) {
					if (process.platform === 'win32')
						throw new RepoLibError(`Symbolic links and junctions are not followed: "${file}".`);
				} else if (!ignored) skipped.push(`${file} (link)`);
			},
		});
		const additions: string[] = [];
		for (const file of discovered) {
			ui.signal?.throwIfAborted();
			if (mode === 'discover' && active.inventory?.owners.has(payloadPathIdentity(file))) continue;
			if (await addPayloadPath(candidates, worktreePath, file)) additions.push(file);
		}
		const inspect = payloadInspector();
		const preview = await mapConcurrent(
			additions,
			METADATA_CONCURRENCY,
			async file => {
				const source = path.join(worktreePath, fromPortablePath(file));
				if (isChild(source) || isTracked(file)) return 'nested-project';
				const type = await inspect(worktreePath, file);
				if (typeof type === 'string') return type === 'link' || type === 'nested-project' ? type : 'special';
				const shared = await inspect(libraryPath, file);
				if (shared === 'nested-project') return shared;
				if (mode === 'discover') {
					const {root} = layerFor(active, file);
					if ((root === libraryPath ? shared : await inspect(root, file)) !== 'missing') return;
				}
				return ui.reviewSync ? null : type;
			},
			ui.signal,
		);
		let newlyDiscoveredBytes = 0;
		for (const [index, file] of additions.entries()) {
			const result = preview[index];
			if (typeof result === 'object') {
				newlyDiscovered.set(file, result);
				if (result) newlyDiscoveredBytes += Number(result.size);
			} else {
				candidates.delete(payloadPathIdentity(file));
				if (result) skipped.push(`${file} (${result})`);
			}
		}
		if (!ui.reviewSync && newlyDiscovered.size > 0) {
			ui.info(
				`New untracked files to add:\n${Array.from(newlyDiscovered.keys(), file => transferText(JSON.stringify(file).slice(1, -1))).join('\n')}`,
			);
			await confirmOrCancel(
				ui,
				`Add ${newlyDiscovered.size} new ${newlyDiscovered.size === 1 ? 'file' : 'files'} (${formatBytes(newlyDiscoveredBytes)}) to the library?`,
			);
		}
	}

	const toCopy = sortPayloadPaths([...candidates.values()]).filter(file => !isTracked(file));
	const result = await syncCopies(
		ui,
		active,
		toCopy,
		{direction: 'store', bulkAdditions: newlyDiscovered, discoveryOnly: mode === 'discover', skipped},
		pending,
	);

	ui.signal?.throwIfAborted();
	if (mode === 'discover') {
		ui.success(
			result.copied.length
				? `Added ${result.copied.length} new untracked ${result.copied.length === 1 ? 'file' : 'files'}.`
				: 'No new untracked, non-ignored files to add.',
		);
	} else
		ui.success(
			`Push complete: ${result.copied.length} copied, ${removed.length} tracked ${removed.length === 1 ? 'entry' : 'entries'} removed.`,
		);
	reportSkipped(ui, skipped);
	return {...result, removed, skipped};
}

/** Use the local, registered view. A files-only restore has no registration,
 * remote selection, tracked cleanup or Git update phase. */
export async function restoreWorkflow(
	ui: WorkflowUi,
	options: WorkflowOptions = {},
	paths?: readonly string[],
	expected?: {override: boolean; linked: boolean},
): Promise<SyncSummary> {
	return withVault(ui, options, async () => {
		const tracked = new Set<string>();
		const {active, state} = await profileProject(options, ui.signal, paths ? 'saved' : undefined, tracked);
		const files = selectSavedPaths(state.files, paths);
		if (paths && !files.length) throw new RepoLibError('No saved files match the selected paths. Check repo-lib list.');
		if (expected) {
			const file = files[0];
			if (
				!file ||
				file !== paths?.[0] ||
				files.length !== 1 ||
				!!fileLayer(state, file).profile !== expected.override ||
				!!activeVault()?.tree.linked(path.join(fileLayer(state, file).root, fromPortablePath(file))) !== expected.linked
			)
				throw new RepoLibError('The saved copy changed. Reload the project before restoring it.');
		}
		const skipped = state.skipped
			.filter(item => !paths && item.reason !== 'reserved')
			.map(item => item.relativePath + ' (' + item.reason + ')');
		const isTracked = await checkoutTrackedPathMatcher(active.context.worktreePath, tracked);
		const result = await syncCopies(ui, active, files, {direction: 'restore', filesOnly: true, isTracked, skipped});
		ui.signal?.throwIfAborted();
		ui.success(
			`Restored ${result.copied.length} private ${result.copied.length === 1 ? 'file' : 'files'}. Git stayed unchanged.`,
		);
		reportSkipped(ui, skipped);
		return {...result, removed: [], skipped};
	});
}

/** Only the effective saved slot may be removed. Never infer removal from
 * missing checkout bytes, or apply it to a shadowed version or another member. */
export async function removeWorkflow(
	ui: WorkflowUi,
	file: string,
	options: WorkflowOptions = {},
	expected?: {override: boolean; linked: boolean},
): Promise<SyncSummary> {
	return withVault(ui, options, async () => {
		const {active, state} = await profileProject(options, ui.signal, 'saved');
		if (!state.files.includes(file)) throw new RepoLibError('Choose one saved filename from the current project.');
		const {config, context} = active;
		const layer = fileLayer(state, file);
		const layers = state.primary.profile ? [state.primary] : [];
		const check = () => verifyProfileScope(active, [file], ui.signal, layers);
		await check();
		const saved = await inspectProfileFile(layer.root, file);
		const local = await inspectProfileFile(context.worktreePath, file);
		const other = layer.profile ? context.libraryPath : layers[0]?.root;
		const alternate = other ? await inspectProfileFile(other, file) : undefined;
		const linked = !!activeVault()?.tree.linked(saved.path);
		if (
			!saved.state ||
			(!layer.profile && alternate?.state) ||
			(expected && (expected.override !== !!layer.profile || expected.linked !== linked))
		)
			throw new RepoLibError('The saved copy changed. Reload the project before removing it.');
		const location = layer.profile ? 'profile ' + JSON.stringify(layer.profile.name) : 'Shared';
		const impact = layer.profile
			? alternate?.state
				? 'The shared version will become visible again.'
				: 'Other profiles keep their copies.'
			: 'This affects all profiles that use this shared copy. Overrides stay saved.';
		const localNotice = !local.state
			? 'There is no file in this checkout.'
			: (await matches(saved, local, ui.signal))
				? 'Your matching checkout file stays in place.'
				: 'Your checkout file is different and stays in place.';
		await activeVault()?.checkFresh();
		await confirmOrCancel(
			ui,
			[
				'Permanently remove ' +
					transferText(JSON.stringify(file)) +
					' from ' +
					transferText(location) +
					' in ' +
					transferText(JSON.stringify(context.relativePath)) +
					'?',
				localNotice + ' ' + impact,
				...(linked ? ['Only this worktree leaves the link. Other members keep their saved copies.'] : []),
				'Repo Lib cannot undo this removal.',
			].join('\n'),
			'Remove saved copy',
		);
		ui.signal?.throwIfAborted();
		await using lock = await lockWorkspace(options);
		await writeProfileFile(config.libraryRoot, saved, undefined, ui.signal, async () => {
			await drainAll([check(), verifyProfileFiles(alternate ? [local, alternate] : [local], ui.signal)]);
		});
		await lock.commit();
		ui.success('Removed the saved copy. The checkout is unchanged.');
		return {copied: [], removed: [file], skipped: []};
	});
}

export async function pullWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<SyncSummary> {
	return withVault(ui, options, async () => {
		const registered = await activeProject(ui, options);
		if (registered.remoteUrl === undefined) {
			ui.warn('This project has no remote. Git source will not be updated; only library payload can be restored.');
		} else {
			const source = registered.remoteUrl;
			const verifySource = async () => {
				const current = await currentProjectConfig(registered);
				await assertLibraryProjectPath(current, registered.context.libraryPath);
				if ((await readRemoteMarker(registered.context.libraryPath)) !== source) {
					throw new RepoLibError('The saved restore source changed. Review the Git update again.');
				}
				return current;
			};
			const result = await ui.busy('Checking the upstream branch', () =>
				pullFastForward(
					registered.context,
					source,
					ui.signal,
					async () =>
						getNestedProjects(await verifySource(), registered.context.relativePath).map(child => child.worktreePath),
					ui.reviewSync
						? async update => {
								const {branch, upstream, head, incoming, commits, changes} = update;
								const prompt = [
									`Fast-forward "${branch}" in "${update.root}" from "${upstream}" at "${displayRemoteAddress(source)}"?`,
									`${commits} incoming ${commits === 1 ? 'commit' : 'commits'} · ${head.slice(0, 10)} → ${incoming.slice(0, 10)}`,
									...changes,
									'A completed Git update stays in place if you cancel the private-file review.',
								].join('\n');
								if (!(await ui.confirm(prompt, 'Update tracked source')))
									throw new CancelledError('Cancelled before updating Git.');
							}
						: undefined,
					() => lockWorkspace(registered.options),
				),
			);
			registered.gitUpdated = result.status === 'updated';
			registered.verifyRestore = async () => {
				await verifySource();
				await assertPullSnapshot(result, result.head, ui.signal);
			};
			if (ui.reviewSync) {
				ui.info(
					result.status === 'updated'
						? `Updated ${result.branch} to ${result.head.slice(0, 10)}. This Git update stays in place.`
						: result.status === 'ahead'
							? `${result.branch} is ahead of ${result.upstream}. Your local commits are unchanged.`
							: `${result.branch} is already up to date with ${result.upstream}.`,
				);
			}
		}

		ui.signal?.throwIfAborted();
		const {active, tracked} = await withProjectBoundaries(registered, ui.signal);
		const {isTracked, files, removed, skipped, pending} = await scanForSync(ui, active, tracked);
		const result = await syncCopies(ui, active, files, {direction: 'restore', isTracked, skipped}, pending);

		ui.signal?.throwIfAborted();
		ui.success(
			`Pull complete: ${result.copied.length} restored, ${removed.length} tracked ${removed.length === 1 ? 'entry' : 'entries'} removed from the library.`,
		);
		reportSkipped(ui, skipped);
		return {...result, removed, skipped};
	});
}

// Filter the validated inventory, never walk a path supplied by a report filter.
// Checking ancestor names keeps order and avoids a scan per requested path.
function selectSavedPaths(files: string[], paths?: readonly string[]) {
	if (!paths || paths.includes('.')) return files;
	const selected = new Set(paths);
	return files.filter(file => {
		if (selected.has(file)) return true;
		for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) {
			if (selected.has(file.slice(0, i))) return true;
		}
		return false;
	});
}

export async function listWorkflow(
	ui: WorkflowUi,
	options: WorkflowOptions = {},
	paths?: readonly string[],
): Promise<string[]> {
	return (await projectFilesWorkflow(ui, options, paths)).files;
}

export async function projectFilesWorkflow(
	ui: WorkflowUi,
	options: WorkflowOptions = {},
	paths?: readonly string[],
): Promise<{files: string[]; profile: ProfileView}> {
	return withVault(ui, options, async () => {
		ui.signal?.throwIfAborted();
		const {active, state: payload} = await profileProject(options, ui.signal, paths ? 'saved' : undefined);
		const {context} = active;
		const inspect = payloadInspector();
		const files = selectSavedPaths(payload.files, paths);
		const types = await mapConcurrent(
			files,
			METADATA_CONCURRENCY,
			file => inspect(context.worktreePath, file),
			ui.signal,
		);
		await assertLibraryProjectPath(await currentProjectConfig(active), context.libraryPath);
		ui.signal?.throwIfAborted();
		const visible = files.filter((_, i) => types[i] !== 'nested-project');
		if (visible.length === 0) {
			ui.info(paths ? 'No saved files match the selected paths.' : 'No payload files are stored for this project.');
		} else {
			for (const file of visible) {
				ui.info(file);
			}
		}
		return {files: visible, profile: visibleProfile(payload, new Set(visible))};
	});
}

export type FileCondition = 'same' | 'different' | 'missing' | 'tracked' | 'blocked' | 'unchecked';
export interface StoredFile {
	linked?: boolean;
	linkChange?: LinkChange;
	file: string;
	condition: FileCondition;
	storedBytes?: number;
	localBytes?: number;
}

interface InspectionFilters {
	exactFile?: string;
	linked?: boolean;
	paths?: readonly string[];
	summary?: boolean;
}

export async function diffWorkflow(
	ui: WorkflowUi,
	file: string,
	options: WorkflowOptions = {},
): Promise<ReviewContents | undefined> {
	return withVault(ui, options, async () => {
		const {rows, active, changes} = await inspectSavedFiles(ui, options, false, undefined, undefined, {
			exactFile: file,
			summary: true,
		});
		const row = rows[0];
		if (!row) throw new RepoLibError('Choose one exact saved filename from "repo-lib list".');
		if (row.condition === 'same') return;
		if (row.condition === 'tracked' || row.condition === 'blocked')
			throw new RepoLibError('Cannot display a Git-tracked or unavailable file.');
		if ((row.storedBytes ?? 0) > maxReviewBytes || (row.localBytes ?? 0) > maxReviewBytes)
			return {kind: 'large', beforeBytes: row.localBytes ?? null, afterBytes: row.storedBytes ?? null};
		await confirmOrCancel(
			ui,
			`Show the private contents of ${transferText(JSON.stringify(file))} in this terminal? They may remain in scrollback. This comparison cannot change either copy.`,
			'Show private diff',
		);
		const signal = ui.signal ?? new AbortController().signal;
		return scopedReader(reviewFileReader(active, changes, {direction: 'restore'}))(file, signal);
	});
}

// Only compare the active view. Never register a checkout, discover additions,
// read Git-tracked contents, fetch a remote or propose a mutation while browsing.
export function inspectProjectWorkflow(
	ui: WorkflowUi,
	options: WorkflowOptions,
	full = false,
	filters: InspectionFilters = {},
) {
	return withVault(ui, options, () => inspectProject(ui, options, full, filters));
}

async function inspectProject(
	ui: WorkflowUi,
	options: WorkflowOptions,
	full: boolean,
	filters: InspectionFilters = {},
) {
	// Apply both filters before allocating the comparison budget or opening any checkout files.
	const {rows, active, changes, state} = await inspectSavedFiles(
		ui,
		options,
		full,
		undefined,
		filters.linked ? '' : undefined,
		filters,
	);
	const allowed = new Set(rows.map(row => row.file));
	return {
		rows,
		profile: visibleProfile(state, allowed),
		// Retain the captured states in the main process. Contents are available only on explicit request.
		read: scopedReader(reviewFileReader(active, changes, {direction: 'restore'}), {ui, options}),
	};
}

async function inspectSavedFiles(
	ui: WorkflowUi,
	options: WorkflowOptions,
	full: boolean,
	scan?: {config: RepoLibConfig; compare: ReturnType<typeof limitConcurrency>},
	linkedFile?: string,
	{paths, summary, exactFile}: InspectionFilters = {},
) {
	const tracked = new Set<string>();
	const report = linkedFile !== undefined ? 'linked' : paths || summary ? 'saved' : undefined;
	const {active, state} = await profileProject(options, ui.signal, report, tracked, scan?.config);
	const {context} = active;
	const isTracked = await checkoutTrackedPathMatcher(context.worktreePath, tracked);
	const checkLayer = sharePending<LibraryLayer, void>();
	const unavailable = (file: string, error: unknown): StoredFile => {
		ui.signal?.throwIfAborted();
		if (!(error instanceof RepoLibError) && !(error instanceof Error && 'code' in error)) throw error;
		// A link, type conflict or permission problem is not evidence of a missing file.
		return {file, condition: 'blocked'};
	};
	const inspect = payloadInspector();
	const session = activeVault();
	const linked = (file: string) =>
		session &&
		!fileLayer(state, file).profile &&
		session.tree.linked(path.join(context.libraryPath, fromPortablePath(file)));
	const files =
		exactFile === undefined ? selectSavedPaths(state.files, paths) : state.files.filter(file => file === exactFile);
	const candidates =
		linkedFile === undefined ? files : files.filter(file => (!linkedFile || file === linkedFile) && linked(file));
	if (linkedFile && !candidates.length)
		throw new RepoLibError(
			'Choose a linked base file in this project. Private files and profile overrides stay separate.',
		);
	const inspected = await mapConcurrent(
		candidates,
		scan ? METADATA_CONCURRENCY / COPY_PLAN_CONCURRENCY : METADATA_CONCURRENCY,
		async (file): Promise<PlannedCopy | StoredFile | undefined> => {
			try {
				const work = await inspect(context.worktreePath, file);
				if (work === 'nested-project') return;
				if (isTracked(file)) return {file, condition: 'tracked'};
				const layer = fileLayer(state, file);
				if (layer.profile) await checkLayer(layer, () => assertLayer(active.config, layer));
				const stored = await inspect(layer.root, file);
				if (typeof stored === 'string' || (typeof work === 'string' && work !== 'missing'))
					return {file, condition: 'blocked'};
				return {relativePath: file, layer, state: {source: stored, destination: work === 'missing' ? null : work}};
			} catch (error) {
				return unavailable(file, error);
			}
		},
		ui.signal,
	);

	// Allocate the automatic read budget in stable inventory order, before
	// awaiting I/O. For linked files, direction can require reading both
	// sides even at different sizes. Charge the larger size to the budget.
	// A terminal diff cannot display files over the preview limit. Skip their contents entirely.
	let remaining = exactFile === undefined ? 32n * 1024n * 1024n : BigInt(maxReviewBytes);
	const changes = new Map<string, PlannedCopy>();
	const compare = async (item: (typeof inspected)[number]): Promise<StoredFile | undefined> => {
		if (!item || 'condition' in item) return item;
		const {relativePath: file, state: snapshot} = item;
		const {source, destination} = copyLocations(active, item, true);
		const local = snapshot.destination;
		const size = snapshot.source.size;
		let condition: FileCondition = 'missing';
		try {
			const isLinked = linked(file);
			let linkChange: LinkChange | undefined;
			let verified = false;
			if (local) {
				const cost = local.size > size ? local.size : size;
				if (local.size !== size && !isLinked) condition = 'different';
				else if (!full && cost > remaining) condition = local.size === size ? 'unchecked' : 'different';
				else {
					remaining -= cost;
					if (isLinked && session) {
						item.comparison = await compareLinked(
							source,
							snapshot.source,
							destination,
							local,
							session.tree.lastMatch(source),
							ui.signal,
						);
						linkChange = item.comparison.change;
						condition = !linkChange || linkChange === 'match' ? 'same' : 'different';
					} else {
						condition = (await filesEqual(source, destination, ui.signal, snapshot)) ? 'same' : 'different';
						if (session) verified = true;
					}
				}
			} else if (isLinked) linkChange = 'incoming';
			if (!verified) await assertCopyState(source, destination, snapshot);
			if (
				!scan &&
				(condition === 'missing' || condition === 'different' || (linkedFile !== undefined && linkChange === 'match'))
			)
				changes.set(file, item);
			return {
				file,
				condition,
				...(linkChange && {linkChange}),
				storedBytes: Number(size),
				...(local && {localBytes: Number(local.size)}),
			};
		} catch (error) {
			return unavailable(file, error);
		}
	};
	const compared = await mapConcurrent(
		inspected,
		COPY_PLAN_CONCURRENCY,
		scan ? item => scan.compare(() => compare(item)) : compare,
		ui.signal,
	);
	if (scan) await active.checkOwner();
	else await assertLibraryProjectPath(await currentProjectConfig(active), context.libraryPath);
	ui.signal?.throwIfAborted();
	const rows = compared.filter((row): row is StoredFile => !!row);
	if (session)
		for (const row of rows) {
			if (!fileLayer(state, row.file).profile) row.linked = !!linked(row.file);
		}
	return {active, state, rows, changes};
}

function visibleProfile(state: Inventory, allowed: ReadonlySet<string>): ProfileView {
	return {
		...state.view,
		shared: state.view.shared.filter(file => allowed.has(file)),
		overrides: state.view.overrides.filter(file => allowed.has(file)),
	};
}

// Inventory validates every override before filtering. Its errors can name files outside the report.
async function reportInventory(
	config: RepoLibConfig,
	context: ProjectContext,
	signal: AbortSignal | undefined,
	kind: 'linked' | 'saved',
) {
	try {
		return await inventory(config, context, signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof CancelledError) throw error;
		throw new RepoLibError(
			`Cannot safely check ${kind} files. Check the active profile storage and project boundaries.`,
		);
	}
}

/** Profile management is local. It never registers a new checkout, contacts a remote or changes Git. */
async function localProject(
	options: WorkflowOptions,
	signal?: AbortSignal,
	scan?: RepoLibConfig,
): Promise<ActiveProject> {
	const config = scan ?? (await loadConfig(options));
	if (!scan) await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, signal);
	checkSelectedProject(options, config, context.gitRoot);
	checkProfileSelection(config, context.relativePath, options);
	const checkOwner = await checkoutGuard(context.gitRoot, config.libraryRoot);
	return {config, context, options, checkOwner};
}

async function includeGitlinks({config, context}: ActiveProject, signal?: AbortSignal, tracked?: Set<string>) {
	context.nestedProjects = await getProjectBoundaries(
		config,
		context.relativePath,
		signal,
		context.nestedProjects,
		tracked,
	);
}

async function profileProject(
	options: WorkflowOptions,
	signal?: AbortSignal,
	report?: 'linked' | 'saved',
	tracked?: Set<string>,
	scan?: RepoLibConfig,
) {
	const active = await localProject(options, signal, scan);
	await includeGitlinks(active, signal, tracked);
	const {config, context} = active;
	const state = report
		? await reportInventory(config, context, signal, report)
		: await inventory(config, context, signal);
	return {active: {...active, inventory: state}, state};
}

interface CheckedProject {
	rows: StoredFile[];
	profile: string;
	profileId: string;
	overrides: string[];
}

export async function inspectProjectsWorkflow(
	ui: WorkflowUi,
	options: ConfigPathOptions,
	full = false,
	filters: InspectionFilters = {},
) {
	const results: {project: string; result: CheckedProject | undefined}[] = [];
	await checkProjectsWorkflow(ui, undefined, (project, result) => results.push({project, result}), {
		...options,
		full,
		filters,
		deferResults: true,
	});
	return results;
}

// One cancellable scan. A failed checkout is isolated, but a changed registry
// invalidates the batch before any of its filenames reach the window.
export async function checkProjectsWorkflow(
	ui: WorkflowUi,
	expected: Pick<RepoLibConfig, 'libraryRoot' | 'worktreeRoot' | 'projects' | 'vault'> | undefined,
	checked: (project: string, result?: CheckedProject) => void,
	options: ConfigPathOptions & {
		selection?: readonly string[];
		full?: boolean;
		filters?: InspectionFilters;
		deferResults?: boolean;
	} = {},
) {
	return withVault(ui, options, async () => {
		const config = await loadConfig(options);
		const {projects, worktreeRoot, libraryRoot} = config;
		const changed = () => new RepoLibError('The workspace changed. Reload the library before checking again.');
		if (
			expected &&
			(worktreeRoot !== expected.worktreeRoot ||
				libraryRoot !== expected.libraryRoot ||
				!isDeepStrictEqual(config.vault, expected.vault) ||
				!isDeepStrictEqual(projects, expected.projects))
		)
			throw changed();
		await assertConfiguredRootsExist(config);
		const rootChecks = concurrentChecks();
		const scan = {config, compare: limitConcurrency(COPY_PLAN_CONCURRENCY, ui.signal)};
		const inspect = async (id: string) => {
			try {
				const cwd = projectPaths(config, id).worktreePath;
				await assertSafePath(worktreeRoot, cwd, {allowRoot: true, allowMissing: false, checks: rootChecks});
				const selectedProject = {
					root: await canonicalizePath(cwd),
					worktreeRoot,
					libraryRoot,
					...(config.vault && {vault: config.vault}),
				};
				const {rows, state} = await inspectSavedFiles(
					ui,
					{...options, cwd, selectedProject},
					options.full ?? false,
					scan,
					options.filters?.linked ? '' : undefined,
					options.filters,
				);
				const profile = state.view;
				const allowed = profile.overrides.length ? new Set(rows.map(row => row.file)) : undefined;
				return {
					rows,
					profile: profile.current,
					overrides: allowed ? profile.overrides.filter(file => allowed.has(file)) : [],
					profileId: profile.profiles.find(item => item.active)?.id ?? '',
				};
			} catch (error) {
				if (error instanceof CancelledError) throw error;
				ui.signal?.throwIfAborted();
				return undefined;
			}
		};
		const selected = options.selection ?? projects;
		if (options.selection) {
			const available = new Set(projects);
			for (const id of selected) if (!available.delete(id)) throw changed();
		}
		// A slow checkout must not idle the other slots. Report each finished
		// prefix in request order, after checking the registry that covers it.
		const finished = new Map<number, Awaited<ReturnType<typeof inspect>>>();
		let reported = 0;
		const report = async () => {
			let end = reported;
			while (finished.has(end)) end++;
			if (!isDeepStrictEqual(config, await loadConfig(options))) throw changed();
			await activeVault()?.checkFresh();
			while (reported < end) {
				ui.signal?.throwIfAborted();
				const result = finished.get(reported);
				finished.delete(reported);
				checked(selected[reported++]!, result);
			}
		};
		let reporting: Promise<void> | undefined;
		await mapConcurrent(
			selected,
			COPY_PLAN_CONCURRENCY,
			async (id, index) => {
				finished.set(index, await inspect(id));
				// CLI output is buffered. Check freshness once, immediately before releasing the entire report.
				if (options.deferResults) return;
				while (finished.has(reported))
					await (reporting ??= report().finally(() => {
						reporting = undefined;
					}));
			},
			ui.signal,
		);
		if (options.deferResults) await report();
	});
}

interface ProfileScope {
	config: RepoLibConfig;
	isChild(target: string): boolean;
	tracked(file: string): boolean;
}

async function assertScopeStorage(
	config: RepoLibConfig,
	{context}: ActiveProject,
	layers: readonly LibraryLayer[],
	checks?: DirectoryChecks,
) {
	await drainAll([
		assertLibraryProjectPath(config, context.libraryPath, checks),
		...layers.filter(layer => layer.profile).map(layer => assertLayer(config, layer, checks)),
	]);
}

/** Read the live configuration and Git index, then check storage and every file. */
async function verifyProfileScope(
	active: ActiveProject,
	files: readonly string[],
	signal?: AbortSignal,
	layers: readonly LibraryLayer[] = [],
): Promise<ProfileScope | undefined> {
	signal?.throwIfAborted();
	const config = await currentProjectConfig(active);
	const {context} = active;
	const index = new Set<string>();
	if (!files.length) {
		await assertScopeStorage(config, active, layers);
		return undefined;
	}
	const [nested] = await drainAll([
		getProjectBoundaries(config, context.relativePath, signal, undefined, index),
		assertScopeStorage(config, active, layers),
	]);
	const scope = {
		config,
		isChild: createNestedProjectMatcher(nested.map(child => child.worktreePath)),
		tracked: await checkoutTrackedPathMatcher(context.worktreePath, index),
	};
	await assertFilesInScope(active, scope, files, signal);
	return scope;
}

interface ScopeWitness {
	marker: FileState;
	indexPath: string;
	index: FileState;
	config: FileState;
}

/** Identify the files that determine Git ownership and project registration.
 * Return nothing when a cheap comparison could miss a change. */
async function scopeWitness(
	active: ActiveProject,
	signal?: AbortSignal,
	previous?: ScopeWitness,
): Promise<ScopeWitness | undefined> {
	const read = async (target: string) => {
		try {
			return await lstat(target, {bigint: true});
		} catch {
			// The complete check reports a missing or inaccessible file.
			return undefined;
		}
	};
	const marker = await read(path.join(active.context.worktreePath, '.git'));
	if (!marker || !(marker.isDirectory() || marker.isFile())) return undefined;
	let indexPath: string;
	if (marker.isDirectory()) indexPath = path.join(active.context.worktreePath, '.git', 'index');
	else if (previous && sameFileState(previous.marker, marker)) indexPath = previous.indexPath;
	else {
		const {stdout, exitCode} = await runGit(
			active.context,
			['rev-parse', '--path-format=absolute', '--git-path', 'index'],
			{allowExitCodes: [0, 128], localOnly: true, signal},
		);
		if (exitCode) return undefined;
		indexPath = decodePathBytes(stdout).replace(/\r?\n$/u, '');
	}
	const [index, config] = await drainAll([read(indexPath), read(getConfigPath(active.options))]);
	if (!index?.isFile() || !config?.isFile()) return undefined;
	return {marker, indexPath, index, config};
}

function sameScopeWitness(previous: ScopeWitness, current: ScopeWitness | undefined) {
	return (
		current !== undefined &&
		previous.indexPath === current.indexPath &&
		(['marker', 'index', 'config'] as const).every(key => sameFileState(previous[key], current[key]))
	);
}

/** Check each file of a change that holds the workspace lock. Storage, links,
 * nested projects and the checkout are always inspected live. Git and the
 * configuration are read again as soon as either file differs. Callers still
 * run the complete check before publishing. */
function lockedProfileScope(active: ActiveProject, layers: readonly LibraryLayer[] = []) {
	let known: {witness: ScopeWitness; scope: ProfileScope} | undefined;
	const verify = Object.assign(
		async (files: readonly string[], signal?: AbortSignal, checks?: DirectoryChecks) => {
			signal?.throwIfAborted();
			// Capture before reading, so a change during the read is seen next time.
			const witness = await scopeWitness(active, signal, known?.witness);
			if (!known || !sameScopeWitness(known.witness, witness)) {
				known = undefined;
				const scope = await verifyProfileScope(active, files, signal, layers);
				if (scope && witness) known = {witness, scope};
				return;
			}
			verify.reused = true;
			const {scope} = known;
			const shared = checks ?? traversalChecks();
			await active.checkOwner(shared);
			await assertScopeStorage(scope.config, active, layers, shared);
			await assertFilesInScope(active, scope, files, signal, shared);
		},
		{reused: false},
	);
	return verify;
}

async function assertFilesInScope(
	{context}: ActiveProject,
	{isChild, tracked}: ProfileScope,
	files: readonly string[],
	signal?: AbortSignal,
	checks?: DirectoryChecks,
) {
	const inspect = payloadInspector(checks);
	await mapConcurrent(
		files,
		METADATA_CONCURRENCY,
		async file => {
			if (isReservedPayloadPath(file) || tracked(file))
				throw new RepoLibError(
					`“${file}” is reserved or tracked by Git. Review tracked library copies with Refresh stored before managing profiles.`,
				);
			const nestedError = () =>
				new RepoLibError(`“${file}” belongs to a nested project. No profile changes can be applied here.`);
			if (isChild(path.join(context.worktreePath, fromPortablePath(file)))) throw nestedError();
			const entries = await drainAll([inspect(context.worktreePath, file), inspect(context.libraryPath, file)]);
			for (const entry of entries) {
				if (entry === 'nested-project') throw nestedError();
				if (entry === 'non-directory') throw new RepoLibError(`A non-directory blocks path "${file}".`);
				if (entry === 'link') throw new RepoLibError(`Symbolic links and junctions are not followed: "${file}".`);
			}
		},
		signal,
	);
}

async function approveProfileChanges(
	ui: WorkflowUi,
	active: ActiveProject,
	changes: readonly ProfileWrite[],
	operation: NonNullable<SyncReview['profileChange']>['operation'],
	label: string,
	explanation: string,
) {
	if (!changes.length) return;
	const {worktreePath} = active.context;
	const {libraryRoot: libraryPath} = active.config;
	const restoring = operation === 'switch';
	const direction = restoring ? 'restore' : 'store';
	const entries = new Map(changes.map(change => [change.before.file, change]));
	const plan: SyncReview = {
		direction,
		sourceRoot: restoring ? libraryPath : worktreePath,
		destinationRoot: restoring ? worktreePath : libraryPath,
		create: [],
		replace: [],
		removeFromLibrary: [],
		removeFromWorktree: [],
		profileChange: {label, explanation, operation},
	};
	for (const {before, after} of changes) {
		if (!after) (restoring ? plan.removeFromWorktree! : plan.removeFromLibrary).push(before.file);
		else (before.state ? plan.replace : plan.create).push(before.file);
	}
	const session = activeVault();
	if (session) {
		await session.checkFresh();
		const linked = changes.filter(({before, after}) =>
			[before, after].some(item => item && item.root === active.context.libraryPath && session.tree.linked(item.path)),
		);
		if (linked.length) {
			plan.linkedFiles = linked.map(({before}) => before.file);
			plan.notice =
				operation === 'share'
					? 'Replacing a linked base file changes the saved version for every worktree that joined it. Other checkouts stay unchanged.'
					: 'Linked base files stay linked. This change affects only the current workspace.';
			if (!ui.reviewSync) ui.warn(plan.notice);
		}
	}
	if (!ui.reviewSync) {
		ui.warn(explanation);
		for (const [action, paths] of [
			['Create', plan.create],
			['Replace', plan.replace],
			['Remove from worktree', plan.removeFromWorktree!],
			['Remove from library', plan.removeFromLibrary],
		] as const) {
			if (paths.length) ui.warn(`${action}\n${paths.map(file => JSON.stringify(file)).join('\n')}`);
		}
		await confirmOrCancel(ui, label + '?');
		return;
	}
	const approved = await ui.reviewSync(
		plan,
		scopedReader(async (file, signal) => {
			const change = entries.get(file);
			if (!change) throw new RepoLibError('File is outside the current review.');
			const {before, after} = change;
			const check = async () => {
				await verifyProfileScope(active, [file], signal);
				for (const item of [before, after]) {
					if (!item) continue;
					if (item.root !== worktreePath) await assertLibraryProjectPath(active.config, item.root);
					await verifyProfileFile(item);
				}
				signal.throwIfAborted();
			};
			await check();
			const result = await previewContents(before.path, before.state, after?.path, after?.state, signal);
			await check();
			return result;
		}),
	);
	if (approved === false) throw new CancelledError('Cancelled before changing the profile or private files.');
	if (approved !== true && !isReviewSelection(plan, approved))
		throw new RepoLibError('Review the entire profile change before applying it.');
}

function assertNoHiddenVersions(state: Inventory) {
	const unsafe = state.skipped.filter(item => item.reason === 'link' || item.reason === 'special');
	if (unsafe.length)
		throw new RepoLibError(
			`Cannot safely change profiles with links or special files in storage. Check “${unsafe[0]!.relativePath}”.`,
		);
}

async function switchProfile(ui: WorkflowUi, active: ActiveProject, target: ProjectProfile | undefined) {
	const name = target?.name ?? SHARED;
	const {config, context} = active;
	await includeGitlinks(active, ui.signal);
	const [state, next] = await switchInventories(config, context, target, ui.signal);
	active.inventory = state;
	assertNoHiddenVersions(state);
	assertNoHiddenVersions(next);
	const paths = sortPayloadPaths([...new Set([...state.view.overrides, ...next.view.overrides])]);
	if (new Set(paths.map(payloadPathIdentity)).size !== paths.length)
		throw new RepoLibError('Profile filenames differ only by spelling. Resolve ambiguous paths before switching.');
	await verifyProfileScope(active, paths, ui.signal);
	const inspect = payloadInspector();
	const lookup = async (view: Inventory, file: string) => {
		const layer = view.owners.get(payloadPathIdentity(file));
		if (!layer) return;
		const snapshot = await inspectProfileFile(layer.root, file, inspect);
		if (!snapshot.state) throw new RepoLibError(`The stored version of “${file}” disappeared. Reload the project.`);
		return snapshot;
	};
	const snapshots = await mapConcurrent(
		paths,
		METADATA_CONCURRENCY,
		async file => {
			const previous = await lookup(state, file);
			const after = await lookup(next, file);
			const before = await inspectProfileFile(context.worktreePath, file, inspect);
			return {before, ...(after && {after}), ...(previous && {previous})};
		},
		ui.signal,
	);
	const watched = snapshots.flatMap(({before, after, previous}) => [before, after, previous].filter(item => !!item));
	const decisions = await mapConcurrent(
		snapshots,
		COPY_PLAN_CONCURRENCY,
		async change => {
			const {before, after, previous} = change;
			// A user may have already prepared exactly the target environment.
			if (after ? await matches(before, after, ui.signal) : !before.state) return;
			if (before.state && (!previous || !(await matches(before, previous, ui.signal)))) return before.file;
			return change;
		},
		ui.signal,
	);
	const dirty = decisions.filter(item => typeof item === 'string');
	const changes = decisions.filter(item => typeof item === 'object');
	if (dirty.length)
		throw new RepoLibError(
			`Switch stopped to protect unsaved work. Refresh stored, move these files aside or restore the current profile first:\n${dirty.map(file => JSON.stringify(file)).join('\n')}`,
		);
	await approveProfileChanges(
		ui,
		active,
		changes,
		'switch',
		`Switch to ${name}`,
		`Switch from “${state.view.current}” to “${name}”. Apply all listed changes together. Files removed from the worktree stay saved in the outgoing profile. Other shared files and Git are unchanged.`,
	);
	const layers = [state.primary, next.primary];
	const verifyViews = async () => {
		const current = await currentProjectConfig(active);
		await assertLibraryProjectPath(current, context.libraryPath);
		const currentViews = await switchInventories(current, context, target, ui.signal);
		for (const [index, view] of ([state, next] as const).entries()) {
			const now = currentViews[index]!;
			if (!isDeepStrictEqual(view.view, now.view) || !isDeepStrictEqual(view.skipped, now.skipped))
				throw new RepoLibError('Profile files changed during review. Reload the project and try again.');
		}
	};
	await using _lock = await lockWorkspace(active.options);
	await verifyViews();
	const verifyScope = lockedProfileScope(active, layers);
	await verifyScope(paths, ui.signal);
	await verifyProfileFiles(watched, ui.signal);
	const profiles = config.profiles!.map(item =>
		payloadPathIdentity(item.project) === payloadPathIdentity(context.relativePath)
			? {...item, active: item.id === target?.id}
			: item,
	);
	const affected = new Set(changes.map(change => change.before.file));
	await applyProfileSwitch(
		config.libraryRoot,
		changes,
		(file, recovering, checks) => verifyScope([file], recovering ? undefined : ui.signal, checks),
		async () => {
			await verifyViews();
			await verifyProfileScope(active, paths, ui.signal);
			await verifyProfileFiles(
				watched.filter(file => file.root !== context.worktreePath || !affected.has(file.file)),
				ui.signal,
			);
			ui.signal?.throwIfAborted();
			await saveConfig({...config, profiles}, active.options, config);
		},
		ui.signal,
	);
	ui.success(
		`“${name}” is active. ${changes.length ? `Applied ${changes.length} worktree changes.` : 'No worktree files needed changes.'}`,
	);
}

async function createProfile(ui: WorkflowUi, active: ActiveProject, name: string, duplicate?: Inventory) {
	const {config, context, options} = active;
	const current = projectProfiles(config, context.relativePath).find(profile => profile.active);
	const entry: ProjectProfile = {
		id: randomUUID(),
		project: context.relativePath,
		name,
		active: !current,
		archived: false,
	};
	const store = path.join(config.libraryRoot, PROFILE_DIRECTORY);
	const root = profileRoot(config, entry);
	await assertLibraryProjectPath(config, root);
	const session = activeVault();
	if (!config.profiles && (await getPathType(store)) !== 'missing')
		throw new RepoLibError(
			'The reserved profile directory already exists. Preserve it and check the configuration before creating a profile.',
		);
	const files = duplicate?.view.overrides ?? [];
	let changes: ProfileWrite[] = [];
	if (duplicate) {
		if (!duplicate.primary.profile) throw new RepoLibError('Choose a named profile to duplicate.');
		assertNoHiddenVersions(duplicate);
		await verifyProfileScope(active, files, ui.signal);
		const inspect = payloadInspector();
		changes = await mapConcurrent(
			files,
			METADATA_CONCURRENCY,
			async file => {
				const before = await inspectProfileFile(root, file, inspect);
				const after = await inspectProfileFile(duplicate.primary.root, file, inspect);
				if (before.state || !after.state) throw new RepoLibError('Profile storage changed before duplication.');
				return {before, after};
			},
			ui.signal,
		);
	}
	const label = duplicate ? 'Duplicate profile' : 'Create profile';
	const message = [
		`Create “${name}” for this project. ${current ? `“${current.name}” stays active.` : 'It becomes active.'} No worktree files will change.`,
		duplicate
			? `Copy ${files.length} private versions from “${duplicate.view.current}”. Shared files stay shared.`
			: 'Existing shared files stay shared. New files added in this profile will be private to it.',
		...(config.schemaVersion === 1
			? [
					'This upgrades the workspace configuration to version 2. Older apps and CLIs cannot open it. Back up the configuration and library together.',
				]
			: []),
	].join('\n');
	if (changes.length) await approveProfileChanges(ui, active, changes, 'duplicate', label, message);
	else await confirmOrCancel(ui, message, label);
	await using _lock = await lockWorkspace(options);
	const verifyScope = lockedProfileScope(active);
	await verifyScope(files, ui.signal);
	await assertLibraryProjectPath(config, root);
	if (duplicate) {
		const fresh = await inventory(config, context, ui.signal);
		if (!isDeepStrictEqual(fresh.view.overrides, files))
			throw new RepoLibError('The source profile changed. Review the copy again.');
		await verifyProfileFiles(
			changes.map(change => change.after!),
			ui.signal,
		);
	}
	ui.signal?.throwIfAborted();
	if (!config.profiles) await libraryMkdir(store, {mode: 0o700});
	else if ((await getPathType(store)) !== 'directory')
		throw new RepoLibError('The profile directory is unavailable. Restore it before continuing.');
	const container = path.join(store, entry.id);
	await libraryMkdir(container, {mode: 0o700});
	try {
		await libraryMkdir(root, {recursive: true, mode: 0o700});
		if (session && changes.length) {
			// Duplicating into an encrypted vault only adds immutable blob references
			// inside this uncommitted transaction. Authenticate concurrently, then
			// attach references in review order before committing.
			const shared = concurrentChecks();
			await mapConcurrent(
				changes,
				24,
				async ({before, after}) => {
					if (!after) return;
					const checks = traversalChecks(shared);
					await drainAll([
						verifyScope([before.file], ui.signal, checks),
						assertLibraryProjectPath(config, root, checks),
						verifyProfileFile(after, payloadInspector(checks)),
					]);
					for await (const bytes of libraryRead(after.path, ui.signal, after.state ?? undefined)) bytes.fill(0);
				},
				ui.signal,
			);
			for (const {before, after} of changes) {
				ui.signal?.throwIfAborted();
				if (after) session.tree.duplicateOverride(after.path, before.path);
			}
		} else {
			for (const {before, after} of changes) {
				ui.signal?.throwIfAborted();
				const check = async (checks: DirectoryChecks) => {
					await verifyScope([before.file], ui.signal, checks);
					await assertLibraryProjectPath(config, root, checks);
				};
				await writeProfileFile(config.libraryRoot, before, after, ui.signal, check);
			}
		}
		await verifyProfileScope(active, files, ui.signal);
		ui.signal?.throwIfAborted();
		session?.tree.stageProfile(entry.id, profileRegistration(options, config));
		await _lock.commit();
		await saveConfig(
			{...config, schemaVersion: config.archivedProjects ? 3 : 2, profiles: [...(config.profiles ?? []), entry]},
			options,
			config,
		);
	} catch (error) {
		if (config.vault) throw error;
		// Never recursively remove a directory into which a different process may have written.
		try {
			await assertLibraryProjectPath(config, root);
			for (let directory = root; directory !== store; directory = path.dirname(directory)) await rmdir(directory);
			if (!config.profiles) await rmdir(store);
		} catch {
			ui.warn(`The new profile was not registered. Inspect preserved files in “${container}”.`);
		}
		throw error;
	}
	ui.success(`Created “${name}”. ${entry.active ? 'It is now active.' : 'Switch to it when ready.'}`);
}

async function changeFileScope(
	ui: WorkflowUi,
	active: ActiveProject,
	state: Inventory,
	action: 'customize' | 'share' | 'reset',
	file: string,
) {
	const profile = state.primary.profile;
	if (!profile || !state.files.includes(file))
		throw new RepoLibError('Choose a stored file in an active named profile.');
	const {context, config} = active;
	await verifyProfileScope(active, [file], ui.signal);
	const shared = await inspectProfileFile(context.libraryPath, file);
	const own = await inspectProfileFile(state.primary.root, file);
	const local = await inspectProfileFile(context.worktreePath, file);
	const verify = async () => {
		await verifyProfileScope(active, [file], ui.signal, [state.primary]);
		await verifyProfileFiles([shared, own, local], ui.signal);
	};
	if (action === 'customize') {
		if (own.state || !shared.state) throw new RepoLibError('Choose a shared file without an existing override.');
		const source = local.state ? local : shared;
		await approveProfileChanges(
			ui,
			active,
			[{before: own, after: source}],
			'customize',
			'Save profile copy',
			`Save the ${local.state ? 'worktree' : 'shared'} version for “${profile.name}” only. Future refreshes of this file update that profile. The shared file stays unchanged.`,
		);
		await using _lock = await lockWorkspace(active.options);
		await verify();
		await writeProfileFile(config.libraryRoot, own, source, ui.signal);
		// A private override takes ownership of this checkout. Do not treat a
		// future return to the base as a continuation of the previous edit.
		const tree = activeVault()?.tree;
		if (tree?.linked(shared.path)) tree.rememberMatch(shared.path, undefined);
		await _lock.commit();
		ui.success(`“${file}” now has its own version in “${profile.name}”.`);
		return;
	}
	if (!own.state) throw new RepoLibError('The selected file has no profile-specific version.');
	const same = await matches(shared, own, ui.signal);
	if (action === 'share') {
		if (!shared.state) await checkProfilePath(active, file, {root: context.libraryPath});
		if (local.state && !(await matches(local, own, ui.signal)))
			throw new RepoLibError(
				'The worktree has unsaved changes. Refresh stored or restore this profile before sharing.',
			);
		await approveProfileChanges(
			ui,
			active,
			[same ? {before: own} : {before: shared, after: own}],
			'share',
			'Share saved version',
			`Make “${profile.name}”’s saved version shared. ${same ? 'The shared bytes already match.' : 'This updates every profile without its own version.'} Remove only the redundant profile copy. The worktree stays unchanged.`,
		);
		await using _lock = await lockWorkspace(active.options);
		await verify();
		if (!shared.state) await checkProfilePath(active, file, {root: context.libraryPath});
		if (!same) await writeProfileFile(config.libraryRoot, shared, own, ui.signal);
		try {
			await verifyProfileScope(active, [file], ui.signal);
			const published = await inspectProfileFile(context.libraryPath, file);
			if (!(await matches(published, own, ui.signal)))
				throw new RepoLibError('The shared copy changed during publication.');
			await verifyProfileFile(published);
			const tree = activeVault()?.tree;
			if (tree?.linked(published.path)) {
				await verifyProfileFile(local);
				tree.rememberMatch(
					published.path,
					local.state ? await fileDigest(published.path, published.state!, ui.signal) : undefined,
				);
			}
			await assertLayer(config, state.primary);
			await writeProfileFile(config.libraryRoot, own, undefined, ui.signal);
			await _lock.commit();
		} catch (error) {
			if (!config.vault) ui.warn('The shared copy was saved. The profile copy may still exist. Inspect both versions.');
			throw error;
		}
		ui.success(`“${file}” is shared. Other profiles with overrides keep their own versions.`);
		return;
	}
	if (!shared.state) throw new RepoLibError('This file has no shared version. Share its saved version first.');
	if (local.state && !(await matches(local, own, ui.signal)) && !(await matches(local, shared, ui.signal)))
		throw new RepoLibError('Unsaved worktree changes would be lost. Refresh stored or move the file aside first.');
	const restore = !(await matches(local, shared, ui.signal));
	await approveProfileChanges(
		ui,
		active,
		[same ? {before: own} : {before: own, after: shared}],
		'reset',
		'Use shared version',
		`Permanently remove “${profile.name}”’s private version of “${file}” and use the shared file. ${restore ? 'The worktree will also receive the shared version.' : 'The worktree already matches.'} ${same ? 'The two saved copies are identical.' : 'The preview compares your saved version with its replacement.'}`,
	);
	await using _lock = await lockWorkspace(active.options);
	await verify();
	await applyProfileSwitch(
		config.libraryRoot,
		restore ? [{before: local, after: shared, previous: own}] : [],
		(_, recovering) => verifyProfileScope(active, [file], recovering ? undefined : ui.signal, [state.primary]),
		async () => {
			await verifyProfileScope(active, [file], ui.signal);
			await verifyProfileFile(shared);
			await assertLayer(config, state.primary);
			const session = activeVault();
			const remove = async () => {
				if (session?.tree.linked(shared.path)) {
					if (!restore) await verifyProfileFile(local);
					session.tree.rememberMatch(shared.path, await fileDigest(shared.path, shared.state!, ui.signal));
				}
				await writeProfileFile(config.libraryRoot, own, undefined, ui.signal);
			};
			if (session) await session.commitReset(config, active.options, remove);
			else await remove();
		},
		ui.signal,
	);
	ui.success(`“${file}” now follows the shared version.`);
}

export async function profileWorkflow(ui: WorkflowUi, request: ProfileRequest, options: WorkflowOptions = {}) {
	return withVault(ui, options, async () => {
		if (!isProfileRequest(request)) throw new RepoLibError('Invalid profile operation.');
		const active = await localProject(options, ui.signal);
		const {config, context} = active;
		const {action, target} = request;
		const all = projectProfiles(config, context.relativePath);
		const current = all.find(profile => profile.active);
		const selected = all.find(item => item.name === target);
		if (action === 'switch') {
			if (target !== SHARED && (!selected || selected.archived))
				throw new RepoLibError('Choose an available profile in this project.');
			if (current?.id !== selected?.id) return switchProfile(ui, active, selected);
		}
		if (action === 'duplicate' || action === 'customize' || action === 'share' || action === 'reset') {
			await includeGitlinks(active, ui.signal);
			const state = await inventory(config, context, ui.signal);
			active.inventory = state;
			if (action === 'duplicate') return createProfile(ui, active, await newName(), state);
			return changeFileScope(ui, active, state, action, target ?? '');
		}
		// Metadata commands need only a live checkout and safe storage roots.
		await assertScopeStorage(config, active, current ? [{profile: current, root: profileRoot(config, current)}] : []);
		if (action === 'list' || action === 'switch') {
			await currentProjectConfig(active);
			await activeVault()?.checkFresh();
			ui.signal?.throwIfAborted();
			if (action === 'switch') {
				ui.info(`“${current?.name ?? SHARED}” is already active. No files changed.`);
				return;
			}
			ui.info(`${current ? ' ' : '*'} Shared`);
			for (const profile of all)
				ui.info(`${profile.active ? '*' : ' '} ${profile.name}${profile.archived ? ' (archived)' : ''}`);
			return;
		}
		async function newName() {
			const name = normalizeProfileName(
				request.name ??
					(await ui.text('Profile name', 'e.g. Staging', {
						initial: action === 'rename' ? (target ?? '') : '',
						detail:
							'Choose a name of up to 48 characters. Shared and existing names, including archived profiles, are reserved.',
					})),
			);
			if (
				all.some(item => item.name.toLowerCase() === name.toLowerCase() && !(action === 'rename' && item === selected))
			)
				throw new RepoLibError('A profile with this name already exists here. Check archived profiles too.');
			return name;
		}
		if (action === 'create') return createProfile(ui, active, await newName());
		if (!selected) throw new RepoLibError('Choose a profile from this project.');
		if (action === 'rename') {
			const name = await newName();
			if (name === selected.name) {
				ui.info('The profile name is unchanged.');
				return;
			}
			await confirmOrCancel(
				ui,
				`Rename “${selected.name}” to “${name}”? No files will move or change.`,
				'Rename profile',
			);
			await saveProfile({...selected, name});
			ui.success(`Renamed the profile to “${name}”.`);
		} else {
			const archive = action === 'archive';
			if (selected.active) throw new RepoLibError('Switch to a different profile before archiving this one.');
			if (archive === selected.archived) throw new RepoLibError('This profile is already in that state.');
			const verb = archive ? 'Archive' : 'Unarchive';
			await confirmOrCancel(
				ui,
				`${verb} “${selected.name}”? All saved files stay in the library. You can reverse this later. Git tracking cleanup still applies.`,
				verb + ' profile',
			);
			await saveProfile({...selected, archived: archive});
			ui.success(`${verb}d “${selected.name}”. No files changed.`);
		}
		async function saveProfile(changed: ProjectProfile) {
			await using _lock = await lockWorkspace(active.options);
			await verifyProfileScope(active, [], ui.signal);
			ui.signal?.throwIfAborted();
			await saveConfig(
				{...config, profiles: config.profiles!.map(item => (item.id === changed.id ? changed : item))},
				options,
				config,
			);
		}
	});
}

const transferCount = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const transferSize = (bytes: bigint) => formatBytes(Number(bytes));

function confirmTransfer(ui: WorkflowUi, message: string, label: string, source: Transfer['source']) {
	if (!ui.reviewTransfer) return ui.confirm(message, label);
	return ui.reviewTransfer(message, label, {
		files: source.entries.map(({project, file, scope, state}) => ({
			project,
			file,
			scope,
			size: transferSize(state.size),
		})),
	});
}

function transferReview({bytes, config, entries, projects, scopes, sources}: Transfer['source']) {
	const totals = `${transferCount(projects.length, 'project')} · ${transferCount(entries.length, 'saved file')} · ${transferSize(bytes)}`;
	const exact = bytes >= 1024n ? ` (${bytes.toLocaleString('en-US')} bytes)` : '';
	const lines = [`${totals}${exact} of file data`];
	if (config.archivedProjects?.length)
		lines.push(
			`Excluded · ${transferCount(config.archivedProjects.length, 'archived project')} and their saved copies. Unarchive them to include them.`,
		);
	if (!projects.length) return [...lines, 'No projects are registered. The transferred library will be empty.'];
	const includedProfiles = scopes.active.profiles + scopes.inactive.profiles + scopes.archived.profiles;
	if (includedProfiles) {
		lines.push(
			transferCount(includedProfiles, 'profile') + (scopes.archived.profiles ? ' including archives' : ''),
			`  Shared · ${transferCount(scopes.shared.files, 'file')} · ${transferSize(scopes.shared.bytes)}`,
		);
		for (const status of ['active', 'inactive', 'archived'] as const) {
			const {profiles, files, bytes} = scopes[status];
			if (profiles)
				lines.push(
					`  ${transferCount(profiles, status + ' profile')} · ${transferCount(files, 'file')} · ${transferSize(bytes)}`,
				);
		}
	}
	// Pair each address with its owner and show every project, even one with no saved files.
	const addresses = new Map(sources);
	const group = 10;
	for (const [index, {name, files, bytes, selected}] of projects.entries()) {
		if (index % group === 0) {
			const end = Math.min(index + group, projects.length);
			const range = end === index + 1 ? String(end) : `${index + 1}–${end}`;
			lines.push(
				'',
				'Projects and restore addresses' + (projects.length > group ? ` · ${range} of ${projects.length}` : ''),
			);
		}
		const url = addresses.get(name);
		const selection = selected ? ` · active ${JSON.stringify(selected)}` : '';
		const address = url ? displayRemoteAddress(url) : 'local only';
		const project = name === '.' ? '"." (worktree root)' : transferText(JSON.stringify(name));
		lines.push(
			`• ${project} · ${transferCount(files, 'file')} · ${transferSize(bytes)}${selection} · ${transferText(address)}`,
		);
	}
	return lines;
}

function transferProgress(ui: WorkflowUi) {
	let stage = '';
	let next = 0;
	let previous = '';
	// Concurrent scans and small files can complete in bursts. Send every stage
	// change immediately and coalesce intermediate updates into the busy label.
	const report = (label: string, details: () => string, force = false) => {
		const now = performance.now();
		if (ui.signal?.aborted || (!force && stage === label && now < next)) return;
		stage = label;
		next = now + 250;
		const message = label + details();
		if (message !== previous) ui.progress?.(message);
		previous = message;
	};
	const scan = (label: string) => (project: number, projects: number, files: number, bytes: bigint) =>
		report(label, () =>
			projects
				? ` · project ${project} of ${projects} · ${transferCount(files, 'file')} · ${transferSize(bytes)} read`
				: ' workspace settings',
		);
	return {
		scan: scan('Scanning'),
		apply({source, importing}: Pick<Transfer, 'source' | 'importing'>, encrypted = false) {
			const count = source.entries.length;
			const size = transferSize(source.bytes);
			const fraction = (files: number, bytes: bigint) => {
				const progress = ` · ${files} of ${transferCount(count, 'file')}`;
				if (!source.bytes) return progress;
				const read = transferSize(bytes);
				// A large first file can round to the same size as the entire transfer.
				if (bytes < source.bytes && read === size) return progress + ` · ${transferSize(source.bytes - bytes)} left`;
				return progress + ` · ${read} of ${size}`;
			};
			let firstChunk = true;
			const staging = (files: number, bytes: bigint) => {
				report('Copying', () => fraction(files, bytes), firstChunk);
				firstChunk = false;
			};
			const copied = (files: number, bytes: bigint) =>
				report('Copying', () => (count ? fraction(files, bytes) : ' workspace settings'), files === count);
			const checked = {source: {files: 0, bytes: 0n}, copy: {files: 0, bytes: 0n}};
			const verify =
				(side: keyof typeof checked) => (_project: number, _total: number, files: number, bytes: bigint) => {
					// The encrypted copy is verified before we return to the source vault.
					if (encrypted) {
						report(
							side === 'copy' ? 'Verifying encrypted copy' : 'Rechecking source',
							() => (count ? fraction(files, bytes) : ' workspace settings'),
							files === count,
						);
						return;
					}
					checked[side].files = files;
					checked[side].bytes = bytes;
					// These scans run concurrently in checksum order. Count only work both have done.
					report('Verifying both copies and Git indexes', () => {
						if (!count) return '';
						const {source, copy} = checked;
						return fraction(Math.min(source.files, copy.files), source.bytes < copy.bytes ? source.bytes : copy.bytes);
					});
				};
			return {
				copied,
				staging,
				recheck: scan('Rechecking'),
				startCopy: () => copied(0, 0n),
				verifyCopy: verify('copy'),
				verifySource: verify('source'),
				finish: () => ui.progress?.(importing ? 'Activating the new library…' : 'Writing the backup manifest…'),
			};
		},
	};
}

/** Backups are always new, private directories. Import creates a separate
 * library and publishes its configuration only after explicit approval. */
export async function transferWorkflow(
	ui: WorkflowUi,
	mode: 'export' | 'import',
	options: WorkflowOptions = {},
	expected?: Pick<RepoLibConfig, 'libraryRoot' | 'worktreeRoot' | 'vault'> | null,
	addition?: WorkspaceAddition,
) {
	const importing = mode === 'import';
	let previous: ConfigFile | null;
	try {
		previous = await loadConfigFile(options);
		await assertCanonicalConfig(activeConfig(previous));
	} catch (error) {
		if (!(error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND' && importing)) throw error;
		previous = null;
	}
	const selected = previous && activeConfig(previous);
	if (selected?.vault && !addition)
		throw new RepoLibError(
			'Use "repo-lib vault backup" or "repo-lib vault recover" for encrypted libraries. Plaintext transfer is disabled.',
		);
	if (addition && (!importing || !isDeepStrictEqual(addition.previous, previous)))
		throw new RepoLibError('The workspace list changed. Reload before importing.');
	if (
		expected !== undefined &&
		(selected?.libraryRoot !== expected?.libraryRoot ||
			selected?.worktreeRoot !== expected?.worktreeRoot ||
			!isDeepStrictEqual(selected?.vault, expected?.vault))
	)
		throw new RepoLibError('The workspace changed. Reload before transferring data.');
	const cwd = await withCwd(options);
	const choose = async (label: string, detail: string) => {
		const input = await ui.text(label, undefined, {detail});
		if (!input.trim()) throw new RepoLibError('Choose an existing folder.');
		return path.resolve(cwd, expandHome(input));
	};
	const backup = importing
		? {
				root: await choose(
					'Repo Lib backup folder',
					'Choose the backup folder containing repo-lib-backup.json, one level above the library folder.',
				),
				worktree: await choose(
					'Existing worktree with matching Git checkouts',
					'Repo Lib checks each Git index here. Your checkout files stay unchanged.',
				),
			}
		: undefined;
	const parent = await choose(
		importing ? 'Parent folder for the new private library' : 'Private folder to receive the backup',
		'Choose a private location outside Git, your worktrees and libraries. Repo Lib creates a new unencrypted folder inside it.',
	);
	const destination = path.join(
		parent,
		`Repo Lib ${importing ? 'import' : 'backup'} ${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
	);
	const progress = ui.progress && transferProgress(ui);
	const plan = await ui.busy('Verifying registered projects, Git indexes and saved files', () =>
		prepareTransfer(previous, destination, backup, ui.signal, addition?.name, {paths: options, scan: progress?.scan}),
	);
	const {config, entries, bytes} = plan.source;
	const configPath = getConfigPath(options);
	await assertSafePath(path.dirname(configPath), configPath);
	if (isPathInside(destination, configPath) || (backup && isPathInside(backup.root, configPath)))
		throw new RepoLibError('Keep the configuration outside the transfer folders.');
	await assertConfigOutsideRoots(config, options);
	const label = importing ? 'Import workspace' : 'Export backup';
	const previousConfig = transferText(path.join(destination, 'previous-config.json'));
	const library = transferText(path.join(destination, 'library'));
	const message = [
		...(addition
			? [
					`Add “${addition.name}” as the active workspace for the desktop and CLI? Existing workspaces stay intact.`,
					...('workspaces' in addition.previous ? [] : [multiWorkspaceNotice]),
				]
			: previous && 'workspaces' in previous
				? [
						importing
							? `Replace the active workspace “${previous.active}” with this import? Other workspaces stay unchanged.`
							: `Back up only the active workspace “${previous.active}”?`,
					]
				: [importing ? 'Import this backup and activate a new library?' : 'Export a backup of this workspace?']),
		...(backup
			? [
					`Backup · ${transferText(backup.root)}`,
					`Worktree · ${transferText(config.worktreeRoot)}`,
					`New library · ${library}`,
					`Configuration · ${transferText(configPath)}`,
				]
			: [`Library · ${transferText(config.libraryRoot)}`, `New backup · ${transferText(destination)}`]),
		'',
		...transferReview(plan.source),
		'',
		'Keep plaintext files and restore addresses private.',
		'Excludes Git source, unsaved edits, unregistered files and desktop settings.',
		...(importing
			? [
					'Only import backups you trust. No checkout files or Git settings will change.',
					...(config.profiles ? ['Uses the saved profile selections. Review local edits before syncing.'] : []),
					...(previous
						? [
								'Your old library stays intact. Repo Lib saves the full previous configuration in previous-config.json beside the new library.',
							]
						: []),
					...(config.schemaVersion === 2
						? ['This workspace uses version 2. Repo Lib 0.2.0 and earlier cannot open it.']
						: []),
				]
			: []),
	].join('\n');
	ui.signal?.throwIfAborted();
	if (!(await confirmTransfer(ui, message, label, plan.source)))
		throw new CancelledError('Transfer cancelled before creating any files.');
	ui.signal?.throwIfAborted();
	await ui.busy(ui.progress ? 'Rechecking your choices' : 'Copying and verifying private files', async () => {
		// Recheck redirects before even creating the configuration directory or its writer lock.
		if (previous)
			await drainAll([assertCanonicalConfig(activeConfig(previous)), assertWorkspaceIsolation(previous, options)]);
		ui.signal?.throwIfAborted();
		await mkdir(path.dirname(configPath), {recursive: true, mode: 0o700});
		await using _lock = await lockWorkspace(options);
		const updates = progress?.apply(plan);
		await applyTransfer(plan, options, ui.signal, updates?.copied, updates);
	});
	const summary = `${transferCount(entries.length, 'saved file')} · ${transferSize(bytes)}`;
	ui.success(
		importing
			? [
					`Imported ${summary}`,
					`Active library · ${library}`,
					'No checkout files changed. Use Restore to review worktree changes.',
					...(previous
						? [`To reopen the previous configuration, close Repo Lib and point REPO_LIB_CONFIG to “${previousConfig}”.`]
						: []),
				].join('\n')
			: `Backup verified · ${summary}\n${transferText(destination)}\nStore this plaintext backup privately. Keep repo-lib-backup.json and the library folder together, including hidden files.`,
	);
	return destination;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
	}
	return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}
