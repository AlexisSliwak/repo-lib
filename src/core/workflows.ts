import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {prepareTransfer, applyTransfer} from './backups.js';
import {
	applyProfileSwitch,
	inspectProfileFile,
	matches,
	verifyProfileFile,
	writeProfileFile,
	type ProfileFile,
	type ProfileWrite,
} from './profile-files.js';
import {
	isProfileRequest,
	type ProfileRequest,
	SHARED,
	assertLayer,
	fileLayer,
	inventory,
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
	getConfigPath,
	ConfigError,
	type RepoLibConfig,
	type ProjectProfile,
	normalizeProfileName,
	assertConfiguredRootsExist,
	assertConfigOutsideRoots,
	canonicalizePath,
	createConfig,
	loadConfig,
	lockWorkspace,
	saveConfig,
	validateConfig,
} from './config.js';
import {CancelledError, RepoLibError} from './errors.js';
import {connectionAddress, displayRemoteAddress} from './remote-url.js';
import {drainAll, mapConcurrent} from './concurrency.js';
import {
	assertSafePath,
	assertOutsideGitAdministration,
	assertSameNativePathIdentity,
	getPathType,
	collectSelectedFiles,
	copyFileAtomic,
	captureCopyState,
	assertCopyState,
	type CopyFileState,
	type FileState,
	maxReviewBytes,
	readReviewText,
	crossesNestedGitWorktree,
	hasGitProjectBoundary,
	fileSize,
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
	payloadPathIdentity,
	sortPayloadPaths,
} from './path-policy.js';
import {
	createTrackedPathMatcher,
	discoverGitRepositories,
	findGitRoot,
	getRemotes,
	effectiveAddress,
	fetchTrackingBranch,
	GitRepositoryNotFoundError,
	inspectPullPreflight,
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
	projectPaths,
	relativeProjectPath,
	resolveCurrentProject,
	type ProjectContext,
} from './projects.js';

export interface SelectOption {
	label: string;
	value: string;
}

export interface WorkflowUi {
	readonly signal?: AbortSignal;
	text(message: string, placeholder?: string, field?: {initial: string}): Promise<string>;
	select(message: string, options: readonly SelectOption[]): Promise<string>;
	confirm(message: string, acceptLabel?: string): Promise<boolean>;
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
	direction: 'store' | 'restore';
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
	const paths = [...plan.create, ...plan.replace, ...plan.removeFromLibrary, ...(plan.removeFromWorktree ?? [])];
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
	selectedProject?: {root: string; libraryRoot: string; worktreeRoot: string; activeProfile?: string};
}

