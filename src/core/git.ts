import {spawn} from 'node:child_process';
import {readdir, realpath} from 'node:fs/promises';
import path from 'node:path';
import {
	assertValidPathBytes,
	createNestedProjectMatcher,
	decodePathBytes,
	fromPortablePath,
	isGitMetadataName,
	isReservedPayloadPath,
	payloadPathIdentity,
	sortPayloadPaths,
} from './path-policy.js';
import {
	caseInsensitiveCheckout,
	concurrentChecks,
	crossesNestedGitWorktree,
	getPathType,
	hasGitProjectBoundary,
	inspectSafePath,
	isGitAdministrativeDirectory,
	METADATA_CONCURRENCY,
	scanDirectoryGuard,
} from './filesystem.js';
import {validateRemoteUrl} from './remote-url.js';
import {drainAll, mapConcurrent, visitConcurrent} from './concurrency.js';

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Repository-local variables reported by `git rev-parse --local-env-vars`.
// A caller (including a Git hook) must not redirect our cwd-based repository,
// index, or object lookup. Keep transport/authentication and global config env.
const LOCAL_GIT_ENVIRONMENT = new Set([
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_CONFIG',
	'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT',
	'GIT_OBJECT_DIRECTORY',
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_IMPLICIT_WORK_TREE',
	'GIT_GRAFT_FILE',
	'GIT_INDEX_FILE',
	'GIT_NO_REPLACE_OBJECTS',
	'GIT_REPLACE_REF_BASE',
	'GIT_PREFIX',
	'GIT_SHALLOW_FILE',
	'GIT_COMMON_DIR',
]);

/** A directory can discover its repository. A selected worktree must keep its own index. */
interface SelectedWorktree {
	readonly gitRoot: string;
}
type GitLocation = string | SelectedWorktree;

