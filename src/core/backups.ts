import {createHash} from 'node:crypto';
import {vaultFiles} from './vault-context.js';
import {libraryMkdir, libraryRead} from './vault-io.js';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {AtomicCleanupError} from './atomic-file.js';
import {drainAll, mapConcurrent} from './concurrency.js';
import {
	activeConfig,
	assertCanonicalConfig,
	assertConfigOutsideRoots,
	assertConfiguredRootsExist,
	assertWorkspaceIsolation,
	ConfigError,
	getConfigPath,
	loadConfigFile,
	protectedWorkspaceRoots,
	projectBoundaries,
	saveConfig,
	saveWorkspaceRegistry,
	validateConfig,
	validateWorkspaceRegistry,
	withWorkspace,
	workspaceRoots,
	type ConfigFile,
	type ConfigPathOptions,
	type RepoLibConfig,
} from './config.js';
import {RecoveryRequiredError, RepoLibError} from './errors.js';
import {
	assertOutsideGitAdministration,
	assertSafePath,
	concurrentChecks,
	copyFileAtomic,
	fileState,
	getPathType,
	hasGitProjectBoundary,
	maxReviewBytes,
	payloadInspector,
	readCapturedBytes,
	sameFileState,
	walkRegularFiles,
	type FileState,
} from './filesystem.js';
import {checkoutTrackedPathMatcher, findGitRoot, GitRepositoryNotFoundError} from './git.js';
import {readRemoteMarker, writeRemoteMarker} from './markers.js';
import {
	decodePathBytes,
	fromPortablePath,
	isPathInside,
	payloadPathIdentity,
	PROFILE_DIRECTORY,
	REMOTE_REPO_FILE,
	rootsOverlap,
	toPortablePath,
} from './path-policy.js';
import {assertLayer, layerExclusions, libraryLayers, SHARED} from './profiles.js';
import {getProjectBoundaries, projectPaths, resolveCurrentProject, ProjectError} from './projects.js';
import {connectionAddress} from './remote-url.js';

const manifest = 'repo-lib-backup.json';
const maxManifest = 16 * 1024 * 1024;

// Never let a project or a local restore path add lines or change text direction in a review.
export const transferText = (value: string) =>
	value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => '\\u{' + char.codePointAt(0)!.toString(16) + '}');

interface Entry {
	name: string;
	sourceName?: string;
	project: string;
	file: string;
	scope: string;
	state: FileState;
}
const scopeTotals = () => ({profiles: 0, files: 0, bytes: 0n});
type ScanProgress = (project: number, projects: number, files: number, bytes: bigint) => void;
interface Snapshot {
	config: RepoLibConfig;
	entries: Entry[];
	sources: [string, string][];
	directories: string[];
	bytes: bigint;
	projects: {name: string; files: number; bytes: bigint; selected?: string}[];
	scopes: Record<'shared' | 'active' | 'inactive' | 'archived', ReturnType<typeof scopeTotals>>;
	checksum: string;
}
export interface Transfer {
	source: Snapshot;
	previous: ConfigFile | null;
	destination: string;
	importing: boolean;
	addAs?: string;
	parent: {dev: bigint; ino: bigint};
}
const changed = () => new RepoLibError('The workspace, project index or backup changed. Start a fresh review.');
async function privateDirectory(root: string) {
	await assertSafePath(root, root, {allowRoot: true, allowMissing: false});
	await assertOutsideGitAdministration(root, true);
	if (await hasGitProjectBoundary(root)) throw new RepoLibError('Choose a private folder outside every Git checkout.');
	const value = await lstat(root, {bigint: true});
	if (!value.isDirectory()) throw changed();
	return {dev: value.dev, ino: value.ino};
}

export function registry(config: RepoLibConfig): Pick<RepoLibConfig, 'schemaVersion' | 'projects' | 'profiles'> {
	const excluded = new Set(config.archivedProjects?.map(payloadPathIdentity));
	const profiles = config.profiles?.filter(profile => !excluded.has(payloadPathIdentity(profile.project)));
	return {
		schemaVersion: profiles?.length ? 2 : 1,
		projects: config.projects,
		...(profiles?.length && {
			profiles: profiles.map(({id, project, name, active, archived}) => ({id, project, name, active, archived})),
		}),
	};
}

