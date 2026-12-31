import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {canonicalizePath, normalizeProjectRelativePath, projectBoundaries, type RepoLibConfig} from './config.js';
import {findGitRoot, getGitlinkPaths} from './git.js';
import {assertSafePath, assertSameNativePathIdentity, canonicalMissingPath} from './filesystem.js';
import {vaultFiles} from './vault-context.js';
import {errorMessage} from './errors.js';
import {
	decodePathBytes,
	fromPortablePath,
	isPathInside,
	pathCrossesNestedProject,
	payloadPathIdentity,
} from './path-policy.js';

export interface ProjectPaths {
	relativePath: string;
	worktreePath: string;
	libraryPath: string;
}

export interface ProjectContext extends ProjectPaths {
	gitRoot: string;
	nestedProjects: ProjectPaths[];
}

export type GitRootResolver = (startPath: string, signal?: AbortSignal) => Promise<string>;

export class ProjectError extends Error {
	readonly code: 'PROJECT_NOT_REGISTERED' | 'PROJECT_OUTSIDE_WORKTREE' | 'PROJECT_PATH_INVALID';

	constructor(message: string, code: ProjectError['code'], options?: ErrorOptions) {
		super(message, options);
		this.name = 'ProjectError';
		this.code = code;
	}
}

export function toNativeProjectPath(relativePath: string): string {
	const normalized = normalizeProjectRelativePath(relativePath);
	return normalized === '.' ? '' : normalized.split('/').join(path.sep);
}

export function projectPaths(config: RepoLibConfig, relativePath: string): ProjectPaths {
	const normalized = normalizeProjectRelativePath(relativePath);
	const nativeRelative = fromPortablePath(normalized);
	const worktreePath = path.resolve(config.worktreeRoot, nativeRelative);
	const libraryPath = path.resolve(config.libraryRoot, nativeRelative);

	if (!isPathInside(config.worktreeRoot, worktreePath) || !isPathInside(config.libraryRoot, libraryPath)) {
		throw new ProjectError(`Project path "${relativePath}" leaves the configured roots.`, 'PROJECT_PATH_INVALID');
	}

	return {relativePath: normalized, worktreePath, libraryPath};
}

export function relativeProjectPath(config: RepoLibConfig, absoluteGitRoot: string): string {
	const resolvedRoot = path.resolve(absoluteGitRoot);
	if (!isPathInside(config.worktreeRoot, resolvedRoot)) {
		throw new ProjectError(
			`Git root "${absoluteGitRoot}" is outside the configured worktree "${config.worktreeRoot}". Run "repo-lib workspace list" to check the active workspace.`,
			'PROJECT_OUTSIDE_WORKTREE',
		);
	}

	const relative = path.relative(config.worktreeRoot, resolvedRoot);
	const normalized = normalizeProjectRelativePath(relative === '' ? '.' : relative.split(path.sep).join('/'));
	// Portable configuration accepts backslashes as separators, while POSIX
	// filenames can contain them literally. Never let normalization change identity.
	if (path.relative(resolvedRoot, path.resolve(config.worktreeRoot, toNativeProjectPath(normalized))) !== '') {
		throw new ProjectError(
			`Project path "${relative}" cannot be represented in portable configuration without changing its identity.`,
			'PROJECT_PATH_INVALID',
		);
	}
	return normalized;
}

export function isArchivedProject(config: RepoLibConfig, relativePath: string) {
	const identity = payloadPathIdentity(normalizeProjectRelativePath(relativePath));
	return !!config.archivedProjects?.some(candidate => payloadPathIdentity(candidate) === identity);
}

export function isRegisteredProject(config: RepoLibConfig, relativePath: string): boolean {
	const identity = payloadPathIdentity(normalizeProjectRelativePath(relativePath));
	return config.projects.some(candidate => payloadPathIdentity(normalizeProjectRelativePath(candidate)) === identity);
}

/** Registration aliases must preserve native identity in both mapped spaces. */
export async function assertRegisteredProjectIdentity(config: RepoLibConfig, relativePath: string): Promise<void> {
	if (process.platform !== 'win32') return;
	const normalized = normalizeProjectRelativePath(relativePath);
	const identity = payloadPathIdentity(normalized);
	for (const candidate of projectBoundaries(config)) {
		const registered = normalizeProjectRelativePath(candidate);
		if (registered !== normalized && payloadPathIdentity(registered) === identity) {
			// Worktree and library can have different case-sensitivity settings.
			// A genuine source alias alone does not establish one shared mirror.
			for (const [space, root] of [
				['worktree', config.worktreeRoot],
				['library', config.libraryRoot],
			] as const) {
				try {
					await assertSameNativePathIdentity(
						path.join(root, fromPortablePath(registered)),
						path.join(root, fromPortablePath(normalized)),
					);
				} catch (error) {
					throw new ProjectError(
						`Project "${normalized}" cannot safely share registration "${registered}": ${errorMessage(error)} Check the ${space} directory casing and correct the registration before syncing.`,
						'PROJECT_PATH_INVALID',
						{cause: error},
					);
				}
			}
		}
	}
}

export function getRegisteredProject(config: RepoLibConfig, relativePath: string): ProjectPaths {
	const normalized = normalizeProjectRelativePath(relativePath);
	if (isArchivedProject(config, normalized)) {
		throw new ProjectError(
			'This project is archived. Use "repo-lib project unarchive" before syncing.',
			'PROJECT_NOT_REGISTERED',
		);
	}
	if (!isRegisteredProject(config, normalized)) {
		throw new ProjectError(
			`Project "${normalized}" is not registered. Run "repo-lib add", "repo-lib push", or "repo-lib pull" to register it.`,
			'PROJECT_NOT_REGISTERED',
		);
	}
	return projectPaths(config, normalized);
}