function gitEnvironment(location: GitLocation): NodeJS.ProcessEnv {
	const env = {...process.env};
	for (const key of Object.keys(env)) {
		const normalized = process.platform === 'win32' ? key.toUpperCase() : key;
		if (LOCAL_GIT_ENVIRONMENT.has(normalized) || key.toUpperCase() === 'REPO_LIB_KEY_FILE') delete env[key];
	}
	if (typeof location !== 'string') {
		// Git resolves .git files for linked worktrees and separate Git directories.
		// A missing marker must fail this command instead of discovering a parent.
		env.GIT_DIR = path.resolve(location.gitRoot, '.git');
		env.GIT_WORK_TREE = path.resolve(location.gitRoot);
	}
	return {...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C'};
}
export interface GitCommandResult {
	readonly stdout: Buffer;
	readonly stderr: Buffer;
	readonly exitCode: number;
}

export interface RunGitOptions {
	readonly allowExitCodes?: readonly number[];
	readonly maxOutputBytes?: number;
	readonly input?: Buffer;
	readonly signal?: AbortSignal | undefined;
	readonly localOnly?: boolean;
}

export interface GitRemote {
	readonly name: string;
	readonly url: string;
}

export interface PullPreflight {
	readonly root: string;
	readonly branch: string;
	readonly upstream: string;
	readonly remoteName: string;
	readonly remoteUrl: string;
	readonly mergeRef: string;
}

export interface FastForwardPreview extends PullPreflight {
	readonly head: string;
	readonly incoming: string;
	readonly commits: number;
	readonly changes: string[];
}

export interface PullResult extends PullPreflight {
	readonly head: string;
	readonly status: 'current' | 'ahead' | 'updated';
	readonly stdout: string;
	readonly stderr: string;
}

export type PullReadinessReason =
	| 'dirty-worktree'
	| 'unavailable-worktree'
	| 'detached-head'
	| 'missing-upstream'
	| 'local-upstream'
	| 'missing-upstream-remote'
	| 'remote-url-mismatch';

const gitFailureMessages = {
	authentication: 'Git could not sign in. Check your SSH agent or Git credential helper, then try again.',
	'network or ref':
		'Git could not reach the requested branch. Check your connection, the address and branch, then try again.',
	'git conflict':
		'Git stopped because local files would be overwritten. Check ignored files too, and back up your changes outside the checkout before retrying.',
	diverged: 'The local and upstream branches have diverged. Resolve them in Git before restoring private files.',
	git: 'Git could not complete the operation. Check the repository status and your permissions before retrying.',
};

function gitFailure(args: readonly string[], stderr: Buffer): keyof typeof gitFailureMessages {
	if (
		args.includes('merge') &&
		args.includes('--no-overwrite-ignore') &&
		/would be overwritten/iu.test(stderr.toString())
	)
		return 'git conflict';
	const command = args[0];
	if (command !== 'ls-remote' && command !== 'fetch' && command !== 'clone') return 'git';
	return /authenticat|permission denied|could not read username|publickey/iu.test(stderr.toString())
		? 'authentication'
		: 'network or ref';
}

export class GitCommandError extends Error {
	readonly reason: keyof typeof gitFailureMessages;
	readonly cwd: string;
	readonly args: readonly string[];
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderr: Buffer;

	constructor(
		cwd: string,
		args: readonly string[],
		result: GitCommandResult,
		reason: keyof typeof gitFailureMessages = gitFailure(args, result.stderr),
	) {
		// Git stderr may include embedded credentials or arbitrary remote output.
		// Keep it available to callers, out of public errors and redirected logs.
		super(`${gitFailureMessages[reason]} (Git exit code ${result.exitCode})`);
		this.reason = reason;
		this.name = 'GitCommandError';
		this.cwd = cwd;
		this.args = [...args];
		this.exitCode = result.exitCode;
		this.stdout = result.stdout;
		this.stderr = result.stderr;
	}
}

export class GitRepositoryNotFoundError extends Error {
	readonly startPath: string;

	constructor(startPath: string) {
		super(`No Git worktree was found from ${startPath}`);
		this.name = 'GitRepositoryNotFoundError';
		this.startPath = startPath;
	}
}

export class PullPreflightError extends Error {
	readonly reason: PullReadinessReason;

	constructor(reason: PullReadinessReason, message: string) {
		super(message);
		this.name = 'PullPreflightError';
		this.reason = reason;
	}
}

/**
 * Run Git without invoking a shell. stdout and stderr are returned as buffers so
 * callers can safely consume NUL-delimited plumbing output.
 */
export async function runGit(
	location: GitLocation,
	args: readonly string[],
	options: RunGitOptions = {},
): Promise<GitCommandResult> {
	const cwd = typeof location === 'string' ? location : location.gitRoot;
	const allowedExitCodes = new Set(options.allowExitCodes ?? [0]);
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

	if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
		throw new RangeError('maxOutputBytes must be a positive safe integer');
	}
	options.signal?.throwIfAborted();

	const env = gitEnvironment(location);
	if (options.localOnly) {
		// A partial clone may fetch missing objects even for status or rev-list.
		// Deny transports too for older Git versions without GIT_NO_LAZY_FETCH.
		env.GIT_NO_LAZY_FETCH = '1';
		env.GIT_ALLOW_PROTOCOL = '';
		env.GIT_OPTIONAL_LOCKS = '0';
	}
	return new Promise<GitCommandResult>((resolve, reject) => {
		const child = spawn('git', [...args], {
			cwd,
			env,
			shell: false,
			signal: options.signal,
			stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			windowsHide: true,
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let outputBytes = 0;
		let outputLimitError: Error | undefined;
		let processError: Error | undefined;
		if (options.input) {
			child.stdin!.on('error', (error: Error) => {
				processError ??= error;
			});
			child.stdin!.end(options.input);
		}

		const collect = (target: Buffer[]) => (chunk: Buffer) => {
			outputBytes += chunk.length;
			if (outputBytes > maxOutputBytes && outputLimitError === undefined) {
				outputLimitError = new Error(`Git output exceeded the ${maxOutputBytes} byte safety limit`);
				child.kill();
				return;
			}

			if (outputLimitError === undefined) {
				target.push(chunk);
			}
		};

		child.stdout!.on('data', collect(stdoutChunks));
		child.stderr!.on('data', collect(stderrChunks));
		// Abort emits error before the process and its stdio have closed. Do not
		// let callers start cleanup or replacement work while Git is still alive.
		child.once('error', error => {
			processError = error;
		});
		child.once('close', (code, signal) => {
			if (outputLimitError !== undefined) {
				reject(outputLimitError);
				return;
			}
			if (processError !== undefined) {
				reject(processError);
				return;
			}

			const result: GitCommandResult = {
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks),
				exitCode: code ?? (signal === null ? 1 : 128),
			};

			if (!allowedExitCodes.has(result.exitCode)) {
				reject(new GitCommandError(cwd, args, result));
				return;
			}

			resolve(result);
		});
	});
}

async function canonicalDirectory(directory: string): Promise<string> {
	return decodePathBytes(await realpath(directory, {encoding: 'buffer'}));
}

/** Remove Git's record terminator without trimming characters from a path. */
function pathOutput(result: GitCommandResult): string {
	const terminator = process.platform === 'win32' ? /\r?\n$/u : /\n$/u;
	return decodePathBytes(result.stdout).replace(terminator, '');
}

function nulDelimited(buffer: Buffer): string[] {
	const value = decodePathBytes(buffer);
	const items = value.split('\0');
	if (items.at(-1) === '') {
		items.pop();
	}

	return items;
}

/**
 * Resolve a path inside a worktree to the canonical top-level worktree path.
 */
export async function findGitRoot(startPath: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const canonicalStart = await canonicalDirectory(startPath);
	const result = await runGit(canonicalStart, ['rev-parse', '--path-format=absolute', '--show-toplevel'], {
		allowExitCodes: [0, 128],
		localOnly: true,
		signal,
	});

	const root = result.exitCode === 0 ? pathOutput(result) : '';
	if (!root) throw new GitRepositoryNotFoundError(canonicalStart);
	return canonicalDirectory(root);
}

async function resolveGitLocation(location: GitLocation, signal?: AbortSignal): Promise<SelectedWorktree> {
	return typeof location === 'string' ? {gitRoot: await findGitRoot(location, signal)} : location;
}

/**
 * Return true only when `directory` is the root of a non-bare Git worktree.
 */
export async function isGitWorkTree(directory: string, signal?: AbortSignal): Promise<boolean> {
	signal?.throwIfAborted();
	let canonical: string;
	try {
		canonical = await canonicalDirectory(directory);
	} catch {
		return false;
	}

	const result = await runGit(canonical, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], {
		allowExitCodes: [0, 128],
		localOnly: true,
		signal,
	});
	if (result.exitCode !== 0) {
		return false;
	}

	const output = pathOutput(result);
	const prefix = /^true\r?\n/u.exec(output);
	if (prefix === null) {
		return false;
	}

	const isRoot = path.relative(await canonicalDirectory(output.slice(prefix[0].length)), canonical) === '';
	return isRoot;
}

/**
 * Discover worktree roots beneath `searchRoot`. Symlinked/junction directories
 * and Git administrative directories are deliberately not traversed.
 */
export async function discoverGitRepositories(searchRoot: string, signal?: AbortSignal): Promise<string[]> {
	signal?.throwIfAborted();
	const canonicalSearchRoot = await canonicalDirectory(searchRoot);
	const guard = scanDirectoryGuard(canonicalSearchRoot, 'projects');
	const repositories: string[] = [];

	const visit = async (directory: string): Promise<string[]> => {
		signal?.throwIfAborted();
		// Directory entries may have been replaced while a sibling was scanned.
		if (directory !== canonicalSearchRoot) await guard(path.dirname(directory));
		if ((await getPathType(directory)) !== 'directory') return [];
		if (await isGitAdministrativeDirectory(directory)) return [];
		const children: string[] = [];
		let marker = false;
		for (const entry of await readdir(directory, {withFileTypes: true, encoding: 'buffer'})) {
			const name = decodePathBytes(entry.name);
			if (entry.isSymbolicLink()) continue;
			if (isGitMetadataName(name)) marker = true;
			else if (entry.isDirectory()) children.push(path.join(directory, name));
		}
		signal?.throwIfAborted();
		if (marker) {
			await guard(directory);
			if (await isGitWorkTree(directory, signal)) repositories.push(await canonicalDirectory(directory));
		}
		return children;
	};

	await visitConcurrent([canonicalSearchRoot], 4, visit, signal);
	signal?.throwIfAborted();
	return [...new Set(repositories)].sort((left, right) => left.localeCompare(right));
}

