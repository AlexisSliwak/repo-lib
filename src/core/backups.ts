import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {
	assertConfigOutsideRoots,
	assertConfiguredRootsExist,
	getConfigPath,
	loadConfig,
	saveConfig,
	validateConfig,
	type ConfigPathOptions,
	type RepoLibConfig,
} from './config.js';
import {RecoveryRequiredError, RepoLibError, errorMessage} from './errors.js';
import {
	assertOutsideGitAdministration,
	assertSafePath,
	copyFileAtomic,
	crossesNestedGitWorktree,
	fileState,
	getPathType,
	hasGitProjectBoundary,
	sameFileState,
	walkRegularFiles,
	type FileState,
} from './filesystem.js';
import {createTrackedPathMatcher, findGitRoot, getTrackedFileSet} from './git.js';
import {readRemoteMarker, writeRemoteMarker} from './markers.js';
import {
	decodePathBytes,
	fromPortablePath,
	isPathInside,
	PROFILE_DIRECTORY,
	REMOTE_REPO_FILE,
	rootsOverlap,
	toPortablePath,
} from './path-policy.js';
import {assertLayer, layerExclusions, libraryLayers} from './profiles.js';
import {getProjectBoundaries, projectPaths, resolveCurrentProject} from './projects.js';
import {connectionAddress} from './remote-url.js';

const manifest = 'repo-lib-backup.json';
const maxManifest = 16 * 1024 * 1024;

interface Entry {
	name: string;
	state: FileState;
}
interface Snapshot {
	config: RepoLibConfig;
	entries: Entry[];
	sources: [string, string][];
	directories: string[];
	checksum: string;
}
export interface Transfer {
	source: Snapshot;
	previous: RepoLibConfig | null;
	destination: string;
	importing: boolean;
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

function registry(config: RepoLibConfig) {
	return {
		schemaVersion: config.schemaVersion,
		projects: config.projects,
		...(config.profiles && {
			profiles: config.profiles.map(({id, project, name, active, archived}) => ({id, project, name, active, archived})),
		}),
	};
}

async function backupConfig(root: string, worktreeRoot: string) {
	await privateDirectory(root);
	const file = path.join(root, manifest);
	await assertSafePath(root, file);
	const state = await fileState(file, 'source');
	if (!state || state.size > BigInt(maxManifest))
		throw new RepoLibError('Choose a complete Repo Lib backup folder containing its manifest.');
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
	validateConfig(config);
	if (!isDeepStrictEqual(data.registry, registry(config)))
		throw new RepoLibError('Unexpected settings in the backup manifest.');
	return {config, checksum: data.checksum};
}

async function snapshot(config: RepoLibConfig, signal?: AbortSignal): Promise<Snapshot> {
	await assertConfiguredRootsExist(config);
	const {libraryRoot, worktreeRoot} = config;
	await privateDirectory(libraryRoot);
	const entries: Entry[] = [],
		sources: [string, string][] = [],
		directories: string[] = [];
	const hash = createHash('sha256').update(JSON.stringify(registry(config)));
	const recordedProjects = new Set(config.projects);
	for (const project of config.projects) {
		signal?.throwIfAborted();
		const projectPath = projectPaths(config, project);
		await assertSafePath(worktreeRoot, projectPath.worktreePath, {allowRoot: true, allowMissing: false});
		const context = await resolveCurrentProject(config, projectPath.worktreePath, findGitRoot, signal);
		if (context.relativePath !== project)
			throw new RepoLibError(`Open the matching Git checkout for “${project}” before transferring the workspace.`);
		context.nestedProjects = await getProjectBoundaries(config, project, signal, context.nestedProjects);
		const tracked = createTrackedPathMatcher(await getTrackedFileSet(context, signal));
		for (const layer of libraryLayers(config, context)) {
			await assertLayer(config, layer);
			if ((await getPathType(layer.root)) !== 'directory')
				throw new RepoLibError(
					`Storage for project “${project}” is unavailable. Check the library or choose a complete backup.`,
				);
			directories.push(path.relative(libraryRoot, layer.root));
			if (!layer.profile) {
				const url = await readRemoteMarker(layer.root);
				if (url !== undefined) sources.push([project, connectionAddress(url)]);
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
					`Cannot safely transfer “${skip.relativePath}” (${skip.reason}). Inspect the library before trying again.`,
				);
			}
			for (const file of list.files) {
				signal?.throwIfAborted();
				const local = fromPortablePath(file);
				const target = path.join(context.worktreePath, local);
				if (tracked(file))
					throw new RepoLibError(
						`Git already tracks “${file}” in “${project}”. Review tracked copies or use a matching checkout first.`,
					);
				if (await crossesNestedGitWorktree(context.worktreePath, target))
					throw new RepoLibError(`“${file}” belongs to a nested project.`);
				const source = path.join(layer.root, local);
				await assertSafePath(libraryRoot, source, {allowMissing: false});
				const state = await fileState(source, 'source');
				if (!state) throw changed();
				const name = toPortablePath(path.relative(libraryRoot, source));
				hash.update(JSON.stringify([name, state.size.toString()]));
				for await (const chunk of createReadStream(source, {signal})) hash.update(chunk);
				if (!sameFileState(state, await fileState(source, 'source'))) throw changed();
				entries.push({name, state});
			}
		}
	}
	hash.update(JSON.stringify(sources));
	return {config, entries, directories, sources, checksum: hash.digest('hex')};
}