async function backupConfig(root: string, worktreeRoot: string) {
	await privateDirectory(root);
	const file = path.join(root, manifest);
	await assertSafePath(root, file);
	const state = await fileState(file, 'source');
	if (!state)
		throw new RepoLibError(`Choose the dated backup folder containing both ${manifest} and the library folder.`);
	if (state.size > BigInt(maxManifest))
		throw new RepoLibError('The backup manifest is too large for this format. Choose another copy.');
	let data: unknown;
	try {
		data = JSON.parse(decodePathBytes(await readFile(file)));
	} catch {
		throw new RepoLibError('The backup manifest is damaged. Choose another copy.');
	}
	if (
		!data ||
		typeof data !== 'object' ||
		!('format' in data) ||
		data.format !== 'repo-lib-1' ||
		!('registry' in data) ||
		!data.registry ||
		typeof data.registry !== 'object' ||
		!('checksum' in data) ||
		typeof data.checksum !== 'string' ||
		!/^[a-f0-9]{64}$/u.test(data.checksum)
	)
		throw new RepoLibError('This backup format is invalid or unsupported. Choose another copy.');
	// Never use roots supplied by a backup. Resolve all payload paths from an
	// independent filesystem walk, never from a list of filenames in the manifest.
	const config = {...data.registry, worktreeRoot, libraryRoot: path.join(root, 'library')};
	try {
		validateConfig(config);
	} catch {
		// A malformed registry can place arbitrary private text in validation errors.
		throw new RepoLibError('The backup project or profile list is invalid or unsupported. Choose another copy.');
	}
	if (!isDeepStrictEqual(data.registry, registry(config)))
		throw new RepoLibError('Unexpected settings in the backup manifest.');
	return {config, checksum: data.checksum};
}

async function matchingCheckout(config: RepoLibConfig, project: string, signal?: AbortSignal) {
	const {worktreePath} = projectPaths(config, project);
	const advice = `Check out the matching Git project at “${transferText(worktreePath)}” and retry the transfer.`;
	try {
		await assertSafePath(config.worktreeRoot, worktreePath, {allowRoot: true, allowMissing: false});
		const context = await resolveCurrentProject(config, worktreePath, findGitRoot, signal);
		if (context.relativePath === project) return context;
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof RepoLibError)
			throw new RepoLibError(`${transferText(error.message)} ${advice}`, 1, {cause: error});
		if (!(error instanceof GitRepositoryNotFoundError || error instanceof ProjectError)) throw error;
	}
	throw new RepoLibError(advice);
}