/**
 * List configured remote fetch URLs. A remote with multiple URLs yields one
 * entry per URL so callers can present every concrete repository choice.
 */
export async function getRemotes(repoRoot: GitLocation, signal?: AbortSignal): Promise<GitRemote[]> {
	const root = await resolveGitLocation(repoRoot, signal);
	signal?.throwIfAborted();
	// One NUL-delimited read covers literal URLs. Let Git resolve any insteadOf
	// rules or legacy remotes rather than trying to reproduce its rewrite logic.
	const [namesResult, result] = await drainAll([
		runGit(root, ['remote'], {signal}),
		runGit(root, ['config', '--null', '--get-regexp', '^(remote\\..+\\.url|url\\..*\\.insteadof)$'], {
			allowExitCodes: [0, 1],
			signal,
		}),
	]);
	const names = pathOutput(namesResult)
		.split(/\r?\n/u)
		.filter(Boolean)
		.sort((left, right) => left.localeCompare(right));
	if (!names.length) return [];
	signal?.throwIfAborted();
	const literal = new Map<string, GitRemote[]>();
	for (const record of nulDelimited(result.stdout)) {
		const match = /^remote\.([^\n]+)\.url\n(.*)$/su.exec(record);
		if (!match) {
			literal.clear();
			break;
		}
		const name = match[1]!;
		const group = literal.get(name) ?? [];
		group.push({name, url: validateRemoteUrl(match[2]!)});
		literal.set(name, group);
	}
	if (names.every(name => literal.has(name))) return names.flatMap(name => literal.get(name)!);
	// Each name needs two independent Git reads. Keep the four-process limit.
	return (await mapConcurrent(names, 2, name => readRemoteUrls(root, name, signal), signal)).flat();
}

/** Validate both raw and expanded URLs for one remote at an already resolved root. */
async function readRemoteUrls(root: GitLocation, name: string, signal?: AbortSignal): Promise<GitRemote[]> {
	// get-url expands insteadOf, but its line-delimited output cannot distinguish
	// multiple URLs from one malformed value. Read the original NUL records alongside it.
	const [result, configured] = await drainAll([
		runGit(root, ['remote', 'get-url', '--all', '--', name], {
			allowExitCodes: [0, 2, 128],
			localOnly: true,
			signal,
		}),
		runGit(root, ['config', '--null', '--get-all', `remote.${name}.url`], {
			allowExitCodes: [0, 1],
			localOnly: true,
			signal,
		}),
	]);
	if (result.exitCode !== 0) return [];
	const rawUrls = nulDelimited(configured.stdout).map(validateRemoteUrl);
	// Git writes an LF terminator here on Windows too. A preceding CR belongs
	// to the URL (possibly an insteadOf expansion) and must not be trimmed away.
	const urls = decodePathBytes(result.stdout).replace(/\n$/u, '').split('\n').map(validateRemoteUrl);
	if (rawUrls.length !== urls.length) {
		throw new Error('Remote URL expansion must preserve one non-empty URL line per configured value.');
	}
	return urls.map(url => ({name, url}));
}

/** Read NUL-delimited index or ignore records without fetching promised objects. */
export async function readGitIndex(location: GitLocation, args: readonly string[], options: RunGitOptions = {}) {
	const unavailable = 'Git could not verify the complete index locally. Check your clone and ignore-file permissions.';
	let result: GitCommandResult;
	try {
		result = await runGit(location, args, {...options, localOnly: true});
	} catch (error) {
		options.signal?.throwIfAborted();
		if (!(error instanceof GitCommandError)) throw error;
		throw new Error(unavailable);
	}
	options.signal?.throwIfAborted();
	// Sparse expansion and unreadable ignore files can produce partial results
	// with a normal exit code. LC_ALL=C keeps diagnostics distinct from traces.
	if (
		(result.stdout.length && result.stdout.at(-1) !== 0) ||
		/^(?:error:|fatal:|warning: (?:lazy fetching disabled|(?:unable to|failed to|could not) (?:access|read|open|stat)))/imu.test(
			result.stderr.toString(),
		)
	)
		throw new Error(unavailable);
	return result;
}

/** Read the live index once without paying for ordering membership-only callers. */
async function readTrackedPaths(repoRoot: GitLocation, signal?: AbortSignal): Promise<string[]> {
	const root = await resolveGitLocation(repoRoot, signal);
	const result = await readGitIndex(root, ['ls-files', '--cached', '-z'], {signal});
	return nulDelimited(result.stdout);
}

/** Return every indexed portable path, bytewise sorted for deterministic consumers. */
export async function getTrackedFiles(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
	return sortPayloadPaths(await readTrackedPaths(repoRoot, signal));
}

export async function getTrackedFileSet(repoRoot: GitLocation, signal?: AbortSignal): Promise<ReadonlySet<string>> {
	// Membership consumers do not need sorted keys; pruning orders its own output.
	return new Set(await readTrackedPaths(repoRoot, signal));
}