export function getNestedProjects(config: RepoLibConfig, project: string | ProjectPaths): ProjectPaths[] {
	const relativePath = typeof project === 'string' ? normalizeProjectRelativePath(project) : project.relativePath;
	const current = projectPaths(config, relativePath);
	const identity = payloadPathIdentity(current.relativePath);
	const prefix = `${identity}/`;
	const nested: ProjectPaths[] = [];

	// Validate every candidate, but only map roots for actual descendants. Most
	// registries contain unrelated projects whose absolute paths are never used.
	for (const candidate of projectBoundaries(config)) {
		const normalized = normalizeProjectRelativePath(candidate);
		const candidateIdentity = payloadPathIdentity(normalized);
		if (identity === '.' ? candidateIdentity !== '.' : candidateIdentity.startsWith(prefix)) {
			nested.push(projectPaths(config, normalized));
		}
	}
	return nested.sort((first, second) => first.relativePath.localeCompare(second.relativePath));
}

/** Include uninitialized submodules as well as explicitly registered child projects. */
export async function getProjectBoundaries(
	config: RepoLibConfig,
	relativePath: string,
	signal?: AbortSignal,
	registeredChildren?: readonly ProjectPaths[],
	tracked?: Set<string>,
): Promise<ProjectPaths[]> {
	const current = projectPaths(config, relativePath);
	const indexed = await getGitlinkPaths({gitRoot: current.worktreePath}, signal, tracked);
	const boundaries = new Map(
		(registeredChildren ?? getNestedProjects(config, relativePath)).map(project => [project.relativePath, project]),
	);
	for (const file of indexed) {
		// Git paths are native identities, not user-entered portable configuration.
		// Apply the same lossless mapping check used for the active project root.
		const identity = relativeProjectPath(config, path.join(current.worktreePath, fromPortablePath(file)));
		const project = projectPaths(config, identity);
		boundaries.set(project.relativePath, project);
	}
	return [...boundaries.values()];
}

export function getNestedProjectBoundaries(
	config: RepoLibConfig,
	project: string | ProjectPaths,
): {worktree: string[]; library: string[]} {
	const nested = getNestedProjects(config, project);
	return {
		worktree: nested.map(candidate => candidate.worktreePath),
		library: nested.map(candidate => candidate.libraryPath),
	};
}

interface ProjectPathOptions {
	space?: 'worktree' | 'library';
	nestedProjectRoots?: readonly string[];
}

function assertOutsideNestedProject(candidate: string, resolved: string, roots: readonly string[]): void {
	if (pathCrossesNestedProject(resolved, roots)) {
		throw new ProjectError(`Path "${candidate}" belongs to a nested registered project.`, 'PROJECT_PATH_INVALID');
	}
}

export function assertPathInProject(
	candidate: string,
	project: ProjectPaths,
	options: ProjectPathOptions = {},
): string {
	const base = options.space === 'library' ? project.libraryPath : project.worktreePath;
	const resolved = path.resolve(candidate);

	if (!isPathInside(base, resolved)) {
		throw new ProjectError(`Path "${candidate}" is outside project "${project.relativePath}".`, 'PROJECT_PATH_INVALID');
	}

	if (options.nestedProjectRoots) assertOutsideNestedProject(candidate, resolved, options.nestedProjectRoots);

	return resolved;
}

/**
 * Canonical mapping counterpart to assertPathInProject for callers resolving
 * aliases. Payload mutations use assertSafePath, which rejects links instead
 * of following them; canonical containment alone does not enforce that policy.
 */
export async function resolvePathInProject(
	candidate: string,
	project: ProjectPaths,
	options: ProjectPathOptions = {},
): Promise<string> {
	const base = options.space === 'library' ? project.libraryPath : project.worktreePath;
	const canonical = (target: string) =>
		vaultFiles(path.resolve(target)) ? canonicalMissingPath(path.resolve(target)) : canonicalizePath(target);
	const [canonicalBase, canonicalCandidate] = await Promise.all([canonical(base), canonical(candidate)]);

	if (!isPathInside(canonicalBase, canonicalCandidate)) {
		throw new ProjectError(
			`Path "${candidate}" resolves outside project "${project.relativePath}".`,
			'PROJECT_PATH_INVALID',
		);
	}

	if (options.nestedProjectRoots) {
		const canonicalNestedRoots = await Promise.all(options.nestedProjectRoots.map(canonical));
		assertOutsideNestedProject(candidate, canonicalCandidate, canonicalNestedRoots);
	}

	return canonicalCandidate;
}

export async function resolveCurrentProject(
	config: RepoLibConfig,
	cwd = '.',
	resolveGitRoot: GitRootResolver = findGitRoot,
	signal?: AbortSignal,
): Promise<ProjectContext> {
	signal?.throwIfAborted();
	const resolved = await resolveGitRoot(cwd, signal);
	const gitRoot =
		resolveGitRoot === findGitRoot ? resolved : decodePathBytes(await realpath(resolved, {encoding: 'buffer'}));
	const relativePath = relativeProjectPath(config, gitRoot);
	// Windows Unicode folding can equate distinct native directory names. Check
	// actual containment before using the mapped project with this Git index.
	await assertSafePath(config.worktreeRoot, gitRoot, {allowRoot: true, allowMissing: false});
	await assertRegisteredProjectIdentity(config, relativePath);
	const current = getRegisteredProject(config, relativePath);

	return {
		...current,
		gitRoot,
		nestedProjects: getNestedProjects(config, current),
	};
}