// A moved checkout supplies the Git index for the old mirror. Hash the destination
// names so that a fresh walk can verify the copy before changing the registration.
export async function snapshot(
	config: RepoLibConfig,
	signal?: AbortSignal,
	scan?: ScanProgress,
	movedFrom?: {config: RepoLibConfig; project: string},
): Promise<Snapshot> {
	signal?.throwIfAborted();
	await assertConfiguredRootsExist(config);
	const {libraryRoot} = config;
	const entries: Entry[] = [],
		sources: [string, string][] = [],
		directories: string[] = [];
	const hash = createHash('sha256').update(JSON.stringify(registry(config)));
	const recordedProjects = new Set(projectBoundaries(config));
	const projects: Snapshot['projects'] = [];
	const scopes = {shared: scopeTotals(), active: scopeTotals(), inactive: scopeTotals(), archived: scopeTotals()};
	let totalBytes = 0n;
	if (!config.projects.length) scan?.(0, 0, 0, 0n);
	for (const project of config.projects) {
		const startFiles = entries.length;
		const startBytes = totalBytes;
		const progress = (partial = 0n) =>
			scan?.(projects.length + 1, config.projects.length, entries.length, totalBytes + partial);
		progress();
		signal?.throwIfAborted();
		const context = await matchingCheckout(config, project, signal);
		const index = new Set<string>();
		context.nestedProjects = await getProjectBoundaries(config, project, signal, context.nestedProjects, index);
		const tracked = await checkoutTrackedPathMatcher(context.worktreePath, index);
		const layers = libraryLayers(config, context);
		const originals =
			movedFrom && libraryLayers(movedFrom.config, {...context, ...projectPaths(movedFrom.config, movedFrom.project)});
		if (
			originals &&
			(config.projects.length !== 1 ||
				movedFrom.config.libraryRoot !== libraryRoot ||
				originals.length !== layers.length)
		)
			throw changed();
		const inspect = payloadInspector();
		for (const [layerIndex, destination] of layers.entries()) {
			const layer = originals?.[layerIndex] ?? destination;
			signal?.throwIfAborted();
			const initialBytes = totalBytes;
			const {profile} = layer;
			const status = !profile ? 'shared' : profile.active ? 'active' : profile.archived ? 'archived' : 'inactive';
			const scope = profile ? `${status} profile “${profile.name}”` : SHARED;
			await assertLayer(config, layer);
			if ((await getPathType(layer.root)) !== 'directory')
				throw new RepoLibError(
					`Storage for project “${transferText(project)}” is unavailable. Check the library or choose a complete backup.`,
				);
			directories.push(path.relative(libraryRoot, destination.root));
			if (!profile) {
				try {
					const url = await readRemoteMarker(layer.root);
					if (url !== undefined) sources.push([project, connectionAddress(url)]);
				} catch (error) {
					if (!(error instanceof RepoLibError)) throw error;
					throw new RepoLibError(
						`Check the restore address for “${transferText(project)}”. ${transferText(error.message)}`,
						1,
						{cause: error},
					);
				}
			}
			const excludedRoots = layerExclusions(context, layer.root);
			const list = await walkRegularFiles(layer.root, {excludedRoots, mirrorRoot: context.worktreePath}, signal);
			for (const skip of list.skipped) {
				if (
					!layer.profile &&
					skip.reason === 'reserved' &&
					(skip.relativePath === REMOTE_REPO_FILE ||
						(layer.root === libraryRoot && skip.relativePath === PROFILE_DIRECTORY))
				)
					continue;
				const nested = path.join(layer.root, fromPortablePath(skip.relativePath));
				if (
					!layer.profile &&
					skip.reason === 'nested-project' &&
					context.nestedProjects.some(child => child.libraryPath === nested && recordedProjects.has(child.relativePath))
				)
					continue;
				throw new RepoLibError(
					`Cannot safely transfer “${transferText(skip.relativePath)}” in “${transferText(project)}” (${scope}, ${skip.reason}). Inspect the library before trying again.`,
				);
			}
			const read = async (file: string) => {
				if (tracked(file))
					throw new RepoLibError(
						`Git already tracks “${transferText(file)}” in “${transferText(project)}” (${scope}). Review tracked copies or use a matching checkout first.`,
					);
				const source = path.join(layer.root, fromPortablePath(file));
				const [worktree, state] = await drainAll([inspect(context.worktreePath, file), inspect(layer.root, file)]);
				if (worktree === 'nested-project')
					throw new RepoLibError(`“${transferText(file)}” belongs to a nested project.`);
				if (typeof state === 'string') throw changed();
				const name = toPortablePath(path.relative(libraryRoot, path.join(destination.root, fromPortablePath(file))));
				const bytes = state.size <= maxReviewBytes ? await readCapturedBytes(source, state, signal) : undefined;
				if (bytes && !vaultFiles(source) && !sameFileState(state, await fileState(source, 'source'))) throw changed();
				return {file, name, source, state, bytes};
			};
			// Keep the original checksum order with a bounded sliding window of at
			// most 16 small-file buffers so stragglers never stall in-flight sharing.
			const window = 16;
			type ReadOutcome = {ok: true; value: Awaited<ReturnType<typeof read>>} | {ok: false; error: unknown};
			const pending = new Map<number, Promise<ReadOutcome>>();
			let scheduled = 0;
			const launch = () => {
				while (scheduled < list.files.length && pending.size < window) {
					const index = scheduled++;
					pending.set(
						index,
						read(list.files[index]!).then(
							value => ({ok: true as const, value}),
							error => ({ok: false as const, error}),
						),
					);
				}
			};
			try {
				for (let index = 0; index < list.files.length; index++) {
					signal?.throwIfAborted();
					launch();
					const result = await pending.get(index)!;
					pending.delete(index);
					if (!result.ok) throw result.error;
					launch();
					const {file, name, source, state, bytes} = result.value;
					hash.update(JSON.stringify([name, state.size.toString()]));
					if (bytes) hash.update(bytes);
					else {
						await assertSafePath(libraryRoot, source, {allowMissing: false, rejectNested: true});
						if (!vaultFiles(source) && !sameFileState(state, await fileState(source, 'source'))) throw changed();
						let readBytes = 0n;
						for await (const chunk of libraryRead(source, signal, state)) {
							hash.update(chunk);
							if (scan) {
								readBytes += BigInt(chunk.length);
								progress(readBytes);
							}
						}
						if (!vaultFiles(source) && !sameFileState(state, await fileState(source, 'source'))) throw changed();
					}
					entries.push({
						name,
						state,
						project,
						file,
						scope,
						...(movedFrom && {sourceName: toPortablePath(path.relative(libraryRoot, source))}),
					});
					totalBytes += state.size;
					if ((index + 1) % window === 0 || index === list.files.length - 1) progress();
				}
			} finally {
				if (pending.size) await Promise.all(pending.values());
			}
			const totals = scopes[status];
			if (profile) totals.profiles++;
			totals.files += list.files.length;
			totals.bytes += totalBytes - initialBytes;
		}
		projects.push({
			name: project,
			files: entries.length - startFiles,
			bytes: totalBytes - startBytes,
			...(layers.length > 1 && {selected: layers.find(layer => layer.profile?.active)?.profile?.name ?? SHARED}),
		});
	}
	hash.update(JSON.stringify(sources));
	return {config, entries, directories, sources, projects, scopes, bytes: totalBytes, checksum: hash.digest('hex')};
}