/** Keep literal path arguments below Windows process command-line limits. */
export async function getUntrackedNonIgnoredFileSet(root: GitLocation, files: readonly string[], signal?: AbortSignal) {
	const found = new Set<string>();
	const batches: string[][] = [];
	let batch: string[] = [];
	let length = 0;
	for (const name of files) {
		if (batch.length && length + name.length * 2 > 24_000) {
			batches.push(batch);
			batch = [];
			length = 0;
		}
		batch.push(name);
		length += name.length * 2 + 4;
	}
	if (batch.length) batches.push(batch);
	await mapConcurrent(
		batches,
		4,
		async items => {
			const result = await readGitIndex(
				root,
				['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...items],
				{signal},
			);
			for (const file of nulDelimited(result.stdout)) found.add(file);
		},
		signal,
	);
	return found;
}

interface DiscoveryScope {
	libraryRoot: string;
	isTracked(file: string): boolean;
	isChild(target: string): boolean;
	onLink(file: string, ignored: boolean): void;
	skipped: string[];
}

/** Inspect directories before giving Git pathspecs: ls-files otherwise recurses into bare repositories. */
export async function getUntrackedNonIgnoredFiles(
	repoRoot: GitLocation,
	signal?: AbortSignal,
	scope?: DiscoveryScope,
): Promise<string[]> {
	const root = await resolveGitLocation(repoRoot, signal);
	const isTracked =
		scope?.isTracked ?? (await checkoutTrackedPathMatcher(root.gitRoot, await getTrackedFileSet(root, signal)));
	const leaves: string[] = [];
	let directories = [''];
	while (directories.length) {
		const next: string[] = [];
		const links = new Set<string>();
		const checks = concurrentChecks();
		const list = async (directory: string) => {
			signal?.throwIfAborted();
			const absolute = path.join(root.gitRoot, fromPortablePath(directory));
			if (directory && scope?.isChild(absolute)) return undefined;
			const [worktree, mirrorNested] = await drainAll([
				inspectSafePath(root.gitRoot, absolute, {
					allowRoot: true,
					allowMissing: false,
					rejectNested: Boolean(directory),
					checks,
				}),
				directory && scope
					? crossesNestedGitWorktree(
							scope.libraryRoot,
							path.join(scope.libraryRoot, fromPortablePath(directory)),
							undefined,
							checks,
						)
					: Promise.resolve(false),
			]);
			if (worktree.skipped || mirrorNested) return undefined;
			return readdir(absolute, {withFileTypes: true, encoding: 'buffer'});
		};
		// Inspect one level at a time. Merge it in order, before Git filters the next.
		const listings = await mapConcurrent(directories, METADATA_CONCURRENCY, list, signal);
		const parents: string[] = [];
		for (const [index, directory] of directories.entries()) {
			signal?.throwIfAborted();
			const entries = listings[index];
			if (!entries) {
				scope?.skipped.push(`${directory} (nested-project)`);
				continue;
			}
			const before = next.length + leaves.length;
			for (const entry of entries) {
				const name = decodePathBytes(entry.name);
				const relative = directory ? directory + '/' + name : name;
				if (isReservedPayloadPath(name) || isTracked(relative)) continue;
				// Git for Windows expands a junction pathspec into its children. Only
				// check the name against ignore rules, never pass it to ls-files.
				if (entry.isSymbolicLink()) {
					if (scope) {
						links.add('./' + relative);
						next.push('./' + relative);
					}
				} else if (entry.isDirectory()) next.push('./' + relative);
				else leaves.push(relative);
			}
			if (next.length + leaves.length > before) parents.push(path.join(root.gitRoot, fromPortablePath(directory)));
		}
		// A directory can be replaced during readdir or while a sibling is busy.
		// Recheck every parent contributing a path before passing its children to Git.
		await mapConcurrent(parents, METADATA_CONCURRENCY, scanDirectoryGuard(root.gitRoot, 'payload'), signal);
		if (next.length === 0) break;
		// The index already excluded tracked names and gitlinks. Ask Git only
		// about ignore rules here. The final ls-files still checks every leaf.
		const result = await readGitIndex(root, ['check-ignore', '--no-index', '-z', '--stdin'], {
			signal,
			input: Buffer.from(next.join('\0') + '\0'),
			allowExitCodes: [0, 1],
		});
		const ignored = new Set(nulDelimited(result.stdout));
		directories = [];
		for (const name of next) {
			if (links.has(name)) scope?.onLink(name.slice(2), ignored.has(name));
			else if (!ignored.has(name)) directories.push(name.slice(2));
		}
	}
	const files = await getUntrackedNonIgnoredFileSet(root, leaves, signal);
	return sortPayloadPaths([...files]);
}

/**
 * Tracked cleanliness intentionally ignores untracked/ignored payload files.
 */
export async function hasCleanTrackedWorktree(repoRoot: GitLocation, signal?: AbortSignal): Promise<boolean> {
	try {
		// Even a live Restore must validate the local checkout and source before fetching.
		const result = await readGitIndex(
			await resolveGitLocation(repoRoot, signal),
			['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=untracked', '-z'],
			{signal},
		);
		return result.stdout.length === 0;
	} catch {
		signal?.throwIfAborted();
		throw new PullPreflightError('unavailable-worktree', 'Git could not check tracked changes using local data.');
	}
}

export async function getCurrentBranch(repoRoot: GitLocation, signal?: AbortSignal) {
	const root = await resolveGitLocation(repoRoot, signal);
	const result = await runGit(root, ['symbolic-ref', '--quiet', 'HEAD'], {
		allowExitCodes: [0, 1, 128],
		localOnly: true,
		signal,
	});
	// --short disambiguates against tags and other refs, so a tag named main
	// changes its output to heads/main. Configuration keys need the exact branch.
	const ref = pathOutput(result);
	const prefix = 'refs/heads/';
	return result.exitCode === 0 && ref.startsWith(prefix) && ref.length > prefix.length
		? ref.slice(prefix.length)
		: undefined;
}

export async function getUpstream(repoRoot: GitLocation, signal?: AbortSignal) {
	const root = await resolveGitLocation(repoRoot, signal);
	const result = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
		allowExitCodes: [0, 128],
		localOnly: true,
		signal,
	});
	const upstream = pathOutput(result);
	return result.exitCode === 0 && upstream.length > 0 ? upstream : undefined;
}

/** A ref alone does not prove that a partial clone has its commit. */
export async function hasLocalCommit(root: SelectedWorktree, signal?: AbortSignal): Promise<boolean> {
	const result = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
		allowExitCodes: [0, 1],
		localOnly: true,
		signal,
	});
	signal?.throwIfAborted();
	return result.exitCode === 0;
}