export async function prepareTransfer(
	previous: RepoLibConfig | null,
	destination: string,
	backup?: {root: string; worktree: string},
	signal?: AbortSignal,
): Promise<Transfer> {
	const parentPath = path.dirname(destination);
	const parent = await privateDirectory(parentPath);
	if ((await getPathType(destination)) !== 'missing')
		throw new RepoLibError('Choose a new destination. Existing folders are never replaced.');
	if (previous && [previous.worktreeRoot, previous.libraryRoot].some(root => rootsOverlap(root, destination)))
		throw new RepoLibError('Choose a destination outside the current library and worktree.');
	if (
		backup &&
		(rootsOverlap(destination, backup.root) ||
			rootsOverlap(backup.root, backup.worktree) ||
			rootsOverlap(destination, backup.worktree) ||
			(previous &&
				[previous.libraryRoot, previous.worktreeRoot].some(
					root =>
						rootsOverlap(root, backup.root) || (rootsOverlap(root, backup.worktree) && root !== previous.worktreeRoot),
				)))
	)
		throw new RepoLibError('Keep the backup, worktree and libraries separate.');
	const incoming = backup ? await backupConfig(backup.root, backup.worktree) : undefined;
	const config = incoming?.config ?? previous;
	if (!config) throw new RepoLibError('Set up a library before exporting.');
	const source = await snapshot(config, signal);
	if (!isDeepStrictEqual(parent, await privateDirectory(parentPath))) throw changed();
	if (incoming && incoming.checksum !== source.checksum)
		throw new RepoLibError('The backup checksum does not match. Use an intact copy and a matching checkout.');
	return {source, previous, destination, importing: !!backup, parent};
}

function ensureSame(before: Transfer, after: Transfer) {
	if (
		!isDeepStrictEqual(before.parent, after.parent) ||
		before.source.checksum !== after.source.checksum ||
		before.source.entries.some((entry, i) => !sameFileState(entry.state, after.source.entries[i]?.state ?? null))
	)
		throw changed();
}

export async function applyTransfer(
	plan: Transfer,
	options: ConfigPathOptions,
	signal?: AbortSignal,
	copied?: (done: number) => void,
) {
	const {previous, destination, importing, source} = plan;
	const {config, entries, sources} = source;
	const configPath = getConfigPath(options);
	const next = {...config, libraryRoot: path.join(destination, 'library')};
	await assertSafePath(path.dirname(configPath), configPath);
	if (
		isPathInside(destination, configPath) ||
		(importing && isPathInside(path.dirname(config.libraryRoot), configPath))
	)
		throw new RepoLibError('Keep the configuration outside the transfer folders.');
	await assertConfigOutsideRoots(next, options);
	if (previous && !isDeepStrictEqual(await loadConfig(options), previous)) throw changed();
	if (!previous && (await getPathType(configPath)) !== 'missing') throw changed();
	const backup = importing ? {root: path.dirname(config.libraryRoot), worktree: config.worktreeRoot} : undefined;
	ensureSame(plan, await prepareTransfer(previous, destination, backup, signal));
	signal?.throwIfAborted();
	const metadata = importing
		? ''
		: JSON.stringify({format: 'repo-lib-1', registry: registry(config), checksum: source.checksum}, null, 2);
	if (Buffer.byteLength(metadata) > maxManifest)
		throw new RepoLibError('Project registry is too large for this backup format.');
	await mkdir(destination, {mode: 0o700});
	try {
		const created = await privateDirectory(destination);
		if (!isDeepStrictEqual(plan.parent, await privateDirectory(path.dirname(destination)))) throw changed();
		await mkdir(next.libraryRoot, {mode: 0o700});
		for (const relative of source.directories) {
			signal?.throwIfAborted();
			const directory = path.join(next.libraryRoot, relative);
			await assertSafePath(next.libraryRoot, directory, {allowRoot: true});
			await mkdir(directory, {recursive: true, mode: 0o700});
		}
		for (const [project, url] of sources) {
			signal?.throwIfAborted();
			await writeRemoteMarker(projectPaths(next, project).libraryPath, url, {exclusive: true});
		}
		for (const [index, {name, state}] of entries.entries()) {
			signal?.throwIfAborted();
			const local = fromPortablePath(name);
			await copyFileAtomic(
				path.join(config.libraryRoot, local),
				path.join(next.libraryRoot, local),
				next.libraryRoot,
				{source: state, destination: null},
				config.libraryRoot,
			);
			copied?.(index + 1);
		}
		// Re-read Git ownership and both copies after all transfers. No workspace
		// becomes active, and no backup is declared complete, until they agree.
		if (
			(await snapshot(next, signal)).checksum !== source.checksum ||
			(await snapshot(config, signal)).checksum !== source.checksum
		)
			throw changed();
		if (previous && !isDeepStrictEqual(await loadConfig(options), previous)) throw changed();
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
			await saveConfig(next, options, previous);
		} else {
			await writeFile(path.join(destination, manifest), metadata, {flag: 'wx', mode: 0o600});
		}
	} catch (error) {
		// A different process could have written new data into this directory.
		// A partial transfer has no usable manifest or active configuration.
		throw new RecoveryRequiredError(
			`${errorMessage(error)} Transfer incomplete. Inspect this private folder before removing it:\n${destination}`,
			signal?.aborted ? 130 : 1,
			{cause: error},
		);
	}
}