// An inactive library can be redirected without changing the registry. Resolve
// current locations again at each review and before publishing the result.
async function checkTransferLocations(
	previous: ConfigFile | null,
	destination: string,
	backup?: {root: string; worktree: string},
	addAs?: string,
	options?: ConfigPathOptions,
) {
	const current = previous && activeConfig(previous);
	let roots: string[] = [];
	if (previous && current) {
		// On import the old active pair may be offline and is not the source
		// of the snapshot. Protect its actual locations separately as well.
		const [active, aliases] = await drainAll([
			protectedWorkspaceRoots(current),
			assertWorkspaceIsolation(previous, options),
		]);
		roots = 'workspaces' in previous ? [...new Set(workspaceRoots(previous).concat(active, aliases))] : active;
	}
	if (roots.some(root => rootsOverlap(root, destination)))
		throw new RepoLibError('Choose a destination outside every saved library and worktree.');
	if (
		backup &&
		(rootsOverlap(destination, backup.root) ||
			rootsOverlap(backup.root, backup.worktree) ||
			rootsOverlap(destination, backup.worktree) ||
			roots.some(
				root =>
					rootsOverlap(root, backup.root) ||
					(rootsOverlap(root, backup.worktree) && (addAs !== undefined || root !== current?.worktreeRoot)),
			))
	)
		throw new RepoLibError('Keep the backup, worktree and libraries separate.');
	return current;
}

export async function prepareTransfer(
	previous: ConfigFile | null,
	destination: string,
	backup?: {root: string; worktree: string},
	signal?: AbortSignal,
	addAs?: string,
	review?: {paths: ConfigPathOptions; scan?: ScanProgress | undefined},
): Promise<Transfer> {
	if (!backup && previous && activeConfig(previous).vault)
		throw new RepoLibError('Use vault backup for an encrypted workspace.');
	const parentPath = path.dirname(destination);
	const parent = await privateDirectory(parentPath);
	if ((await getPathType(destination)) !== 'missing')
		throw new RepoLibError('Choose a new destination. Existing folders are never replaced.');
	const current = await checkTransferLocations(previous, destination, backup, addAs, review?.paths);
	const incoming = backup ? await backupConfig(backup.root, backup.worktree) : undefined;
	const config = incoming?.config ?? current;
	if (!config) throw new RepoLibError('Set up a library before exporting.');
	if (addAs !== undefined) {
		if (!incoming || !previous) throw changed();
		validateWorkspaceRegistry(withWorkspace(previous, addAs, config));
	}
	await assertCanonicalConfig(config);
	const source = await snapshot(config, signal, review?.scan);
	signal?.throwIfAborted();
	if (!isDeepStrictEqual(parent, await privateDirectory(parentPath))) throw changed();
	if (incoming && incoming.checksum !== source.checksum)
		throw new RepoLibError('The backup checksum does not match. Use an intact copy and a matching checkout.');
	return {source, previous, destination, importing: !!backup, parent, ...(addAs && {addAs})};
}