/** Compare with the locally known upstream only. Restore checks the live branch separately. */
export async function localBranchDistance(
	root: SelectedWorktree,
	signal?: AbortSignal,
	knownShallow?: boolean,
): Promise<{ahead: number; behind: number} | undefined> {
	const options = {signal, localOnly: true};
	signal?.throwIfAborted();
	if (knownShallow) return undefined;
	try {
		// A shallow boundary can hide the common ancestor and suggest false divergence.
		if (knownShallow === undefined) {
			const shallow = await runGit(root, ['rev-parse', '--is-shallow-repository'], options);
			signal?.throwIfAborted();
			if (pathOutput(shallow) !== 'false') return undefined;
		}
		const counts = await runGit(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}', '--'], options);
		signal?.throwIfAborted();
		const match = /^(\d+)\t(\d+)$/u.exec(pathOutput(counts));
		if (!match) return undefined;
		const ahead = Number(match[1]);
		const behind = Number(match[2]);
		return Number.isSafeInteger(ahead) && Number.isSafeInteger(behind) ? {ahead, behind} : undefined;
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}

/** Read tracked cleanliness, branch, upstream, and HEAD OID in one local Git call. */
async function readPullWorktreeStatus(root: SelectedWorktree, signal?: AbortSignal) {
	let result: GitCommandResult;
	try {
		result = await readGitIndex(
			root,
			['status', '--porcelain=v2', '--branch', '--untracked-files=no', '--ignore-submodules=untracked', '-z'],
			{signal},
		);
	} catch {
		signal?.throwIfAborted();
		throw new PullPreflightError('unavailable-worktree', 'Git could not check tracked changes using local data.');
	}
	let oid: string | undefined;
	let headLabel: string | undefined;
	let upstreamLabel: string | undefined;
	let hasAb = false;
	let isClean = true;
	for (const record of nulDelimited(result.stdout)) {
		if (!record.startsWith('# ')) {
			isClean = false;
			break;
		}
		if (record.startsWith('# branch.oid ')) oid = record.slice('# branch.oid '.length);
		else if (record.startsWith('# branch.head ')) headLabel = record.slice('# branch.head '.length);
		else if (record.startsWith('# branch.upstream ')) upstreamLabel = record.slice('# branch.upstream '.length);
		else if (record.startsWith('# branch.ab ')) hasAb = true;
	}
	if (!isClean) return {isClean: false, head: '', branch: undefined, upstream: undefined};
	// Git prints platform-specific null labels for symbolic HEADs outside
	// refs/heads. Parenthesized labels can also be real branch names.
	const branch = !headLabel || headLabel.startsWith('(') ? await getCurrentBranch(root, signal) : headLabel;
	const upstream = upstreamLabel === undefined ? undefined : hasAb ? upstreamLabel : await getUpstream(root, signal);
	const head = oid && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid) ? oid : '';
	return {isClean: true, head, branch, upstream};
}

async function readBranchConfig(root: SelectedWorktree, branch: string, signal?: AbortSignal, checkRemotes = false) {
	const remoteConfig: string[] = [];
	const mergeConfig: string[] = [];
	const remoteUrls = new Map<string, string[]>();
	let hasInsteadOf = false;
	// Read the tracking pair together. A branch name is literal even when it contains
	// regex operators, and multiple merge refs must stay visible to the preflight.
	const literal = branch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
	const pattern = checkRemotes
		? '^(branch\\.' + literal + '\\.(remote|merge)|remote\\..+\\.url|url\\..*\\.insteadof)$'
		: '^branch\\.' + literal + '\\.(remote|merge)$';
	const {stdout} = await runGit(root, ['config', '--null', '--get-regexp', pattern], {
		allowExitCodes: [0, 1],
		localOnly: true,
		signal,
	});
	for (const entry of nulDelimited(stdout)) {
		// Git omits the newline separator for a valueless key.
		const key = entry.split('\n', 1)[0]!;
		const value = entry.slice(key.length + 1);
		if (key === 'branch.' + branch + '.remote') remoteConfig.push(value);
		else if (key === 'branch.' + branch + '.merge') mergeConfig.push(value);
		else if (checkRemotes && key.startsWith('url.') && key.endsWith('.insteadof')) hasInsteadOf = true;
		else if (checkRemotes && key.startsWith('remote.') && key.endsWith('.url') && key.length > 'remote..url'.length) {
			const name = key.slice('remote.'.length, -'.url'.length);
			let list = remoteUrls.get(name);
			if (!list) remoteUrls.set(name, (list = []));
			list.push(value);
		} else throw new Error('Git returned settings for a different branch.');
	}
	return {remoteConfig, mergeConfig, hasInsteadOf, remoteUrls};
}

async function readSelectedRemoteUrls(
	root: SelectedWorktree,
	name: string,
	hasInsteadOf: boolean | undefined,
	signal?: AbortSignal,
	configuredUrls?: readonly string[],
): Promise<GitRemote[]> {
	if (hasInsteadOf === false) {
		if (configuredUrls?.length) return configuredUrls.map(url => ({name, url: validateRemoteUrl(url)}));
		if (configuredUrls === undefined) {
			const configured = await runGit(root, ['config', '--null', '--get-all', `remote.${name}.url`], {
				allowExitCodes: [0, 1],
				localOnly: true,
				signal,
			});
			const urls = nulDelimited(configured.stdout);
			if (urls.length > 0) return urls.map(url => ({name, url: validateRemoteUrl(url)}));
		}
	}
	return readRemoteUrls(root, name, signal);
}

interface PreflightSourceRead {
	hasInsteadOf: boolean;
	remoteUrls: ReadonlyMap<string, readonly string[]>;
	transport: PromiseSettledResult<string>;
}

async function readPreflightInputs(root: SelectedWorktree, expectedRemoteUrl: string, signal?: AbortSignal) {
	const status = await readPullWorktreeStatus(root, signal);
	if (!status.isClean || !status.branch || !status.upstream) return {status, config: undefined, prefetched: undefined};
	const [configResult, transport] = await Promise.allSettled([
		readBranchConfig(root, status.branch, signal, true),
		effectiveAddress(root, expectedRemoteUrl, signal),
	]);
	if (configResult.status === 'rejected') throw configResult.reason;
	const config = configResult.value;
	return {
		status,
		config,
		prefetched: {
			hasInsteadOf: config.hasInsteadOf,
			remoteUrls: config.remoteUrls,
			transport,
		} satisfies PreflightSourceRead,
	};
}

/**
 * Validate every condition that must hold before a remote-backed pull.
 */
