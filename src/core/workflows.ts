import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readdir, realpath, rename, rm, rmdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	type ConfigPathOptions,
	type RepoLibConfig,
	assertConfiguredRootsExist,
	assertConfigOutsideRoots,
	canonicalizePath,
	createConfig,
	loadConfig,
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
	busy<T>(message: string, operation: () => Promise<T>): Promise<T>;
}

export interface SyncReview {
	direction: 'store' | 'restore';
	sourceRoot: string;
	destinationRoot: string;
	create: string[];
	replace: string[];
	removeFromLibrary: string[];
}

export function isReviewSelection(plan: SyncReview, value: unknown): value is string[] {
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.length > plan.create.length + plan.replace.length + plan.removeFromLibrary.length
	)
		return false;
	const available = new Set([...plan.create, ...plan.replace, ...plan.removeFromLibrary]);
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
	selectedProject?: {root: string; libraryRoot: string; worktreeRoot: string};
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
	trackedFiles?: ReadonlySet<string>;
}

interface PlannedCopy {
	relativePath: string;
	state: CopyFileState;
}

// At most eight comparison file handles and eight 1 MiB read buffers at once.
const COPY_PLAN_CONCURRENCY = 4;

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
	includeTrackedFiles = false,
): Promise<ActiveProject<Omit<ProjectContext, 'nestedProjects'>>> {
	ui.signal?.throwIfAborted();
	let config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const cwd = await withCwd(options);
	const gitRoot = await findGitRoot(cwd, ui.signal);
	checkSelectedProject(options, config, gitRoot);
	const relativePath = relativeProjectPath(config, gitRoot);
	// Validate native containment before a lexical mapping can pair one project's
	// payload paths with a distinct Unicode-folding sibling's Git index.
	await assertSafePath(config.worktreeRoot, gitRoot, {allowRoot: true, allowMissing: false});
	await assertRegisteredProjectIdentity(config, relativePath);
	const paths = projectPaths(config, relativePath);

	await assertLibraryProjectPath(config, paths.libraryPath);
	ui.signal?.throwIfAborted();
	await mkdir(paths.libraryPath, {recursive: true, mode: 0o700});
	const [remotes, markerUrl, trackedFiles] = await drainAll([
		getRemotes({gitRoot}, ui.signal),
		readRemoteMarker(paths.libraryPath),
		includeTrackedFiles ? getTrackedFileSet({gitRoot}, ui.signal) : Promise.resolve(undefined),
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
		config = await saveConfig({...config, projects: [...config.projects, relativePath]}, options, config);
	}

	return {
		config,
		options,
		context: {
			...paths,
			gitRoot,
		},
		...(remoteUrl === undefined ? {} : {remoteUrl}),
		...(trackedFiles === undefined ? {} : {trackedFiles}),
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
	const current = await loadConfig(active.options);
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
	return {
		...active,
		config,
		context: {
			...active.context,
			nestedProjects: await getProjectBoundaries(config, active.context.relativePath, signal),
		},
	};
}

function nestedRoots(context: ProjectContext, kind: 'worktree' | 'library'): string[] {
	return context.nestedProjects.map(project => (kind === 'worktree' ? project.worktreePath : project.libraryPath));
}

async function assertLibraryProjectPath(config: RepoLibConfig, libraryPath: string): Promise<void> {
	await assertSafePath(config.libraryRoot, config.libraryRoot, {allowRoot: true});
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
	for (const {relativePath} of copies) {
		if (isTracked(relativePath)) {
			throw new RepoLibError(
				`Cannot copy "${relativePath}" because it or an ancestor became tracked while preparing synchronization. No payload files were copied; completed registration, Git updates and pruning remain. Retry after other Git operations have stopped.`,
			);
		}
		for (const root of [context.worktreePath, context.libraryPath]) {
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

async function applyCopyPlan(
	ui: WorkflowUi,
	active: ActiveProject,
	plan: readonly PlannedCopy[],
	sourceRoot: string,
	destinationRoot: string,
	cleanup?: () => Promise<void>,
): Promise<string[]> {
	ui.signal?.throwIfAborted();
	await assertCopyPlanBoundaries(ui, active.config, active.context, plan);
	// Check the entire approved plan before publishing its first file. The
	// atomic copy helper rechecks each individual pair during publication.
	for (const {relativePath, state} of plan) {
		ui.signal?.throwIfAborted();
		const localPath = fromPortablePath(relativePath);
		await assertCopyState(path.join(sourceRoot, localPath), path.join(destinationRoot, localPath), state);
	}
	if (cleanup) {
		await cleanup();
		// Rechecking and applying a large cleanup can outlive the earlier index check.
		if (plan.length) await assertCopyPlanBoundaries(ui, active.config, active.context, plan);
	}
	const copied: string[] = [];
	for (const {relativePath, state} of plan) {
		ui.signal?.throwIfAborted();
		await assertLibraryProjectPath(active.config, active.context.libraryPath);
		const localPath = fromPortablePath(relativePath);
		await copyFileAtomic(
			path.join(sourceRoot, localPath),
			path.join(destinationRoot, localPath),
			destinationRoot,
			state,
			sourceRoot,
		);
		copied.push(relativePath);
	}
	return copied;
}

type CopySelection =
	| {direction: 'store'; bulkAdditions?: ReadonlySet<string>}
	| {direction: 'restore'; isTracked(path: string): boolean; skipped: string[]};

interface PendingCleanup {
	files: ReadonlyMap<string, FileState>;
	apply(selected?: ReadonlySet<string>): Promise<void>;
}

function reviewFileReader(
	active: ActiveProject,
	changes: readonly PlannedCopy[],
	plan: SyncReview,
	cleanup?: PendingCleanup,
): ReadReviewFile {
	const copies = new Map(changes.map(copy => [copy.relativePath, copy]));
	return async (relative, signal) => {
		const copy = copies.get(relative);
		const removal = cleanup?.files.get(relative);
		if (!copy && !removal) throw new RepoLibError('File is outside the current review.');
		const {context} = active;
		const local = fromPortablePath(relative);
		const source = path.join(plan.sourceRoot, local);
		const destination = path.join(plan.destinationRoot, local);
		const stored = path.join(context.libraryPath, local);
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
			for (const root of [context.worktreePath, context.libraryPath]) {
				const target = path.join(root, local);
				if (await crossesNestedGitWorktree(root, target))
					throw new RepoLibError('File now belongs to a nested project.');
				if (copy || root === context.libraryPath) await assertSafePath(root, target);
			}
			const tracked = createTrackedPathMatcher(await getTrackedFileSet(context, signal));
			if (tracked(relative) !== Boolean(removal)) throw new RepoLibError('File tracking changed during review.');
			if (copy) await assertCopyState(source, destination, copy.state);
			signal.throwIfAborted();
		};
		await check();
		const before = removal ?? copy?.state.destination;
		const after = copy?.state.source;
		const sizes = {beforeBytes: before ? Number(before.size) : null, afterBytes: after ? Number(after.size) : null};
		if ((sizes.beforeBytes ?? 0) > maxReviewBytes || (sizes.afterBytes ?? 0) > maxReviewBytes)
			return {kind: 'large', ...sizes};
		const oldText = before ? await readReviewText(removal ? stored : destination, before, signal) : '';
		const newText = after ? await readReviewText(source, after, signal) : '';
		await check();
		if (oldText === null || newText === null) return {kind: 'binary', ...sizes};
		return {kind: 'text', before: oldText, after: newText, ...sizes};
	};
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
	const restoring = selection.direction === 'restore';
	const sourceRoot = restoring ? libraryPath : worktreePath;
	const destinationRoot = restoring ? worktreePath : libraryPath;
	await assertLibraryProjectPath(active.config, libraryPath);
	const inspected = await mapConcurrent(
		files,
		COPY_PLAN_CONCURRENCY,
		async relativePath => {
			ui.signal?.throwIfAborted();
			const local = fromPortablePath(relativePath);
			const source = path.join(sourceRoot, local);
			const destination = path.join(destinationRoot, local);
			await assertSafePath(sourceRoot, source, {allowMissing: false});
			await assertSafePath(destinationRoot, destination);
			if (
				(restoring && selection.isTracked(relativePath)) ||
				(await crossesNestedGitWorktree(worktreePath, path.join(worktreePath, local))) ||
				(await crossesNestedGitWorktree(libraryPath, path.join(libraryPath, local)))
			) {
				if (restoring) return `${relativePath} (nested-project)`;
				throw new RepoLibError(
					`Cannot compare "${relativePath}" because a nested Git project appeared while preparing synchronization. No payload files were copied; completed registration and pruning remain.`,
				);
			}
			// Approval and publication must use the same destination snapshot.
			const state = await captureCopyState(source, destination);
			if (state.destination?.size === state.source.size && (await filesEqual(source, destination, ui.signal))) return;
			return {relativePath, state};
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
		const approved = await ui.reviewSync(review, reviewFileReader(active, changed, review, cleanup));
		if (approved === false) throw new CancelledError('Sync cancelled before changing any private files.');
		if (approved !== true) {
			if (!isReviewSelection(review, approved)) throw new RepoLibError('Choose files from the current sync review.');
			if (approved.length < changed.length + removals.length) {
				const selected = new Set(approved);
				notSelected = [...review.create, ...review.replace, ...removals].filter(file => !selected.has(file));
				changed = changed.filter(copy => selected.has(copy.relativePath));
				removals = removals.filter(file => selected.has(file));
				selectedRemovals = new Set(removals);
			}
		}
	} else if (differing.length > 0) {
		const target = restoring ? 'Pull will overwrite' : 'Will overwrite';
		const kind = restoring ? 'untracked' : 'library';
		ui.warn(
			`${target} ${differing.length} differing ${kind} ${differing.length === 1 ? 'file' : 'files'}:\n${differing.join('\n')}`,
		);
		const prompt = restoring
			? 'Overwrite these worktree files with the library copies?'
			: 'Overwrite these library files with the worktree copies?';
		if (!(await ui.confirm(prompt))) {
			if (!restoring)
				throw new CancelledError('Cancelled; no payload files were copied. Completed registration and pruning remain.');
			throw new CancelledError(
				active.remoteUrl === undefined
					? 'Cancelled; no payload files were restored.'
					: 'Cancelled; Git was updated, but no payload files were restored.',
			);
		}
	}
	const bulk = selection.direction === 'store' && selection.bulkAdditions?.size;
	if ((changed.length || removals.length) && (ui.reviewSync || differing.length || bulk)) {
		const current = await currentProjectConfig(active);
		const children = ui.reviewSync
			? await getProjectBoundaries(current, active.context.relativePath, ui.signal)
			: getNestedProjects(current, active.context.relativePath);
		const isProtected = createNestedProjectMatcher(children.map(child => child.worktreePath));
		for (const relative of [...changed.map(file => file.relativePath), ...removals]) {
			if (isProtected(path.join(worktreePath, fromPortablePath(relative)))) {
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
		cleanup && (changed.length || removals.length) && selectedRemovals?.size !== 0
			? () => cleanup.apply(selectedRemovals)
			: undefined;
	const copied = await applyCopyPlan(ui, active, changed, sourceRoot, destinationRoot, checkCleanup);
	return notSelected.length ? {copied, notSelected} : {copied};
}

/** CLI prunes before scanning. Desktop stages the exact removals for the file review. */
async function scanForSync(ui: WorkflowUi, active: ActiveProject) {
	const {context, config} = active;
	const tracked = await getTrackedFileSet(context, ui.signal);
	ui.signal?.throwIfAborted();
	await assertLibraryProjectPath(config, context.libraryPath);
	const excludedRoots = nestedRoots(context, 'library');
	const args = [excludedRoots, context.worktreePath, ui.signal] as const;
	let pending: PendingCleanup | undefined;
	let cleanup;
	if (ui.reviewSync) {
		const preview = await planTrackedLibraryCleanup(context.libraryPath, tracked, ...args);
		const removed: string[] = [];
		cleanup = {skipped: preview.skipped, removed};
		pending = {
			files: preview.files,
			async apply(selected) {
				const freshIndex = await getTrackedFileSet(context, ui.signal);
				await assertLibraryProjectPath(config, context.libraryPath);
				// A full review detects new cleanup candidates. A partial review owns only its checked removals.
				const candidates = selected ? new Set([...selected].filter(file => freshIndex.has(file))) : freshIndex;
				const approved = selected ? new Map([...preview.files].filter(([file]) => selected.has(file))) : preview.files;
				const fresh = await planTrackedLibraryCleanup(context.libraryPath, candidates, ...args);
				assertSameCleanupPlan(approved, fresh.files);
				if (!approved.size) return;
				const result = await removeTrackedLibraryPaths(
					context.libraryPath,
					new Set(approved.keys()),
					...args,
					approved,
				);
				for (const file of result.removed) removed.push(file);
				if (removed.length !== approved.size)
					throw new RepoLibError(
						'Library paths changed while applying the approved removals. Review the remaining changes.',
					);
			},
		};
	} else {
		cleanup = await removeTrackedLibraryPaths(context.libraryPath, tracked, ...args);
	}
	const payload = await walkRegularFiles(
		context.libraryPath,
		{excludedRoots, mirrorRoot: context.worktreePath},
		ui.signal,
	);
	const skipped = [...cleanup.skipped, ...payload.skipped].map(item => `${item.relativePath} (${item.reason})`);
	const isTracked = createTrackedPathMatcher(tracked);
	const files = pending ? payload.files.filter(file => !isTracked(file)) : payload.files;
	return {isTracked, files, removed: cleanup.removed, skipped, pending};
}

export async function initWorkflow(ui: WorkflowUi, options: WorkflowOptions = {}): Promise<RepoLibConfig> {
	ui.signal?.throwIfAborted();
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
	await assertOutsideGitAdministration(baseConfig.libraryRoot);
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
			config = await saveConfig({...baseConfig, projects}, options);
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
	const active = await withProjectBoundaries(await activeProject(ui, options, true), ui.signal);
	const cwd = await canonicalizePath(await withCwd(options));
	const selected = pathsToAdd.map(value => path.resolve(cwd, value));
	const collected = await collectSelectedFiles(
		active.context.worktreePath,
		selected,
		nestedRoots(active.context, 'worktree'),
		ui.signal,
		active.context.libraryPath,
	);
	const tracked = active.trackedFiles!;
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
	const {isTracked, files, removed, skipped, pending} = await scanForSync(ui, active);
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

	if (includeAll) {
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
		{direction: 'store', bulkAdditions: new Set(newlyDiscovered)},
		pending,
	);

	ui.signal?.throwIfAborted();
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
		const approved = ui.reviewSync ? await inspectPullPreflight(registered.context, source, ui.signal) : undefined;
		const verifySource = async () => {
			const current = await currentProjectConfig(registered);
			if (approved) {
				await assertLibraryProjectPath(current, registered.context.libraryPath);
				if ((await readRemoteMarker(registered.context.libraryPath)) !== source) {
					throw new RepoLibError('The saved restore source changed. Review the Git update again.');
				}
			}
			return current;
		};
		if (approved) {
			const prompt = `Fast-forward "${approved.branch}" in "${approved.root}" from "${approved.upstream}" at "${displayRemoteAddress(source)}"? A completed Git update stays in place if you cancel the private-file review.`;
			if (!(await ui.confirm(prompt, 'Update tracked source')))
				throw new CancelledError('Cancelled before updating Git.');
			await verifySource();
		}
		await ui.busy('Pulling tracked source with Git (fast-forward only)', () =>
			pullFastForward(
				registered.context,
				source,
				ui.signal,
				async () => {
					const current = await verifySource();
					return getNestedProjects(current, registered.context.relativePath).map(child => child.worktreePath);
				},
				approved,
			),
		);
		if (ui.reviewSync) ui.info('Git fast-forward check completed. Any tracked source updates are in place.');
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
	ui.signal?.throwIfAborted();
	const config = await loadConfig(options);
	await assertConfiguredRootsExist(config);
	const context = await resolveCurrentProject(config, await withCwd(options), findGitRoot, ui.signal);
	checkSelectedProject(options, config, context.gitRoot);
	context.nestedProjects = await getProjectBoundaries(config, context.relativePath, ui.signal, context.nestedProjects);
	await assertLibraryProjectPath(config, context.libraryPath);
	const payload = await walkRegularFiles(
		context.libraryPath,
		{
			excludedRoots: nestedRoots(context, 'library'),
			mirrorRoot: context.worktreePath,
		},
		ui.signal,
	);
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
	return visible;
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