// Reading can change native access times. Compare the reviewed bytes,
// stable identities and owners, never incidental fields on fs.Stats.
export function sameSnapshot(before: Snapshot, after: Snapshot) {
	return (
		before.checksum === after.checksum &&
		before.entries.length === after.entries.length &&
		before.entries.every(
			(entry, i) =>
				entry.name === after.entries[i]?.name && sameFileState(entry.state, after.entries[i]?.state ?? null),
		)
	);
}
function ensureSame(before: Transfer, after: Transfer) {
	if (!isDeepStrictEqual(before.parent, after.parent) || !sameSnapshot(before.source, after.source)) throw changed();
}

function recoveryAdvice(error: unknown, cancelled: boolean) {
	const cause = error instanceof Error ? error.cause : undefined;
	const cleanup = error instanceof AtomicCleanupError ? error : cause instanceof AtomicCleanupError ? cause : undefined;
	if (cleanup) return `Cleanup failed. Check for private data at “${transferText(cleanup.temporaryPath)}”.`;
	if (cancelled) return 'Transfer cancelled.';
	if (error instanceof RepoLibError) return transferText(error.message);
	for (const failure of [error, cause]) {
		if (!(failure instanceof Error) || !('code' in failure)) continue;
		if (failure.code === 'ENOSPC' || failure.code === 'EDQUOT')
			return 'Storage is full. Free some space or choose another private destination.';
		if (failure.code === 'EACCES' || failure.code === 'EPERM' || failure.code === 'EROFS')
			return 'Check folder permissions, close apps using the files and choose a writable destination.';
	}
	if (error instanceof ConfigError)
		return 'Check the workspace configuration and make sure the saved folders are still separate.';
	return 'Check the private folders, Git checkouts and available space.';
}