export async function inspectPullPreflight(
	repoRoot: GitLocation,
	expectedRemoteUrl: string,
	signal?: AbortSignal,
): Promise<PullPreflight> {
	const root = await resolveGitLocation(repoRoot, signal);
	const {status, config, prefetched} = await readPreflightInputs(root, expectedRemoteUrl, signal);
	return checkPullSource(
		root,
		expectedRemoteUrl,
		status.isClean,
		{
			branch: status.branch,
			upstream: status.upstream,
			remoteConfig: config?.remoteConfig ?? [],
			mergeConfig: config?.mergeConfig ?? [],
		},
		signal,
		undefined,
		prefetched,
	);
}

/** Read HEAD alongside the worktree and branch checks, then validate the source. */
async function inspectPullHead(root: SelectedWorktree, expectedRemoteUrl: string, signal?: AbortSignal) {
	const {status, config, prefetched} = await readPreflightInputs(root, expectedRemoteUrl, signal);
	const [preflight, head] = await drainAll([
		checkPullSource(
			root,
			expectedRemoteUrl,
			status.isClean,
			{
				branch: status.branch,
				upstream: status.upstream,
				remoteConfig: config?.remoteConfig ?? [],
				mergeConfig: config?.mergeConfig ?? [],
			},
			signal,
			undefined,
			prefetched,
		),
		status.isClean ? (status.head ? Promise.resolve(status.head) : readHead(root, signal)) : Promise.resolve(''),
	]);
	return {preflight, head};
}

/** A read-only settings view can use its own snapshot. Pull always acquires a new one. */
export async function checkPullSource(
	root: SelectedWorktree,
	expectedRemoteUrl: string,
	isClean: boolean,
	{branch, upstream, remoteConfig, mergeConfig}: Awaited<ReturnType<typeof readBranchTracking>>,
	signal?: AbortSignal,
	remotes?: readonly GitRemote[],
	prefetched?: PreflightSourceRead,
): Promise<PullPreflight> {
	signal?.throwIfAborted();

	if (!isClean) {
		throw new PullPreflightError(
			'dirty-worktree',
			'Tracked worktree changes must be committed or stashed before pulling',
		);
	}

	if (branch === undefined) {
		throw new PullPreflightError(
			'detached-head',
			'The current worktree has a detached HEAD; check out a branch before pulling',
		);
	}

	if (upstream === undefined) {
		throw new PullPreflightError('missing-upstream', `Branch ${branch} has no configured upstream`);
	}

	const remoteName = remoteConfig.at(-1);
	if (!remoteName) {
		throw new PullPreflightError('missing-upstream-remote', `Branch ${branch} has no configured upstream remote`);
	}
	if (remoteName === '.') {
		throw new PullPreflightError('local-upstream', `Branch ${branch} tracks a local branch, not a remote repository`);
	}

	// Other remotes are not used by this pull. Keep validation proportional to
	// the selected remote, retaining raw-value and insteadOf expansion checks.
	// Read its transport address alongside it, but report the remote's own errors first.
	const [urls, transport] = await Promise.allSettled([
		remotes?.filter(r => r.name === remoteName) ??
			readSelectedRemoteUrls(
				root,
				remoteName,
				prefetched?.hasInsteadOf,
				signal,
				prefetched ? (prefetched.remoteUrls.get(remoteName) ?? []) : undefined,
			),
		prefetched
			? prefetched.transport.status === 'fulfilled'
				? Promise.resolve(prefetched.transport.value)
				: Promise.reject(prefetched.transport.reason)
			: effectiveAddress(root, expectedRemoteUrl, signal),
	]);
	if (urls.status === 'rejected') throw urls.reason;
	const matching = urls.value;
	if (!matching.length) {
		throw new PullPreflightError('missing-upstream-remote', `Upstream remote ${remoteName} has no fetch URL`);
	}

	if (!matching.some(r => r.url === expectedRemoteUrl)) {
		throw new PullPreflightError('remote-url-mismatch', `Upstream remote ${remoteName} does not match remote-repo.txt`);
	}

	// Fetch interprets its repository argument again: a remote name or another
	// insteadOf rule can redirect even an already-expanded, marker-matched URL.
	if (transport.status === 'rejected') throw transport.reason;
	signal?.throwIfAborted();
	if (transport.value !== expectedRemoteUrl) {
		throw new PullPreflightError(
			'remote-url-mismatch',
			'Git would reinterpret the selected remote URL before fetching. Use an unambiguous URL (an absolute path for local repositories) and remove chained insteadOf rewrites before retrying.',
		);
	}

	if (mergeConfig.length !== 1 || !mergeConfig[0]!.startsWith('refs/heads/')) {
		throw new PullPreflightError('missing-upstream', 'Exactly one upstream branch ref is required before pulling');
	}
	return {
		mergeRef: mergeConfig[0]!,
		root: root.gitRoot,
		branch,
		upstream,
		remoteName,
		remoteUrl: expectedRemoteUrl,
	};
}

export async function readBranchTracking(root: SelectedWorktree, signal?: AbortSignal) {
	const [branch, upstream] = await drainAll([getCurrentBranch(root, signal), getUpstream(root, signal)]);
	if (!branch) return {branch, upstream, remoteConfig: [] as string[], mergeConfig: [] as string[]};
	const {remoteConfig, mergeConfig} = await readBranchConfig(root, branch, signal, false);
	return {branch, upstream, remoteConfig, mergeConfig};
}

export async function effectiveAddress(cwd: GitLocation, address: string, signal?: AbortSignal) {
	return decodePathBytes((await runGit(cwd, ['ls-remote', '--get-url', '--', address], {signal})).stdout).replace(
		/\n$/u,
		'',
	);
}