function checkSelectedProject(options: WorkflowOptions, config: RepoLibConfig, gitRoot: string): void {
	const selected = options.selectedProject;
	if (
		selected &&
		(selected.root !== gitRoot ||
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
	checkOwner?: () => Promise<void>;
}

interface PlannedCopy {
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
	const expected = options.selectedProject?.activeProfile;
	if (expected !== undefined && (projectProfiles(config, project).find(entry => entry.active)?.id ?? '') !== expected)
		throw new RepoLibError('The active profile changed. Reload the project before continuing.');
}

async function checkoutGuard(root: string, libraryRoot: string) {
	const library = await readDirectoryIdentity(libraryRoot, 'Library');
	const checkout = await readDirectoryIdentity(root, 'Checkout');
	const marker = path.join(root, '.git');
	const git = await lstat(marker, {bigint: true});
	return async () => {
		await assertSafePath(root, root, {allowRoot: true, allowMissing: false});
		const now = await readDirectoryIdentity(root, 'Checkout');
		const metadata = await lstat(marker, {bigint: true});
		const storage = await readDirectoryIdentity(libraryRoot, 'Library');
		if (storage.dev !== library.dev || storage.ino !== library.ino)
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

function assertDesktopMarkerAddress(address: string) {
	if (displayRemoteAddress(address) !== address) {
		throw new RepoLibError(
			'Choose a fetch address without embedded credentials or hidden parameters before saving it to the library.',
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
): Promise<ActiveProject<Omit<ProjectContext, 'nestedProjects'>>> {
	ui.signal?.throwIfAborted();
	let config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const cwd = await withCwd(options);
	const gitRoot = await findGitRoot(cwd, ui.signal);
	checkSelectedProject(options, config, gitRoot);
	const relativePath = relativeProjectPath(config, gitRoot);
	checkProfileSelection(config, relativePath, options);
	// Validate native containment before a lexical mapping can pair one project's
	// payload paths with a distinct Unicode-folding sibling's Git index.
	await assertSafePath(config.worktreeRoot, gitRoot, {allowRoot: true, allowMissing: false});
	await assertRegisteredProjectIdentity(config, relativePath);
	const paths = projectPaths(config, relativePath);
	const checkOwner = await checkoutGuard(gitRoot, config.libraryRoot);

	await assertLibraryProjectPath(config, paths.libraryPath);
	ui.signal?.throwIfAborted();
	await mkdir(paths.libraryPath, {recursive: true, mode: 0o700});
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

	if (remoteUrl === undefined && remotes.length > 0) {
		const chosen = await selectRemote(ui, remotes);
		if (ui.reviewSync) assertDesktopMarkerAddress(chosen.url);
		remoteUrl = chosen.url;
		ui.signal?.throwIfAborted();
		await assertLibraryProjectPath(config, paths.libraryPath);
		try {
			await writeRemoteMarker(paths.libraryPath, remoteUrl, {exclusive: true});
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
		ui.info(`Associated ${relativePath} with ${chosen.name}.`);
	}

	ui.signal?.throwIfAborted();
	await assertLibraryProjectPath(config, paths.libraryPath);
	if (!isRegisteredProject(config, relativePath)) {
		await using _lock = await lockWorkspace(options);
		config = await saveConfig({...config, projects: [...config.projects, relativePath]}, options, config);
	}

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
	const project = await activeProject(ui, options);
	if (!project.remoteUrl) ui.warn('Local-only project. Its tracked source is not backed up by repo-lib.');
	ui.success(`Registered ${project.context.relativePath}.`);
	return project.context.relativePath;
}

/** Read configuration independently of sync registration so a stale association is repairable. */
async function repositorySettings(options: WorkflowOptions, signal?: AbortSignal) {
	const config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, signal);
	checkSelectedProject(options, config, context.gitRoot);
	await assertSafePath(config.worktreeRoot, context.gitRoot, {allowRoot: true, allowMissing: false});
	await assertLibraryProjectPath(config, context.libraryPath);
	const readGitDirectory = async () => {
		const {stdout} = await runGit(context, ['rev-parse', '--absolute-git-dir'], {signal});
		return readDirectoryIdentity(decodePathBytes(stdout).replace(/\r?\n$/u, ''), 'Git directory');
	};
	const [marker, remotes, tracking, directory, gitDirectory] = await drainAll([
		readRemoteMarker(context.libraryPath),
		getRemotes(context, signal),
		readBranchTracking(context, signal),
		readDirectoryIdentity(context.gitRoot, 'Checkout'),
		readGitDirectory(),
	] as const);
	return {config, context, marker, remotes: uniqueRemotes(remotes), tracking, directory, gitDirectory};
}

export interface RepositoryInfo {
	branch: string | null;
	upstream: string | null;
	source: string | null;
	remotes: {name: string; address: string; selected: boolean}[];
	status: string;
	ready: boolean;
}

export async function repositoryInfoWorkflow(options: WorkflowOptions, signal?: AbortSignal): Promise<RepositoryInfo> {
	const {context, marker, remotes, tracking} = await repositorySettings(options, signal);
	let status = remotes.length
		? 'Choose a restore source.'
		: 'Local only. Restore copies private files without updating tracked source.';
	let ready = false;
	if (marker && !remotes.some(remote => remote.url === marker))
		status = 'Saved source is missing from Git. Choose a configured restore source.';
	else if (marker) {
		try {
			await inspectPullPreflight(context, marker, signal);
			status = 'Local checks passed. Restore will check the remote for a fast-forward.';
			ready = true;
		} catch (error) {
			if (!(error instanceof PullPreflightError)) throw error;
			status = error.message;
		}
	}
	return {
		branch: tracking.branch ?? null,
		upstream: tracking.upstream ?? null,
		source: marker ? displayRemoteAddress(marker) : null,
		remotes: remotes.map(remote => ({
			name: remote.name,
			address: displayRemoteAddress(remote.url),
			selected: remote.url === marker,
		})),
		status,
		ready,
	};
}

async function checkedAddress(
	cwd: string | {gitRoot: string},
	input: string,
	config: RepoLibConfig,
	signal?: AbortSignal,
) {
	const address = connectionAddress(input);
	const effective = connectionAddress(await effectiveAddress(cwd, address, signal));
	if (address !== effective && (await effectiveAddress(cwd, effective, signal)) !== effective) {
		throw new RepoLibError('Git would redirect this source again. Choose its final fetch URL.');
	}
	const local = /^file:\/\//iu.test(effective) ? fileURLToPath(effective) : effective;
	if (path.isAbsolute(local) && isPathInside(config.libraryRoot, await canonicalizePath(local))) {
		throw new RepoLibError('Choose a Git source outside the private library.');
	}
	return {address, effective};
}

export async function configureRemoteWorkflow(
	ui: WorkflowUi,
	action: 'addRemote' | 'chooseRemote' | 'setUpstream',
	options: WorkflowOptions,
) {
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
		const input = await ui.text('Repository URL or absolute local path', 'https://host/team/project.git', {
			initial: '',
		});
		const {address, effective} = await checkedAddress(context, input, config, ui.signal);
		if (
			!(await ui.confirm(
				`Add "${name}" pointing to "${displayRemoteAddress(effective)}" in "${context.worktreePath}"? This saves the remote in Git configuration shared by linked worktrees.`,
				'Add remote',
			))
		)
			throw new CancelledError();
		const fresh = await current();
		if (
			fresh.remotes.some(remote => remote.name === name) ||
			(await checkedAddress(context, address, config, ui.signal)).effective !== effective
		) {
			throw new RepoLibError('Remote settings changed. Review the address again.');
		}
		await runGit(context, ['remote', 'add', '--', name, address], {signal: ui.signal});
		ui.success(`Added Git remote "${name}".`);
		return;
	}
	const optionsForAction =
		action === 'chooseRemote' ? initial.remotes : initial.remotes.filter(remote => remote.url === marker);
	if (!optionsForAction.length) throw new RepoLibError('Add a Git remote and choose its restore source first.');
	const chosen = await selectRemote(ui, optionsForAction, 'Choose a Git remote and fetch URL');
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
		const approved = await checkedAddress(context, chosen.url, config, ui.signal);
		if (approved.effective !== chosen.url)
			throw new RepoLibError('Git would reinterpret this source. Use an unambiguous fetch URL.');
		if (
			!(await ui.confirm(
				`Use "${chosen.name}" (${displayRemoteAddress(chosen.url)}) as the restore source for "${context.relativePath}"? The Git branch and upstream stay as configured.`,
				'Use this source',
			))
		)
			throw new CancelledError();
		await checkRemote();
		if ((await checkedAddress(context, chosen.url, config, ui.signal)).effective !== chosen.url)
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
		ui.success(`Saved the restore source for "${context.relativePath}".`);
		return;
	}
	const branch = initial.tracking.branch;
	if (!branch) throw new RepoLibError('Check out a local branch before setting an upstream.');
	if (
		(
			await runGit(context, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
				allowExitCodes: [0, 1],
				signal: ui.signal,
			})
		).exitCode
	)
		throw new RepoLibError('The local branch needs a commit before it can track an upstream.');
	const target = await ui.text(`Remote branch on ${chosen.name}`, branch, {initial: branch});
	const verifyTracking = async () => {
		const fresh = await checkRemote();
		if (fresh.remotes.find(remote => remote.name === chosen.name)?.url !== chosen.url) {
			throw new RepoLibError(
				'Git tracks the first fetch URL of a named remote. Add a separate remote name for this URL to set its upstream.',
			);
		}
		if (
			fresh.tracking.branch !== branch ||
			fresh.tracking.remoteConfig !== initial.tracking.remoteConfig ||
			fresh.tracking.mergeConfig !== initial.tracking.mergeConfig
		)
			throw new RepoLibError('Branch or upstream changed. Review the settings again.');
		const checked = await checkedAddress(context, chosen.url, config, ui.signal);
		if (checked.effective !== checked.address)
			throw new RepoLibError('Git would reinterpret this source. Use an unambiguous fetch URL.');
	};
	if (
		!(await ui.confirm(
			`Fetch "${target}" from "${displayRemoteAddress(chosen.url)}" and set "${branch}" to track "${chosen.name}/${target}"? This also changes the default upstream used by Git outside Repo Lib.`,
			'Set upstream',
		))
	)
		throw new CancelledError();
	await verifyTracking();
	const ref = await ui.busy('Fetching the selected branch', () =>
		fetchTrackingBranch(context, chosen, target, ui.signal),
	);
	await verifyTracking();
	await runGit(context, ['branch', '--set-upstream-to=' + ref, '--', branch], {signal: ui.signal});
	ui.success(`"${branch}" now tracks "${chosen.name}/${target}".`);
}

/** Clone into a newly reserved directory. Registration never imports private payload. */
export async function cloneRepositoryWorkflow(
	ui: WorkflowUi,
	expected: Pick<RepoLibConfig, 'worktreeRoot' | 'libraryRoot'>,
	options: WorkflowOptions = {},
): Promise<string> {
	const workspace = async () => {
		const config = await loadConfig(options);
		if (config.worktreeRoot !== expected.worktreeRoot || config.libraryRoot !== expected.libraryRoot)
			throw new RepoLibError('The workspace changed. Reload before cloning.');
		await assertConfiguredRootsExist(config);
		await assertLibraryProjectPath(config, config.libraryRoot);
		return config;
	};
	const config = await workspace();
	const input = await ui.text('Repository URL or absolute local path', 'https://host/team/project.git', {initial: ''});
	const {address, effective} = await checkedAddress(config.worktreeRoot, input, config, ui.signal);
	const suggestion =
		address
			.replace(/[/\\]+$/u, '')
			.split(/[/\\:]/u)
			.at(-1)
			?.replace(/\.git$/iu, '') ?? '';
	const name = await ui.text('New folder in the worktree', 'Project folder', {initial: suggestion});
	if (
		!name ||
		name === '.' ||
		name === '..' ||
		name !== name.trim() ||
		/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) ||
		/[. ]$/u.test(name) ||
		/^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name) ||
		['.git', 'remote-repo.txt'].includes(name.toLowerCase())
	) {
		throw new RepoLibError('Choose a new, portable folder name directly inside the worktree.');
	}
	const paths = projectPaths(config, name);
	const checkDestination = async () => {
		const fresh = await workspace();
		if (isRegisteredProject(fresh, name) || getNestedProjects(fresh, name).length)
			throw new RepoLibError('That folder already belongs to a registered project.');
		await assertSafePath(config.worktreeRoot, paths.worktreePath);
		await assertLibraryProjectPath(config, paths.libraryPath);
		if ((await getPathType(paths.libraryPath)) !== 'missing')
			throw new RepoLibError('A library folder with this name already exists. Choose another folder.');
		return fresh;
	};
	await checkDestination();
	if ((await getPathType(paths.worktreePath)) !== 'missing')
		throw new RepoLibError('The checkout destination already exists. Use Add project for an existing checkout.');
	if (
		!(await ui.confirm(
			`Clone tracked source from "${displayRemoteAddress(effective)}" into "${paths.worktreePath}" and create its library entry at "${paths.libraryPath}"? Submodules stay uninitialized.`,
			'Clone repository',
		))
	)
		throw new CancelledError();
	await checkDestination();
	if ((await checkedAddress(config.worktreeRoot, address, config, ui.signal)).effective !== effective)
		throw new RepoLibError('The fetch address changed. Review the clone again.');
	let parentGit: string | undefined;
	try {
		parentGit = await findGitRoot(config.worktreeRoot, ui.signal);
	} catch (error) {
		if (!(error instanceof GitRepositoryNotFoundError)) throw error;
	}
	if (parentGit) {
		const relative = path.relative(parentGit, paths.worktreePath).split(path.sep).join('/');
		const indexed = await runGit(
			{gitRoot: parentGit},
			['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', relative],
			{signal: ui.signal},
		);
		if (indexed.stdout.length) throw new RepoLibError('The enclosing Git index already owns this destination.');
	}
	ui.signal?.throwIfAborted();
	await mkdir(paths.worktreePath, {mode: 0o700});
	const directory = await readDirectoryIdentity(paths.worktreePath, 'Clone destination');
	const verifyCheckout = async () => {
		await assertSafePath(config.worktreeRoot, paths.worktreePath, {allowMissing: false});
		await assertInitDirectoryIdentity(paths.worktreePath, directory, 'Clone destination');
	};
	try {
		await verifyCheckout();
		const transport = await checkedAddress(paths.worktreePath, effective, config, ui.signal);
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
		const fresh = await checkDestination();
		ui.signal?.throwIfAborted();
		await mkdir(paths.libraryPath, {mode: 0o700});
		await verifyCheckout();
		await assertLibraryProjectPath(fresh, paths.libraryPath);
		await writeRemoteMarker(paths.libraryPath, origin, {exclusive: true});
		await using _lock = await lockWorkspace(options);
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
	await active.checkOwner?.();
	const current = await loadConfig(active.options);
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
): Promise<ActiveProject> {
	const config = await currentProjectConfig(active);
	const context = {
		...active.context,
		nestedProjects: await getProjectBoundaries(config, active.context.relativePath, signal),
	};
	const state: ActiveProject = {...active, config, context};
	if (projectProfiles(config, context.relativePath).length) {
		await assertLibraryProjectPath(config, context.libraryPath);
		state.inventory = await inventory(config, context, signal);
	}
	return state;
}

function nestedRoots(context: ProjectContext, kind: 'worktree' | 'library'): string[] {
	return context.nestedProjects.map(project => (kind === 'worktree' ? project.worktreePath : project.libraryPath));
}

async function assertLibraryProjectPath(config: RepoLibConfig, libraryPath: string): Promise<void> {
	await assertSafePath(config.libraryRoot, config.libraryRoot, {allowRoot: true});
	await assertOutsideGitAdministration(config.libraryRoot, true);
	// Worktree traversal may start at a Git root. The library has no such exception.
	if (await hasGitProjectBoundary(config.libraryRoot)) {
		throw new RepoLibError(
			`The configured library root contains Git metadata: "${config.libraryRoot}". Choose a library outside this Git worktree.`,
		);
	}
	if (libraryPath === config.libraryRoot) return;
	if (await crossesNestedGitWorktree(config.libraryRoot, libraryPath)) {
		throw new RepoLibError(`Library project is inside a nested Git project: "${libraryPath}".`);
	}
	await assertSafePath(config.libraryRoot, libraryPath);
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
): Promise<void> {
	await assertLibraryProjectPath(config, context.libraryPath);
	if (copies.length === 0) return;
	const isTracked = createTrackedPathMatcher(await getTrackedFileSet(context, ui.signal));
	ui.signal?.throwIfAborted();
	for (const {relativePath, layer} of copies) {
		if (isTracked(relativePath)) {
			throw new RepoLibError(
				`Cannot copy "${relativePath}" because it or an ancestor became tracked while preparing synchronization. No payload files were copied; completed registration, Git updates and pruning remain. Retry after other Git operations have stopped.`,
			);
		}
		if (layer.profile) await assertLayer(config, layer);
		for (const root of new Set([context.worktreePath, context.libraryPath, layer.root])) {
			ui.signal?.throwIfAborted();
			const target = path.join(root, fromPortablePath(relativePath));
			await assertSafePath(root, target);
			if (await crossesNestedGitWorktree(root, target)) {
				throw new RepoLibError(
					`Cannot copy "${relativePath}" because a nested Git project appeared while preparing synchronization. No payload files were copied; completed registration, Git updates and pruning remain.`,
				);
			}
		}
	}
}

function copyLocations(active: ActiveProject, copy: PlannedCopy, restoring: boolean) {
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

async function applyCopyPlan(
	ui: WorkflowUi,
	active: ActiveProject,
	plan: readonly PlannedCopy[],
	restoring: boolean,
	cleanup?: () => Promise<void>,
): Promise<string[]> {
	ui.signal?.throwIfAborted();
	await active.checkOwner?.();
	await assertCopyPlanBoundaries(ui, active.config, active.context, plan);
	// Report a newly tracked payload by name before the broader clean-worktree check.
	await active.verifyRestore?.();
	for (const copy of plan) {
		ui.signal?.throwIfAborted();
		const {source, destination} = copyLocations(active, copy, restoring);
		await assertCopyState(source, destination, copy.state);
	}
	const copied: string[] = [];
	try {
		if (cleanup) {
			await cleanup();
			if (plan.length) await assertCopyPlanBoundaries(ui, active.config, active.context, plan);
		}
		for (const copy of plan) {
			ui.signal?.throwIfAborted();
			await active.checkOwner?.();
			await assertLibraryProjectPath(active.config, active.context.libraryPath);
			if (copy.layer.profile) await assertLayer(active.config, copy.layer);
			const {source, destination, sourceRoot, destinationRoot} = copyLocations(active, copy, restoring);
			await copyFileAtomic(source, destination, destinationRoot, copy.state, sourceRoot);
			copied.push(copy.relativePath);
		}
		return copied;
	} catch (error) {
		if (copied.length) ui.warn(`Already copied (${copied.length})\n${copied.join('\n')}`);
		throw error;
	}
}

type CopySelection =
	| {direction: 'store'; bulkAdditions?: ReadonlySet<string>; discoveryOnly?: boolean}
	| {direction: 'restore'; isTracked(path: string): boolean; skipped: string[]};

interface PendingCleanup {
	files: ReadonlyMap<string, {state: FileState; relative: string; layer: LibraryLayer}>;
	apply(selected?: ReadonlySet<string>): Promise<void>;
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

function reviewFileReader(
	active: ActiveProject,
	changes: readonly PlannedCopy[],
	plan: Pick<SyncReview, 'direction'>,
	cleanup?: PendingCleanup,
): ReadReviewFile {
	const copies = new Map(changes.map(copy => [copy.relativePath, copy]));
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
			? copyLocations(active, copy, plan.direction === 'restore')
			: {source: stored, destination: stored};
		const check = async () => {
			signal.throwIfAborted();
			const config = await currentProjectConfig(active);
			await assertOutsideGitAdministration(context.worktreePath);
			await assertLibraryProjectPath(config, context.libraryPath);
			const children = await getProjectBoundaries(config, context.relativePath, signal);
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
			const tracked = createTrackedPathMatcher(await getTrackedFileSet(context, signal));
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
async function checkProfilePath(active: ActiveProject, file: string, layer: LibraryLayer) {
	if (!active.inventory) return;
	for (const other of libraryLayers(active.config, active.context)) {
		if (layer.root === other.root) continue;
		await assertLayer(active.config, other);
		const existing = await inspectProfileFile(other.root, file);
		if (layer.profile && !other.profile && existing.state)
			throw new RepoLibError(
				`A shared version of “${file}” appeared. Review the sync again before adding a private copy.`,
			);
	}
}

/** Ask once about the complete set of destructive changes, after checking every destination. */
async function confirmCliSync(
	ui: WorkflowUi,
	active: ActiveProject,
	restoring: boolean,
	differing: readonly string[],
	removals?: PendingCleanup['files'],
) {
	if (!differing.length && !removals?.size) return;
	const label = (relative: string, {profile}: LibraryLayer) =>
		`${JSON.stringify(relative)} · ${profile?.name ?? SHARED}${profile?.archived ? ' (archived)' : ''}`;
	if (differing.length) {
		const paths = differing.map(file =>
			active.inventory ? label(file, layerFor(active, file)) : JSON.stringify(file).slice(1, -1),
		);
		const action = restoring ? 'Pull will overwrite' : 'Will overwrite';
		const kind = restoring ? 'untracked' : 'library';
		ui.warn(
			`${action} ${differing.length} differing ${kind} ${differing.length === 1 ? 'file' : 'files'}:\n${paths.join('\n')}`,
		);
	}

	let prompt = restoring
		? 'Overwrite these worktree files with the library copies?'
		: 'Overwrite these library files with the worktree copies?';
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
	const inspected = await mapConcurrent(
		files,
		COPY_PLAN_CONCURRENCY,
		async relativePath => {
			ui.signal?.throwIfAborted();
			const local = fromPortablePath(relativePath);
			const layer = layerFor(active, relativePath);
			const from = restoring ? layer.root : worktreePath;
			const to = restoring ? worktreePath : layer.root;
			const source = path.join(from, local);
			const destination = path.join(to, local);
			if (layer.profile) await assertLayer(active.config, layer);
			await assertSafePath(from, source, {allowMissing: false});
			await assertSafePath(to, destination);
			if (
				(layer.profile && (await crossesNestedGitWorktree(layer.root, path.join(layer.root, local)))) ||
				(restoring && selection.isTracked(relativePath)) ||
				(await crossesNestedGitWorktree(worktreePath, path.join(worktreePath, local))) ||
				(await crossesNestedGitWorktree(libraryPath, path.join(libraryPath, local)))
			) {
				if (restoring) return `${relativePath} (nested-project)`;
				throw new RepoLibError(
					`Cannot compare "${relativePath}" because a nested Git project appeared while preparing synchronization. No private files were copied or removed. Any completed registration stays in place.`,
				);
			}
			// Approval and publication must use the same destination snapshot.
			const state = await captureCopyState(source, destination);
			if (!restoring && !state.destination) await checkProfilePath(active, relativePath, layer);
			if (!restoring && selection.discoveryOnly && state.destination) {
				throw new RepoLibError('A discovered file is already in the library. Run discovery again.');
			}
			if (state.destination?.size === state.source.size && (await filesEqual(source, destination, ui.signal))) return;
			return {relativePath, state, layer};
		},
		ui.signal,
	);

	let changed: PlannedCopy[] = [];
	const differing: string[] = [];
	for (const item of inspected) {
		if (typeof item === 'string') {
			if (restoring) selection.skipped.push(item);
		} else if (item) {
			changed.push(item);
			if (item.state.destination) differing.push(item.relativePath);
		}
	}
	let removals = cleanup ? [...cleanup.files.keys()] : [];
	let selectedRemovals: Set<string> | undefined;
	let notSelected: string[] = [];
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
			review.notice = `Active profile · ${active.inventory.view.current}. Shared copies apply to every profile without its own version. Each removal affects only the named library copy.`;
		}
		const approved = await ui.reviewSync(review, reviewFileReader(active, changed, review, cleanup));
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
		await confirmCliSync(ui, active, restoring, differing, cleanup?.files);
	}
	if (!changed.length && !removals.length) return {copied: []};
	await using _lock = await lockWorkspace(active.options);
	const current = await currentProjectConfig(active);
	const bulk = selection.direction === 'store' && selection.bulkAdditions?.size;
	const reviewBoundaries = Boolean(ui.reviewSync || active.inventory || removals.length);
	if (reviewBoundaries || differing.length || bulk) {
		const children = reviewBoundaries
			? await getProjectBoundaries(current, active.context.relativePath, ui.signal)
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
	const checkCleanup = cleanup && selectedRemovals?.size !== 0 ? () => cleanup.apply(selectedRemovals) : undefined;
	if (active.inventory) {
		const fresh = await inventory(current, active.context, ui.signal);
		for (const {relativePath, layer, state} of changed) {
			if (!restoring && !state.destination) await checkProfilePath(active, relativePath, layer);
			if (fileLayer(fresh, relativePath).root !== layer.root)
				throw new RepoLibError('A file changed profile ownership during review. Review the sync again.');
		}
	}
	const copied = await applyCopyPlan(ui, active, changed, restoring, checkCleanup);
	return notSelected.length ? {copied, notSelected} : {copied};
}

/** A tracked path can have multiple independent copies, each with its own review key. */
async function scanForSync(ui: WorkflowUi, active: ActiveProject) {
	const {context, config} = active;
	const tracked = await getTrackedFileSet(context, ui.signal);
	ui.signal?.throwIfAborted();
	await assertLibraryProjectPath(config, context.libraryPath);
	const layers = libraryLayers(config, context);
	const removed: string[] = [];
	const skipped: string[] = [];
	const args = (layer: LibraryLayer) =>
		[layerExclusions(context, layer.root), context.worktreePath, ui.signal] as const;
	const filesForCleanup = new Map<string, {state: FileState; relative: string; layer: LibraryLayer}>();
	const describe = (layer: LibraryLayer, file: string) => (layer.profile ? `${file} · ${layer.profile.name}` : file);
	for (const layer of layers) {
		if (layer.profile) await assertLayer(config, layer);
		const preview = await planTrackedLibraryCleanup(layer.root, tracked, ...args(layer));
		for (const [relative, state] of preview.files)
			filesForCleanup.set(removalKey(layer, relative), {state, relative, layer});
		for (const entry of preview.skipped) skipped.push(`${describe(layer, entry.relativePath)} (${entry.reason})`);
	}
	const pending: PendingCleanup | undefined =
		ui.reviewSync || active.inventory || filesForCleanup.size
			? {
					files: filesForCleanup,
					async apply(selected) {
						const freshIndex = await getTrackedFileSet(context, ui.signal);
						await assertLibraryProjectPath(config, context.libraryPath);
						const approvedLayers = [];
						for (const layer of layers) {
							if (layer.profile) await assertLayer(config, layer);
							const approved = new Map<string, FileState>();
							for (const [key, file] of filesForCleanup)
								if (file.layer === layer && (!selected || selected.has(key))) approved.set(file.relative, file.state);
							const candidates = selected
								? new Set([...approved.keys()].filter(file => freshIndex.has(file)))
								: freshIndex;
							const fresh = await planTrackedLibraryCleanup(layer.root, candidates, ...args(layer));
							assertSameCleanupPlan(approved, fresh.files);
							if (approved.size) approvedLayers.push({layer, approved});
						}
						for (const {layer, approved} of approvedLayers) {
							await active.checkOwner?.();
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
	const isTracked = createTrackedPathMatcher(tracked);
	const files = payload.files.filter(file => !isTracked(file));
	return {isTracked, files, removed, skipped, pending};
}

export async function initWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<RepoLibConfig> {
	ui.signal?.throwIfAborted();
	// A configuration now owns the only mapping between profile names and saved versions.
	// Even if it cannot be loaded, saveConfig below refuses to replace an existing entry.
	if (await loadConfig(options).catch(() => undefined))
		throw new RepoLibError(
			'A workspace is already configured. To initialize a separate workspace, choose a new REPO_LIB_CONFIG path. Keep the current configuration and library together.',
		);
	ui.warn('The repo-lib library is plaintext storage. Keep it private and never commit or publish it.');
	const mode = await ui.select('How should the library be created?', [
		{label: 'Create an empty library', value: 'empty'},
		{label: 'Build from an existing worktree', value: 'existing'},
	]);
	const cwd = await withCwd(options);
	const libraryInput = await ui.text('Library directory', path.join(homedir(), 'repo-library'));
	const worktreeInput = await ui.text('Worktree directory', cwd);
	const libraryRoot = await canonicalizePath(expandHome(libraryInput), cwd);
	const worktreeRoot = await canonicalizePath(expandHome(worktreeInput), cwd);

	const baseConfig = await createConfig({libraryRoot, worktreeRoot, projects: []});
	await assertConfigOutsideRoots(baseConfig, options);
	await assertOutsideGitAdministration(baseConfig.libraryRoot, true);
	await assertOutsideGitAdministration(baseConfig.worktreeRoot);
	ui.signal?.throwIfAborted();
	const worktreeIdentity = await ensureDirectory(baseConfig.worktreeRoot, 'Worktree directory');
	const destinationExisted = await assertLibraryDestination(baseConfig.libraryRoot);
	const destinationIdentity = destinationExisted ? await lstat(baseConfig.libraryRoot, {bigint: true}) : undefined;
	await mkdir(path.dirname(baseConfig.libraryRoot), {recursive: true});
	const stagingRoot = path.join(path.dirname(baseConfig.libraryRoot), `.repo-lib-init-${process.pid}-${randomUUID()}`);
	if (!destinationExisted) await mkdir(stagingRoot, {recursive: false, mode: 0o700});

	const projects: string[] = [];
	const remoteUrls = new Map<string, string>();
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
						remotes: await getRemotes({gitRoot: repository}, ui.signal),
					}),
					ui.signal,
				),
			);
			for (const {repository, remotes} of repositoriesWithRemotes) {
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
					if (ui.reviewSync) assertDesktopMarkerAddress(chosen.url);
					ui.signal?.throwIfAborted();
					remoteUrls.set(relativePath, chosen.url);
					if (!destinationExisted) {
						await assertStagingIdentity(projectStage);
						await writeRemoteMarker(projectStage, chosen.url);
					}
				}
				projects.push(relativePath);
			}
		}

		ui.signal?.throwIfAborted();
		// Reject incompatible registrations while new entries are still private
		// staging, before publishing or populating an existing empty destination.
		validateConfig({...baseConfig, projects});
		await assertInitDirectoryIdentity(baseConfig.worktreeRoot, worktreeIdentity, 'Worktree directory');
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
			config = await saveConfig({...baseConfig, projects}, options, null);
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
	const active = await withProjectBoundaries(await activeProject(ui, options), ui.signal);
	const cwd = await canonicalizePath(await withCwd(options));
	const selected = pathsToAdd.map(value => path.resolve(cwd, value));
	const collected = await collectSelectedFiles(
		active.context.worktreePath,
		selected,
		nestedRoots(active.context, 'worktree'),
		ui.signal,
		active.context.libraryPath,
	);
	const tracked = await getTrackedFileSet(active.context, ui.signal);
	const isTracked = createTrackedPathMatcher(tracked);
	const eligible = collected.files.filter(file => !isTracked(file));
	const skippedTracked = collected.files.filter(file => isTracked(file));
	const skippedDestinations: string[] = [];
	const toCopy: string[] = [];

	for (const relativePath of eligible) {
		const destination = path.join(active.context.libraryPath, fromPortablePath(relativePath));
		await assertSafePath(active.context.libraryPath, destination);
		if (await crossesNestedGitWorktree(active.context.libraryPath, destination)) {
			skippedDestinations.push(`${relativePath} (nested-project)`);
			continue;
		}
		toCopy.push(relativePath);
	}
	const result = await syncCopies(ui, active, toCopy, {direction: 'store'});
	const {copied} = result;

	const skipped = [
		...skippedDestinations,
		...skippedTracked.map(file => `${file} (tracked)`),
		...collected.skipped.map(item => `${item.relativePath} (${item.reason})`),
	];
	ui.signal?.throwIfAborted();
	reportSkipped(ui, skipped);
	if (copied.length === 0 && toCopy.length > 0) {
		ui.success('The selected library files are already up to date.');
	} else if (copied.length === 0) {
		ui.warn('No eligible untracked files were added.');
	} else {
		ui.success(`Added ${copied.length} ${copied.length === 1 ? 'file' : 'files'} to the library.`);
	}
	return {...result, removed: [], skipped};
}

export async function pushWorkflow(
	ui: WorkflowUi,
	includeAll: boolean,
	options: WorkflowOptions = {},
): Promise<SyncSummary> {
	return storeWorkflow(ui, options, includeAll ? 'all' : 'refresh');
}

/** Discovery never refreshes known files or proposes a tracked-file cleanup. */
export async function discoverWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<SyncSummary> {
	return storeWorkflow(ui, options, 'discover');
}

async function storeWorkflow(ui: WorkflowUi, options: WorkflowOptions, mode: 'all' | 'refresh' | 'discover') {
	const registered = await activeProject(ui, options);
	if (registered.remoteUrl === undefined) {
		ui.warn('This project has no remote. Tracked source code is not backed up by repo-lib.');
		if (!ui.reviewSync && !(await ui.confirm('Continue and sync untracked library payload only?'))) {
			throw new CancelledError();
		}
	}
	const active = await withProjectBoundaries(registered, ui.signal);

	// Human approval can outlive an index snapshot. Pruning must use membership
	// read after registration/confirmation, especially when a file was untracked.
	const {isTracked, files, removed, skipped, pending} =
		mode === 'discover'
			? {
					isTracked: createTrackedPathMatcher(await getTrackedFileSet(active.context, ui.signal)),
					files: [],
					removed: [],
					skipped: [] as string[],
					pending: undefined,
				}
			: await scanForSync(ui, active);
	const candidates = new Map<string, string>();
	for (const file of files) {
		ui.signal?.throwIfAborted();
		const identity = payloadPathIdentity(file);
		const previous = candidates.get(identity);
		if (previous !== undefined && previous !== file) {
			await assertSameNativePathIdentity(
				path.join(active.context.libraryPath, fromPortablePath(previous)),
				path.join(active.context.libraryPath, fromPortablePath(file)),
			);
		}
		candidates.set(identity, file);
	}
	const newlyDiscovered: string[] = [];
	let newlyDiscoveredBytes = 0;

	if (mode !== 'refresh') {
		const {worktreePath, libraryPath} = active.context;
		const isWithinNestedProject = createNestedProjectMatcher(nestedRoots(active.context, 'worktree'));
		const discovered = await getUntrackedNonIgnoredFiles(active.context, ui.signal, {
			isTracked,
			libraryRoot: libraryPath,
			isChild: isWithinNestedProject,
			skipped,
		});
		for (const relativePath of discovered) {
			ui.signal?.throwIfAborted();
			if (isReservedPayloadPath(relativePath)) continue;
			if (mode === 'discover' && active.inventory?.owners.has(payloadPathIdentity(relativePath))) continue;
			const identity = payloadPathIdentity(relativePath);
			// Known payload receives the shared refresh checks below. Only new
			// candidates need this additional bulk-discovery preview validation.
			const previous = candidates.get(identity);
			if (previous !== undefined) {
				if (previous !== relativePath) {
					await assertSameNativePathIdentity(
						path.join(active.context.worktreePath, fromPortablePath(previous)),
						path.join(active.context.worktreePath, fromPortablePath(relativePath)),
					);
				}
				continue;
			}
			const local = fromPortablePath(relativePath);
			const source = path.join(worktreePath, local);
			if (
				isWithinNestedProject(source) ||
				(await crossesNestedGitWorktree(worktreePath, source)) ||
				(await crossesNestedGitWorktree(libraryPath, path.join(libraryPath, local))) ||
				isTracked(relativePath)
			) {
				skipped.push(`${relativePath} (nested-project)`);
				continue;
			}
			if (mode === 'discover') {
				const root = layerFor(active, relativePath).root;
				const destination = path.join(root, local);
				await assertSafePath(root, destination);
				if ((await getPathType(destination)) !== 'missing') continue;
			}
			const type = await getPathType(source);
			if (type !== 'file') {
				skipped.push(`${relativePath} (${type === 'link' ? 'link' : 'special'})`);
				continue;
			}
			await assertSafePath(active.context.worktreePath, source, {allowMissing: false});
			candidates.set(identity, relativePath);
			newlyDiscovered.push(relativePath);
			if (!ui.reviewSync) newlyDiscoveredBytes += await fileSize(source);
		}

		if (!ui.reviewSync && newlyDiscovered.length > 0) {
			ui.info(`New untracked files to add:\n${newlyDiscovered.join('\n')}`);
			if (
				!(await ui.confirm(
					`Add ${newlyDiscovered.length} new ${newlyDiscovered.length === 1 ? 'file' : 'files'} (${formatBytes(newlyDiscoveredBytes)}) to the library?`,
				))
			) {
				throw new CancelledError();
			}
		}
	}

	const toCopy: string[] = [];
	for (const relativePath of sortPayloadPaths([...candidates.values()])) {
		if (isTracked(relativePath)) {
			continue;
		}
		const source = path.join(active.context.worktreePath, fromPortablePath(relativePath));
		if (await crossesNestedGitWorktree(active.context.worktreePath, source)) {
			skipped.push(`${relativePath} (nested-project)`);
			continue;
		}
		const type = await getPathType(source);
		if (type !== 'file') {
			if (type !== 'missing') {
				skipped.push(`${relativePath} (${type})`);
			}
			continue;
		}
		toCopy.push(relativePath);
	}
	const result = await syncCopies(
		ui,
		active,
		toCopy,
		{direction: 'store', bulkAdditions: new Set(newlyDiscovered), discoveryOnly: mode === 'discover'},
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

export async function pullWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<SyncSummary> {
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
	const active = await withProjectBoundaries(registered, ui.signal);
	const {isTracked, files, removed, skipped, pending} = await scanForSync(ui, active);
	const result = await syncCopies(ui, active, files, {direction: 'restore', isTracked, skipped}, pending);

	ui.signal?.throwIfAborted();
	ui.success(
		`Pull complete: ${result.copied.length} restored, ${removed.length} tracked ${removed.length === 1 ? 'entry' : 'entries'} removed from the library.`,
	);
	reportSkipped(ui, skipped);
	return {...result, removed, skipped};
}

export async function listWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<string[]> {
	return (await projectFilesWorkflow(ui, options)).files;
}

export async function projectFilesWorkflow(
	ui: WorkflowUi,
	options: WorkflowOptions = {},
): Promise<{files: string[]; profile: ProfileView}> {
	ui.signal?.throwIfAborted();
	const config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, ui.signal);
	checkSelectedProject(options, config, context.gitRoot);
	context.nestedProjects = await getProjectBoundaries(config, context.relativePath, ui.signal, context.nestedProjects);
	await assertLibraryProjectPath(config, context.libraryPath);
	const payload = await inventory(config, context, ui.signal);
	const visible: string[] = [];
	for (const file of payload.files) {
		ui.signal?.throwIfAborted();
		if (
			!(await crossesNestedGitWorktree(context.worktreePath, path.join(context.worktreePath, fromPortablePath(file))))
		)
			visible.push(file);
	}
	ui.signal?.throwIfAborted();
	if (visible.length === 0) {
		ui.info('No payload files are stored for this project.');
	} else {
		for (const file of visible) {
			ui.info(file);
		}
	}
	return {files: visible, profile: visibleProfile(payload, new Set(visible))};
}

export type FileCondition = 'same' | 'different' | 'missing' | 'tracked' | 'blocked' | 'unchecked';
export interface StoredFile {
	file: string;
	condition: FileCondition;
	storedBytes?: number;
	localBytes?: number;
}

// Only compare the active view. Never register a checkout, discover additions,
// read Git-tracked contents, fetch a remote or propose a mutation while browsing.
export async function inspectProjectWorkflow(ui: WorkflowUi, options: WorkflowOptions, full = false) {
	const {active, state} = await profileProject(options, ui.signal);
	const {context} = active;
	const isTracked = createTrackedPathMatcher(await getTrackedFileSet(context, ui.signal));
	const unavailable = (file: string, error: unknown): StoredFile => {
		ui.signal?.throwIfAborted();
		if (!(error instanceof RepoLibError) && !(error instanceof Error && 'code' in error)) throw error;
		// A link, type conflict or permission problem is not evidence of a missing file.
		return {file, condition: 'blocked'};
	};
	const inspected = await mapConcurrent(
		state.files,
		COPY_PLAN_CONCURRENCY,
		async (file): Promise<PlannedCopy | StoredFile | undefined> => {
			const local = path.join(context.worktreePath, fromPortablePath(file));
			const layer = fileLayer(state, file);
			try {
				if (await crossesNestedGitWorktree(context.worktreePath, local)) return;
				if (isTracked(file)) return {file, condition: 'tracked'};
				if (layer.profile) await assertLayer(active.config, layer);
				const saved = await inspectProfileFile(layer.root, file);
				if (!saved.state) return {file, condition: 'blocked'};
				const work = await inspectProfileFile(context.worktreePath, file);
				return {relativePath: file, layer, state: {source: saved.state, destination: work.state}};
			} catch (error) {
				return unavailable(file, error);
			}
		},
		ui.signal,
	);

	// Allocate the automatic read budget in stable inventory order, before
	// awaiting I/O. Missing files and different sizes consume no byte budget.
	let remaining = 32n * 1024n * 1024n;
	const changes: PlannedCopy[] = [];
	const compared = await mapConcurrent(
		inspected,
		COPY_PLAN_CONCURRENCY,
		async (item): Promise<StoredFile | undefined> => {
			if (!item || 'condition' in item) return item;
			const {relativePath: file, state: snapshot} = item;
			const {source, destination} = copyLocations(active, item, true);
			const local = snapshot.destination;
			const size = snapshot.source.size;
			let condition: FileCondition = 'missing';
			try {
				if (local) {
					if (local.size !== size) condition = 'different';
					else if (!full && size > remaining) condition = 'unchecked';
					else {
						remaining -= size;
						condition = (await filesEqual(source, destination, ui.signal, snapshot)) ? 'same' : 'different';
					}
				}
				await assertCopyState(source, destination, snapshot);
				if (condition === 'missing' || condition === 'different') changes.push(item);
				return {file, condition, storedBytes: Number(size), ...(local && {localBytes: Number(local.size)})};
			} catch (error) {
				return unavailable(file, error);
			}
		},
		ui.signal,
	);
	const current = await currentProjectConfig(active);
	await assertLibraryProjectPath(current, context.libraryPath);
	ui.signal?.throwIfAborted();
	const rows = compared.filter((row): row is StoredFile => !!row);
	const allowed = new Set(rows.map(row => row.file));
	const profile = visibleProfile(state, allowed);
	return {
		rows,
		profile,
		// Retain the captured states in the main process. Contents are available only on explicit request.
		read: reviewFileReader(active, changes, {direction: 'restore'}),
	};
}

function visibleProfile(state: Inventory, allowed: ReadonlySet<string>): ProfileView {
	return {
		...state.view,
		shared: state.view.shared.filter(file => allowed.has(file)),
		overrides: state.view.overrides.filter(file => allowed.has(file)),
	};
}

/** Profile management is local. It never registers a new checkout, contacts a remote or changes Git. */
async function profileProject(options: WorkflowOptions, signal?: AbortSignal) {
	const config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, signal);
	checkSelectedProject(options, config, context.gitRoot);
	checkProfileSelection(config, context.relativePath, options);
	await assertLibraryProjectPath(config, context.libraryPath);
	const active = await withProjectBoundaries(
		{config, context, options, checkOwner: await checkoutGuard(context.gitRoot, config.libraryRoot)},
		signal,
	);
	const state = active.inventory ?? (await inventory(config, active.context, signal));
	return {active, state};
}

async function verifyProfileScope(active: ActiveProject, files: readonly string[], signal?: AbortSignal) {
	signal?.throwIfAborted();
	const config = await currentProjectConfig(active);
	const {context} = active;
	await assertLibraryProjectPath(config, context.libraryPath);
	if (!files.length) return;
	const nested = await getProjectBoundaries(config, context.relativePath, signal);
	const isChild = createNestedProjectMatcher(nested.map(child => child.worktreePath));
	const tracked = createTrackedPathMatcher(await getTrackedFileSet(context, signal));
	for (const file of files) {
		signal?.throwIfAborted();
		const local = fromPortablePath(file);
		if (isReservedPayloadPath(file) || tracked(file))
			throw new RepoLibError(
				`“${file}” is reserved or tracked by Git. Review tracked library copies with Refresh stored before managing profiles.`,
			);
		const worktree = path.join(context.worktreePath, local);
		if (
			isChild(worktree) ||
			(await crossesNestedGitWorktree(context.worktreePath, worktree)) ||
			(await crossesNestedGitWorktree(context.libraryPath, path.join(context.libraryPath, local)))
		) {
			throw new RepoLibError(`“${file}” belongs to a nested project. No profile changes can be applied here.`);
		}
		await assertSafePath(context.worktreePath, worktree);
		await assertSafePath(context.libraryPath, path.join(context.libraryPath, local));
	}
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
		if (!(await ui.confirm(label + '?'))) throw new CancelledError();
		return;
	}
	const approved = await ui.reviewSync(plan, async (file, signal) => {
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
	});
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

async function switchProfile(
	ui: WorkflowUi,
	active: ActiveProject,
	state: Inventory,
	target: ProjectProfile | undefined,
) {
	const name = target?.name ?? SHARED;
	if (state.primary.profile?.id === target?.id) {
		ui.info(`“${name}” is already active. No files changed.`);
		return;
	}
	const {config, context} = active;
	const next = await inventory(config, context, ui.signal, target?.id ?? '');
	assertNoHiddenVersions(state);
	assertNoHiddenVersions(next);
	const paths = sortPayloadPaths([...new Set([...state.view.overrides, ...next.view.overrides])]);
	if (new Set(paths.map(payloadPathIdentity)).size !== paths.length)
		throw new RepoLibError('Profile filenames differ only by spelling. Resolve ambiguous paths before switching.');
	await verifyProfileScope(active, paths, ui.signal);
	const changes: ProfileWrite[] = [];
	const watched: ProfileFile[] = [];
	const dirty: string[] = [];
	const lookup = async (view: Inventory, file: string) => {
		const layer = view.owners.get(payloadPathIdentity(file));
		if (!layer) return;
		const snapshot = await inspectProfileFile(layer.root, file);
		if (!snapshot.state) throw new RepoLibError(`The stored version of “${file}” disappeared. Reload the project.`);
		watched.push(snapshot);
		return snapshot;
	};
	for (const file of paths) {
		ui.signal?.throwIfAborted();
		const previous = await lookup(state, file);
		const after = await lookup(next, file);
		const before = await inspectProfileFile(context.worktreePath, file);
		watched.push(before);
		// A user may have already prepared exactly the target environment.
		if (after && (await matches(before, after, ui.signal))) continue;
		if (!after && !before.state) continue;
		if (before.state && (!previous || !(await matches(before, previous, ui.signal)))) {
			dirty.push(file);
			continue;
		}
		changes.push({before, ...(after && {after}), ...(previous && {previous})});
	}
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
	const verifyLayers = async (recovering = false) => {
		const current = await currentProjectConfig(active);
		for (const layer of [state.primary, next.primary]) await assertLayer(current, layer);
		if (!recovering) ui.signal?.throwIfAborted();
	};
	const verifyViews = async () => {
		await verifyLayers();
		for (const view of [state, next]) {
			const now = await inventory(config, context, ui.signal, view.primary.profile?.id ?? '');
			if (!isDeepStrictEqual(view.view, now.view) || !isDeepStrictEqual(view.skipped, now.skipped))
				throw new RepoLibError('Profile files changed during review. Reload the project and try again.');
		}
	};
	await using _lock = await lockWorkspace(active.options);
	await verifyViews();
	await verifyProfileScope(active, paths, ui.signal);
	for (const file of watched) await verifyProfileFile(file);
	const profiles = config.profiles!.map(item =>
		payloadPathIdentity(item.project) === payloadPathIdentity(context.relativePath)
			? {...item, active: item.id === target?.id}
			: item,
	);
	const affected = new Set(changes.map(change => change.before.file));
	await applyProfileSwitch(
		changes,
		async (file, recovering) => {
			await verifyLayers(recovering);
			await verifyProfileScope(active, [file], recovering ? undefined : ui.signal);
		},
		async () => {
			await verifyViews();
			await verifyProfileScope(active, paths, ui.signal);
			for (const file of watched)
				if (file.root !== context.worktreePath || !affected.has(file.file)) await verifyProfileFile(file);
			ui.signal?.throwIfAborted();
			await saveConfig({...config, profiles}, active.options, config);
		},
		ui.signal,
	);
	ui.success(
		`“${name}” is active. ${changes.length ? `Applied ${changes.length} worktree changes.` : 'No worktree files needed changes.'}`,
	);
}

async function createProfile(
	ui: WorkflowUi,
	active: ActiveProject,
	state: Inventory,
	name: string,
	duplicate: boolean,
) {
	const {config, context, options} = active;
	const entry: ProjectProfile = {
		id: randomUUID(),
		project: context.relativePath,
		name,
		active: !state.primary.profile,
		archived: false,
	};
	const store = path.join(config.libraryRoot, PROFILE_DIRECTORY);
	const root = profileRoot(config, entry);
	await assertLibraryProjectPath(config, root);
	if (!config.profiles && (await getPathType(store)) !== 'missing')
		throw new RepoLibError(
			'The reserved profile directory already exists. Preserve it and check the configuration before creating a profile.',
		);
	const files = duplicate ? state.view.overrides : [];
	const changes: ProfileWrite[] = [];
	if (duplicate) {
		if (!state.primary.profile) throw new RepoLibError('Choose a named profile to duplicate.');
		assertNoHiddenVersions(state);
		await verifyProfileScope(active, files, ui.signal);
		for (const file of files) {
			const before = await inspectProfileFile(root, file);
			const after = await inspectProfileFile(state.primary.root, file);
			if (before.state || !after.state) throw new RepoLibError('Profile storage changed before duplication.');
			changes.push({before, after});
		}
	}
	const label = duplicate ? 'Duplicate profile' : 'Create profile';
	const message = [
		`Create “${name}” for this project. ${entry.active ? 'It becomes active.' : `“${state.view.current}” stays active.`} No worktree files will change.`,
		duplicate
			? `Copy ${files.length} private versions from “${state.view.current}”. Shared files stay shared.`
			: 'Existing shared files stay shared. New files added in this profile will be private to it.',
		...(!config.profiles
			? [
					'This upgrades the workspace configuration to version 2. Older apps and CLIs cannot open it. Back up the configuration and library together.',
				]
			: []),
	].join('\n');
	if (changes.length) await approveProfileChanges(ui, active, changes, 'duplicate', label, message);
	else if (!(await ui.confirm(message, label))) throw new CancelledError();
	await using _lock = await lockWorkspace(options);
	await verifyProfileScope(active, files, ui.signal);
	await assertLibraryProjectPath(config, root);
	if (duplicate) {
		const fresh = await inventory(config, context, ui.signal);
		if (!isDeepStrictEqual(fresh.view.overrides, files))
			throw new RepoLibError('The source profile changed. Review the copy again.');
		for (const {after} of changes) await verifyProfileFile(after!);
	}
	ui.signal?.throwIfAborted();
	if (!config.profiles) await mkdir(store, {mode: 0o700});
	else if ((await getPathType(store)) !== 'directory')
		throw new RepoLibError('The profile directory is unavailable. Restore it before continuing.');
	const container = path.join(store, entry.id);
	await mkdir(container, {mode: 0o700});
	try {
		await mkdir(root, {recursive: true, mode: 0o700});
		for (const {before, after} of changes) {
			ui.signal?.throwIfAborted();
			await verifyProfileScope(active, [before.file], ui.signal);
			await assertLibraryProjectPath(config, root);
			await writeProfileFile(before, after);
		}
		await verifyProfileScope(active, files, ui.signal);
		ui.signal?.throwIfAborted();
		await saveConfig({...config, schemaVersion: 2, profiles: [...(config.profiles ?? []), entry]}, options, config);
	} catch (error) {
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
		await verifyProfileScope(active, [file], ui.signal);
		await assertLayer(config, state.primary);
		for (const copy of [shared, own, local]) await verifyProfileFile(copy);
		ui.signal?.throwIfAborted();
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
		await writeProfileFile(own, source);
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
		if (!same) await writeProfileFile(shared, own);
		try {
			await verifyProfileScope(active, [file], ui.signal);
			const published = await inspectProfileFile(context.libraryPath, file);
			if (!(await matches(published, own, ui.signal)))
				throw new RepoLibError('The shared copy changed during publication.');
			await verifyProfileFile(published);
			await assertLayer(config, state.primary);
			await writeProfileFile(own);
		} catch (error) {
			ui.warn('The shared copy was saved. The profile copy may still exist. Inspect both versions.');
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
		restore ? [{before: local, after: shared, previous: own}] : [],
		async (_, recovering) => {
			await verifyProfileScope(active, [file], recovering ? undefined : ui.signal);
			await assertLayer(config, state.primary);
		},
		async () => {
			await verifyProfileScope(active, [file], ui.signal);
			await verifyProfileFile(shared);
			await assertLayer(config, state.primary);
			await writeProfileFile(own);
		},
		ui.signal,
	);
	ui.success(`“${file}” now follows the shared version.`);
}

export async function profileWorkflow(ui: WorkflowUi, request: ProfileRequest, options: WorkflowOptions = {}) {
	if (!isProfileRequest(request)) throw new RepoLibError('Invalid profile operation.');
	const {active, state} = await profileProject(options, ui.signal);
	const {config} = active;
	const {action, target} = request;
	const all = state.view.profiles;
	const selected = all.find(item => item.name === target);
	if (action === 'list') {
		ui.info(`${state.primary.profile ? ' ' : '*'} Shared`);
		for (const profile of all)
			ui.info(`${profile.active ? '*' : ' '} ${profile.name}${profile.archived ? ' (archived)' : ''}`);
		return;
	}
	if (action === 'switch') {
		if (target !== SHARED && (!selected || selected.archived))
			throw new RepoLibError('Choose an available profile in this project.');
		return switchProfile(ui, active, state, selected);
	}
	if (action === 'customize' || action === 'share' || action === 'reset')
		return changeFileScope(ui, active, state, action, target ?? '');
	const newName = async () => {
		const name = normalizeProfileName(
			request.name ??
				(await ui.text('Profile name', 'e.g. Staging', {initial: action === 'rename' ? (target ?? '') : ''})),
		);
		if (all.some(item => item.name.toLowerCase() === name.toLowerCase() && !(action === 'rename' && item === selected)))
			throw new RepoLibError('A profile with this name already exists here. Check archived profiles too.');
		return name;
	};
	if (action === 'create' || action === 'duplicate')
		return createProfile(ui, active, state, await newName(), action === 'duplicate');
	if (!selected) throw new RepoLibError('Choose a profile from this project.');
	if (action === 'rename') {
		const name = await newName();
		if (name === selected.name) {
			ui.info('The profile name is unchanged.');
			return;
		}
		if (!(await ui.confirm(`Rename “${selected.name}” to “${name}”? No files will move or change.`, 'Rename profile')))
			throw new CancelledError();
		await saveProfile({...selected, name});
		ui.success(`Renamed the profile to “${name}”.`);
	} else {
		const archive = action === 'archive';
		if (selected.active) throw new RepoLibError('Switch to a different profile before archiving this one.');
		if (archive === selected.archived) throw new RepoLibError('This profile is already in that state.');
		const verb = archive ? 'Archive' : 'Unarchive';
		if (
			!(await ui.confirm(
				`${verb} “${selected.name}”? All saved files stay in the library. You can reverse this later. Git tracking cleanup still applies.`,
				verb + ' profile',
			))
		)
			throw new CancelledError();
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
}

/** Backups are always new, private directories. Import creates a separate
 * library and publishes its configuration only after explicit approval. */
export async function transferWorkflow(
	ui: WorkflowUi,
	mode: 'export' | 'import',
	options: WorkflowOptions = {},
	expected?: Pick<RepoLibConfig, 'libraryRoot' | 'worktreeRoot'> | null,
) {
	const importing = mode === 'import';
	let previous: RepoLibConfig | null;
	try {
		previous = await loadConfig(options);
	} catch (error) {
		if (!(error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND' && importing)) throw error;
		previous = null;
	}
	if (
		expected !== undefined &&
		(previous?.libraryRoot !== expected?.libraryRoot || previous?.worktreeRoot !== expected?.worktreeRoot)
	)
		throw new RepoLibError('The workspace changed. Reload before transferring data.');
	const cwd = await withCwd(options);
	const choose = async (label: string) => {
		const input = await ui.text(label);
		if (!input.trim()) throw new RepoLibError('Choose an existing folder.');
		return path.resolve(cwd, expandHome(input));
	};
	const backup = importing
		? {
				root: await choose('Repo Lib backup folder'),
				worktree: await choose('Existing worktree with matching Git checkouts'),
			}
		: undefined;
	const parent = await choose(
		importing ? 'Parent folder for the new private library' : 'Private folder to receive the backup',
	);
	const destination = path.join(
		parent,
		`Repo Lib ${importing ? 'import' : 'backup'} ${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
	);
	const plan = await ui.busy('Verifying registered projects, Git indexes and saved files', () =>
		prepareTransfer(previous, destination, backup, ui.signal),
	);
	const {config, entries, sources} = plan.source;
	const configPath = getConfigPath(options);
	await assertSafePath(path.dirname(configPath), configPath);
	if (isPathInside(destination, configPath) || (backup && isPathInside(backup.root, configPath)))
		throw new RepoLibError('Keep the configuration outside the transfer folders.');
	await assertConfigOutsideRoots(config, options);
	const count = entries.length;
	const label = importing ? 'Import workspace' : 'Export backup';
	const projectList = config.projects.map(project => JSON.stringify(project)).join(', ');
	const message = [
		importing
			? `Use the backup from “${backup!.root}” with “${config.worktreeRoot}”? Only import backups you trust.`
			: `Export the registered projects from “${config.libraryRoot}”?`,
		`New private folder: ${destination}`,
		`${count} saved files · ${formatBytes(entries.reduce((total, e) => total + Number(e.state.size), 0))} · ${config.profiles?.length ?? 0} profiles including archives.`,
		`Projects: ${projectList || 'None'}`,
		...sources.map(([id, url]) => `Restore source for ${JSON.stringify(id)}: ${displayRemoteAddress(url)}`),
		'Files and restore addresses are plaintext. Keep the folder private. Unregistered files, Git source and unsaved worktree changes are excluded.',
		...(importing
			? [
					'This also selects the backed-up profiles. Review local edits before you restore or refresh files.',
					`Activate the new library in ${configPath}. No checkout files or Git settings will change.`,
					...(previous
						? [
								`Your existing library stays intact. Its configuration will be saved to ${path.join(destination, 'previous-config.json')}.`,
							]
						: []),
					...(config.schemaVersion === 2
						? ['This workspace uses version 2. Repo Lib 0.2.0 and earlier cannot open it.']
						: []),
				]
			: []),
	].join('\n');
	if (!(await ui.confirm(message, label))) throw new CancelledError('Transfer cancelled before creating any files.');
	ui.signal?.throwIfAborted();
	await mkdir(path.dirname(configPath), {recursive: true, mode: 0o700});
	await using _lock = await lockWorkspace(options);
	let last = -1;
	await ui.busy(ui.progress ? 'Rechecking your choices' : 'Copying and verifying private files', () =>
		applyTransfer(plan, options, ui.signal, done => {
			const percent = Math.floor((done * 100) / count);
			if (percent === last) return;
			last = percent;
			ui.progress?.(
				done === count ? 'Verifying the saved copies and Git indexes…' : `Copied ${done} of ${count} files…`,
			);
		}),
	);
	ui.success(
		importing
			? `Imported ${count} files in a new library at “${destination}”. Use Restore to review any worktree changes.`
			: `Backup verified at “${destination}”. Keep this plaintext folder private.`,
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