export async function copySnapshot(
	source: Snapshot,
	next: RepoLibConfig,
	signal?: AbortSignal,
	copied?: (done: number, bytes: bigint) => void,
	staging?: (done: number, bytes: bigint) => void,
) {
	const {config, entries, sources} = source;
	for (const relative of source.directories) {
		signal?.throwIfAborted();
		const directory = path.join(next.libraryRoot, relative);
		await assertSafePath(next.libraryRoot, directory, {allowRoot: true});
		await libraryMkdir(directory, {recursive: true, mode: 0o700});
	}
	await mapConcurrent(
		sources,
		8,
		([project, url]) => writeRemoteMarker(projectPaths(next, project).libraryPath, url, {exclusive: true}),
		signal,
	);
	// The destination is new and private. Drain in-flight copies before
	// reporting an interruption. Never publish a partial transfer.
	let done = 0;
	let bytes = 0n;
	const completed = copied || staging ? new Uint8Array(entries.length) : undefined;
	const checks = concurrentChecks();
	const concurrency = vaultFiles(next.libraryRoot) || vaultFiles(config.libraryRoot) ? 24 : 16;
	await mapConcurrent(
		entries,
		concurrency,
		async ({name, state, sourceName}, index) => {
			const local = fromPortablePath(name);
			let partial = 0n;
			const onEncryptedChunk = (length: number) => {
				partial += BigInt(length);
				// Include only the first unfinished file so parallel copies cannot
				// move the reported byte count backwards or finish a file early.
				if (index === done && partial < state.size) staging?.(done, bytes + partial);
			};
			await copyFileAtomic(
				path.join(config.libraryRoot, sourceName ? fromPortablePath(sourceName) : local),
				path.join(next.libraryRoot, local),
				next.libraryRoot,
				{source: state, destination: null},
				config.libraryRoot,
				{checks, signal, ...(staging && {onEncryptedChunk})},
			);
			signal?.throwIfAborted();
			if (!completed) return;
			// Report a complete prefix in review order. Each callback can cancel synchronously.
			completed[index] = 1;
			while (completed[done]) {
				signal?.throwIfAborted();
				bytes += entries[done]!.state.size;
				done++;
				copied?.(done, bytes);
			}
		},
		signal,
	);
}
export async function applyTransfer(
	plan: Transfer,
	options: ConfigPathOptions,
	signal?: AbortSignal,
	copied?: (done: number, bytes: bigint) => void,
	progress?: {
		recheck: ScanProgress;
		startCopy(): void;
		verifyCopy: ScanProgress;
		verifySource: ScanProgress;
		finish(): void;
	},
) {
	const {previous, destination, importing, source} = plan;
	if (source.config.vault || (!importing && previous && activeConfig(previous).vault))
		throw new RepoLibError('Use vault backup for an encrypted workspace.');
	const {config} = source;
	const configPath = getConfigPath(options);
	const next = {...config, libraryRoot: path.join(destination, 'library')};
	await assertSafePath(path.dirname(configPath), configPath);
	if (
		isPathInside(destination, configPath) ||
		(importing && isPathInside(path.dirname(config.libraryRoot), configPath))
	)
		throw new RepoLibError('Keep the configuration outside the transfer folders.');
	await assertConfigOutsideRoots(next, options);
	const backup = importing ? {root: path.dirname(config.libraryRoot), worktree: config.worktreeRoot} : undefined;
	const checkConfig = async () => {
		if (
			previous
				? !isDeepStrictEqual(await loadConfigFile(options), previous)
				: (await getPathType(configPath)) !== 'missing'
		)
			throw changed();
	};
	// A disconnected drive can reconnect during either long scan. Check the
	// current root locations again just before creating or publishing files.
	const beforeWrite = async () => {
		signal?.throwIfAborted();
		await checkConfig();
		if (!previous) return;
		await checkTransferLocations(previous, destination, backup, plan.addAs, options);
		// Replacing the active pair removes it from the new registry. Check it
		// separately even if both old roots now resolve to the same directory.
		await assertCanonicalConfig(activeConfig(previous));
	};
	await checkConfig();
	ensureSame(
		plan,
		await prepareTransfer(previous, destination, backup, signal, plan.addAs, {paths: options, scan: progress?.recheck}),
	);
	signal?.throwIfAborted();
	const metadata = importing
		? ''
		: JSON.stringify({format: 'repo-lib-1', registry: registry(config), checksum: source.checksum}, null, 2);
	if (Buffer.byteLength(metadata) > maxManifest)
		throw new RepoLibError('Project registry is too large for this backup format.');
	progress?.startCopy();
	await beforeWrite();
	if (!isDeepStrictEqual(plan.parent, await privateDirectory(path.dirname(destination)))) throw changed();
	signal?.throwIfAborted();
	await mkdir(destination, {mode: 0o700});
	try {
		const created = await privateDirectory(destination);
		if (!isDeepStrictEqual(plan.parent, await privateDirectory(path.dirname(destination)))) throw changed();
		await mkdir(next.libraryRoot, {mode: 0o700});
		await copySnapshot(source, next, signal, copied);
		// Re-read Git ownership and both copies after all transfers. No workspace
		// becomes active, and no backup is declared complete, until they agree.
		const verified = await drainAll([
			snapshot(next, signal, progress?.verifyCopy),
			snapshot(config, signal, progress?.verifySource),
		]);
		if (verified.some(copy => copy.checksum !== source.checksum)) throw changed();
		signal?.throwIfAborted();
		progress?.finish();
		await beforeWrite();
		if (!isDeepStrictEqual(created, await privateDirectory(destination))) throw changed();
		signal?.throwIfAborted();
		if (importing) {
			if (previous) {
				const state = await fileState(configPath, 'source');
				if (!state) throw changed();
				await copyFileAtomic(
					configPath,
					path.join(destination, 'previous-config.json'),
					destination,
					{source: state, destination: null},
					path.dirname(configPath),
				);
			}
			signal?.throwIfAborted();
			if (plan.addAs && previous)
				await saveWorkspaceRegistry(withWorkspace(previous, plan.addAs, next), options, previous);
			else await saveConfig(next, options, previous);
		} else {
			await writeFile(path.join(destination, manifest), metadata, {flag: 'wx', mode: 0o600});
		}
	} catch (error) {
		// A different process could have written new data into this directory.
		// A partial transfer has no usable manifest or active configuration.
		const advice = importing
			? 'The new library was not activated. Retry from the original backup.'
			: 'Do not use it as a backup. Start a new export.';
		throw new RecoveryRequiredError(
			`${recoveryAdvice(error, !!signal?.aborted)}\nIncomplete transfer · ${transferText(destination)}\nThis folder may contain plaintext files. Keep it private and inspect it before removing anything.\n${advice}`,
			signal?.aborted ? 130 : 1,
			{cause: error},
		);
	}
}