export async function fetchTrackingBranch(
	root: SelectedWorktree,
	remote: GitRemote,
	branch: string,
	signal?: AbortSignal,
) {
	const tracking = `refs/remotes/${remote.name}/${branch}`;
	const valid = await runGit(root, ['check-ref-format', 'refs/heads/' + branch], {allowExitCodes: [0, 1], signal});
	if (valid.exitCode || branch === 'HEAD' || branch.startsWith('-'))
		throw new Error('Enter a valid remote branch name.');
	const specs = await runGit(root, ['config', '--null', '--get-all', `remote.${remote.name}.fetch`], {
		allowExitCodes: [0, 1],
		signal,
	});
	const fetchSpecs = nulDelimited(specs.stdout);
	if (fetchSpecs.length !== 1 || fetchSpecs[0]!.replace(/^\+/u, '') !== `refs/heads/*:refs/remotes/${remote.name}/*`) {
		throw new Error('This remote uses custom fetch mappings. Configure its branch upstream with Git.');
	}
	const symbolic = await runGit(root, ['symbolic-ref', '--quiet', tracking], {allowExitCodes: [0, 1, 128], signal});
	if (!symbolic.exitCode) throw new Error('Choose a branch instead of a symbolic tracking reference.');
	await runGit(
		root,
		[
			'fetch',
			'--no-recurse-submodules',
			'--no-tags',
			'--refmap=',
			'--',
			remote.url,
			`refs/heads/${branch}:${tracking}`,
		],
		{signal},
	);
	return tracking;
}

/** Inspect tree records only. Git's own fast-forward can write files before the payload review. */
/** Before asking to merge, identify private files in the way of a new tracked
 * path. Git's read-tree dry run can overlook ignored files. A tracked path
 * being removed in this same update may legitimately change type. */
async function assertIncomingPathFree(
	root: string,
	relative: string,
	removed: ReadonlySet<string>,
	signal?: AbortSignal,
) {
	const target = path.join(root, fromPortablePath(relative));
	const collision = (file: string) => {
		throw new Error(
			`Git would replace an untracked file or directory at ${JSON.stringify(path.relative(root, file))}. Move it to a safe location and retry Restore. The branch is unchanged.`,
		);
	};
	let cursor = root;
	for (const part of relative.split('/')) {
		signal?.throwIfAborted();
		cursor = path.join(cursor, part);
		if (removed.has(payloadPathIdentity(cursor))) return;
		const type = await getPathType(cursor);
		if (type === 'missing') return;
		if (type !== 'directory') collision(cursor);
	}
	// Incoming file over a directory. Only paths removed by the reviewed commit
	// may be discarded. Never follow a link or inspect a child checkout.
	const directories = [target];
	for (const directory of directories) {
		signal?.throwIfAborted();
		if ((await getPathType(directory)) !== 'directory' || (await hasGitProjectBoundary(directory)))
			collision(directory);
		for (const entry of await readdir(directory, {withFileTypes: true, encoding: 'buffer'})) {
			const child = path.join(directory, decodePathBytes(entry.name));
			if (removed.has(payloadPathIdentity(child))) continue;
			if (!entry.isDirectory()) collision(child);
			directories.push(child);
		}
	}
}

async function checkIncomingProjectBoundaries(
	root: SelectedWorktree,
	incoming: string,
	registeredChildren: readonly string[],
	signal?: AbortSignal,
	checkUntracked = false,
): Promise<string[]> {
	const diff = await runGit(
		root,
		['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', `HEAD...${incoming}`, '--'],
		{signal},
	);
	const records = nulDelimited(diff.stdout);
	const childRoots = [...registeredChildren];
	const removedTrackedSymlinks = new Set<string>();
	const removed = new Set<string>();
	const changes: string[] = [];
	for (let i = 0; i < records.length; i += 2) {
		const entry = records[i]!;
		const target = path.join(root.gitRoot, fromPortablePath(records[i + 1]!));
		if (entry.startsWith(':160000 ')) childRoots.push(target);
		if (checkUntracked && entry.split(' ')[1] === '000000') removed.add(payloadPathIdentity(target));
		if (entry.startsWith(':120000 000000 ')) removedTrackedSymlinks.add(target);
	}
	const isNested = createNestedProjectMatcher(childRoots);
	const ancestorsOfChildren = new Set<string>();
	for (const child of childRoots) {
		let parent = path.dirname(child);
		while (parent !== root.gitRoot && parent !== path.dirname(parent)) {
			ancestorsOfChildren.add(payloadPathIdentity(parent));
			parent = path.dirname(parent);
		}
	}
	for (let i = 0; i < records.length; i += 2) {
		signal?.throwIfAborted();
		const [oldMode, newMode] = records[i]!.slice(1).split(' ');
		const relative = records[i + 1]!;
		const action = oldMode === '000000' ? 'Add' : newMode === '000000' ? 'Delete' : 'Modify';
		changes.push(`${action} ${JSON.stringify(relative)}`);
		const target = path.join(root.gitRoot, fromPortablePath(relative));
		// Updating the parent's gitlink changes an index entry. Ordinary files below
		// that entry still belong to the child, including a deinitialized submodule.
		const pointer = newMode === '160000' || (oldMode === '160000' && newMode === '000000');
		const scope = pointer ? path.dirname(target) : target;
		if (
			isNested(scope) ||
			(newMode !== '000000' && ancestorsOfChildren.has(payloadPathIdentity(target))) ||
			(await crossesNestedGitWorktree(root.gitRoot, scope, removedTrackedSymlinks))
		) {
			throw new Error(
				`Git update would change "${relative}" inside a nested project. The parent branch was not updated.`,
			);
		}
		if (checkUntracked && !pointer && oldMode === '000000')
			await assertIncomingPathFree(root.gitRoot, relative, removed, signal);
	}
	return changes;
}

export async function assertPullSnapshot(snapshot: PullPreflight, head: string, signal?: AbortSignal) {
	const root = {gitRoot: snapshot.root};
	const {preflight: current, head: currentHead} = await inspectPullHead(root, snapshot.remoteUrl, signal);
	if (
		current.branch !== snapshot.branch ||
		current.remoteName !== snapshot.remoteName ||
		current.upstream !== snapshot.upstream ||
		current.mergeRef !== snapshot.mergeRef ||
		currentHead !== head
	) {
		throw new Error('The branch, commit or upstream changed. Review the Git update again.');
	}
}

async function readHead(root: SelectedWorktree, signal?: AbortSignal) {
	return pathOutput(await runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'], {signal, localOnly: true}));
}

/**
 * Fetch and fast-forward separately because pull does not expose merge's
 * --no-overwrite-ignore protection. Never sacrifice private ignored payload
 * to an incoming tracked path before the workflow can inspect the new index.
 */
export async function pullFastForward(
	repoRoot: GitLocation,
	expectedRemoteUrl: string,
	signal?: AbortSignal,
	readRegisteredChildren?: () => Promise<readonly string[]>,
	review?: (update: FastForwardPreview) => Promise<void>,
	reserveUpdate?: () => Promise<AsyncDisposable>,
): Promise<PullResult> {
	const root = await resolveGitLocation(repoRoot, signal);
	const {preflight, head} = await inspectPullHead(root, expectedRemoteUrl, signal);
	const unchanged = (status: 'current' | 'ahead'): PullResult => ({
		...preflight,
		head,
		status,
		stdout: '',
		stderr: '',
	});

	// Check the actual remote, never a potentially stale remote-tracking ref.
	// A current desktop checkout needs no fetch, merge, or approval.
	let advertised: string | undefined;
	if (review) {
		const result = await runGit(
			root,
			['ls-remote', '--refs', '--exit-code', '--', expectedRemoteUrl, preflight.mergeRef],
			{signal},
		);
		const ref = pathOutput(result)
			.split('\n')
			.map(line => line.split('\t'))
			.find(([, name]) => name === preflight.mergeRef);
		advertised = ref?.[0];
		if (!advertised || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(advertised))
			throw new Error('Cannot identify the upstream commit.');
		if (advertised === head) {
			await readRegisteredChildren?.();
			await assertPullSnapshot(preflight, head, signal);
			return unchanged('current');
		}
	}

	const fetched = await runGit(
		root,
		['fetch', '--no-recurse-submodules', '--no-tags', '--refmap=', '--', expectedRemoteUrl, preflight.mergeRef],
		{signal},
	);
	signal?.throwIfAborted();
	const incoming = pathOutput(await runGit(root, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], {signal}));
	if (advertised && incoming !== advertised)
		throw new Error('The upstream commit changed during fetch. Retry Restore.');
	let local = 0;
	let remote = 0;
	// Identical commits have no distance to measure.
	if (incoming !== head) {
		const range = ['rev-list', '--left-right', '--count', `${head}...${incoming}`, '--'];
		const counts = await runGit(root, range, {signal});
		[local = NaN, remote = NaN] = pathOutput(counts).split(/\s+/u).map(Number);
		if (local && remote) {
			throw new GitCommandError(root.gitRoot, range, {...counts, exitCode: 1}, 'diverged');
		}
	}
	const children = (await readRegisteredChildren?.()) ?? [];
	await assertPullSnapshot(preflight, head, signal);
	if (!remote) return unchanged(local ? 'ahead' : 'current');
	const changes = await checkIncomingProjectBoundaries(root, incoming, children, signal, Boolean(review));
	await review?.({...preflight, head, incoming, commits: remote, changes});
	signal?.throwIfAborted();
	// Do not hold a workspace lock during network I/O or human review.
	await using _reservation = await reserveUpdate?.();
	if (review || reserveUpdate) {
		await checkIncomingProjectBoundaries(
			root,
			incoming,
			(await readRegisteredChildren?.()) ?? [],
			signal,
			Boolean(review),
		);
		await assertPullSnapshot(preflight, head, signal);
	}
	const result = await runGit(
		root,
		[
			'-c',
			'submodule.recurse=false',
			'merge',
			'--ff-only',
			'--no-overwrite-ignore',
			'--no-autostash',
			'--no-squash',
			'--',
			incoming,
		],
		{signal},
	);
	return {
		...preflight,
		head: incoming,
		status: 'updated',
		stdout: Buffer.concat([fetched.stdout, result.stdout]).toString('utf8'),
		stderr: Buffer.concat([fetched.stderr, result.stderr]).toString('utf8'),
	};
}

export async function checkoutTrackedPathMatcher(root: string, paths: ReadonlySet<string>) {
	return createTrackedPathMatcher(
		paths,
		paths.size > 0 && (await caseInsensitiveCheckout(root)),
		process.platform === 'darwin',
	);
}

/** Match exact entries and their descendants using this operation's read-only index snapshot. */
export function createTrackedPathMatcher(
	paths: ReadonlySet<string>,
	ignoreCase = process.platform === 'win32',
	precompose = false,
): (candidate: string) => boolean {
	// Git may precompose names that macOS reports in decomposed form.
	const identity = (file: string) => {
		const name = precompose ? file.normalize('NFC') : file;
		return ignoreCase ? name.toLowerCase() : name;
	};
	let indexed = paths;
	if (ignoreCase || precompose) {
		const folded = new Set<string>();
		for (const path of paths) folded.add(identity(path));
		indexed = folded;
	}
	return candidate => {
		let prefix = identity(candidate);
		for (;;) {
			if (indexed.has(prefix)) return true;
			const separator = prefix.lastIndexOf('/');
			if (separator === -1) return false;
			prefix = prefix.slice(0, separator);
		}
	};
}

/** Indexed gitlinks remain project boundaries even before submodule initialization. */
export async function getGitlinkPaths(
	repoRoot: GitLocation,
	signal?: AbortSignal,
	tracked?: Set<string>,
): Promise<string[]> {
	const {stdout: records} = await readGitIndex(repoRoot, ['ls-files', '--stage', '-z'], {signal});
	assertValidPathBytes(records);
	const paths = new Set<string>();
	// Browsing needs both sets from the same index. Boundary-only callers
	// skip ordinary paths without decoding or retaining the whole index.
	const nextMode = Buffer.from('\x00160000 ');
	const mode = nextMode.subarray(1);
	for (let offset = 0; offset < records.length;) {
		// Only 160000 has a '6' here. Avoid making a Buffer view for every
		// ordinary file in a combined boundary and membership read.
		const link = records[offset + 1] === mode[1] && records.subarray(offset, offset + mode.length).equals(mode);
		if (!tracked && !link) {
			const next = records.indexOf(nextMode, offset);
			if (next < 0) break;
			offset = next + 1;
			continue;
		}
		const end = records.indexOf(0, offset);
		const tab = records.indexOf('\t', offset);
		if (tab < 0 || tab >= end) throw new Error('Git returned an incomplete staged index record.');
		const file = records.toString('utf8', tab + 1, end);
		if (link) paths.add(file);
		tracked?.add(file);
		offset = end + 1;
	}
	return sortPayloadPaths([...paths]);
}
