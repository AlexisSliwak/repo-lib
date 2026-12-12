import path from 'node:path';
import type {ProjectProfile, RepoLibConfig} from './config.js';
import type {ProjectContext} from './projects.js';
import {RepoLibError} from './errors.js';
import {
	assertSafePath,
	crossesNestedGitWorktree,
	getPathType,
	walkRegularFiles,
	type SkippedPath,
} from './filesystem.js';
import {PROFILE_DIRECTORY, fromPortablePath, payloadPathIdentity, sortPayloadPaths} from './path-policy.js';

export const SHARED = 'Shared';

export const profileActions = [
	'list',
	'create',
	'duplicate',
	'rename',
	'switch',
	'archive',
	'unarchive',
	'customize',
	'share',
	'reset',
] as const;
export type ProfileAction = (typeof profileActions)[number];
export interface ProfileRequest {
	action: ProfileAction;
	/** A profile name, or an exact portable filename for a file operation. */
	target?: string;
	name?: string;
}
export function isProfileRequest(value: unknown): value is ProfileRequest {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const {action, name, target} = value as Partial<ProfileRequest>;
	if (
		!action ||
		!profileActions.includes(action) ||
		Object.keys(value).some(key => !['action', 'name', 'target'].includes(key))
	)
		return false;
	const named = action === 'create' || action === 'duplicate' || action === 'rename';
	if (name !== undefined && (!named || typeof name !== 'string')) return false;
	return action === 'create' || action === 'duplicate' || action === 'list'
		? target === undefined
		: typeof target === 'string' && target.length > 0;
}

export function projectProfiles(config: RepoLibConfig, project: string): ProjectProfile[] {
	return config.profiles?.filter(entry => payloadPathIdentity(entry.project) === payloadPathIdentity(project)) ?? [];
}

// IDs are validated UUIDs. User-controlled names never become path components.
// A project keeps its usual relative path below its own profile directory.
export function profileRoot(config: RepoLibConfig, profile: ProjectProfile) {
	return path.join(config.libraryRoot, PROFILE_DIRECTORY, profile.id, fromPortablePath(profile.project));
}

export interface LibraryLayer {
	root: string;
	profile?: ProjectProfile;
}

export function libraryLayers(config: RepoLibConfig, context: ProjectContext): LibraryLayer[] {
	return [
		{root: context.libraryPath},
		...projectProfiles(config, context.relativePath).map(profile => ({root: profileRoot(config, profile), profile})),
	];
}

export function layerExclusions(context: ProjectContext, root: string) {
	return context.nestedProjects.map(child => path.join(root, path.relative(context.worktreePath, child.worktreePath)));
}

export async function assertLayer(config: RepoLibConfig, layer: LibraryLayer) {
	if (await crossesNestedGitWorktree(config.libraryRoot, layer.root))
		throw new RepoLibError('A library location is inside a nested Git project.');
	await assertSafePath(config.libraryRoot, layer.root, {allowRoot: true, allowMissing: !layer.profile});
	if (layer.profile && (await getPathType(layer.root)) !== 'directory')
		throw new RepoLibError(
			`The storage for profile “${layer.profile.name}” is unavailable. Restore the profile directory before continuing.`,
		);
}

export interface ProfileView {
	current: string;
	profiles: ProjectProfile[];
	overrides: string[];
	shared: string[];
}

export interface Inventory {
	files: string[];
	skipped: SkippedPath[];
	owners: Map<string, LibraryLayer>;
	primary: LibraryLayer;
	view: ProfileView;
}

export async function inventory(
	config: RepoLibConfig,
	context: ProjectContext,
	signal?: AbortSignal,
	selected?: string,
): Promise<Inventory> {
	const layers = libraryLayers(config, context);
	const shared = layers[0]!;
	const active = layers.find(
		layer => layer.profile && (selected === undefined ? layer.profile.active : layer.profile.id === selected),
	);
	const owners = new Map<string, LibraryLayer>();
	const paths = new Map<string, string>();
	const skipped: SkippedPath[] = [];
	const view: ProfileView = {
		current: active?.profile?.name ?? SHARED,
		profiles: projectProfiles(config, context.relativePath),
		overrides: [],
		shared: [],
	};
	for (const layer of active ? [shared, active] : [shared]) {
		await assertLayer(config, layer);
		const result = await walkRegularFiles(
			layer.root,
			{excludedRoots: layerExclusions(context, layer.root), mirrorRoot: context.worktreePath},
			signal,
		);
		if (layer.profile) {
			// An unreadable override must never silently fall back to a shared secret.
			const hidden = result.skipped.find(item => item.reason !== 'reserved');
			if (hidden)
				throw new RepoLibError(
					`Cannot safely read “${hidden.relativePath}” in “${layer.profile.name}” (${hidden.reason}). Check profile storage before syncing.`,
				);
			view.overrides = result.files;
		} else view.shared = result.files;
		skipped.push(...result.skipped);
		for (const file of result.files) {
			signal?.throwIfAborted();
			const key = payloadPathIdentity(file);
			if (paths.has(key) && paths.get(key) !== file)
				throw new RepoLibError(`Ambiguous spelling of “${file}” in profile storage. Use one exact spelling.`);
			paths.set(key, file);
			owners.set(key, layer);
		}
	}
	if (active) {
		// Neither layer may turn a file in the other into a parent directory.
		for (const file of paths.keys()) {
			let end = file.lastIndexOf('/');
			while (end !== -1) {
				if (paths.has(file.slice(0, end)))
					throw new RepoLibError(
						`Profile file and directory conflict at “${file}”. Resolve the conflict before syncing.`,
					);
				end = file.lastIndexOf('/', end - 1);
			}
		}
	}
	return {files: sortPayloadPaths([...paths.values()]), owners, skipped, primary: active ?? shared, view};
}

export function fileLayer(state: Inventory, file: string): LibraryLayer {
	return state.owners.get(payloadPathIdentity(file)) ?? state.primary;
}

export function removalKey(layer: LibraryLayer, file: string) {
	// Internal, unambiguous review key even when several profiles contain the same file.
	return layer.profile ? `${PROFILE_DIRECTORY}/${layer.profile.id}/${file}` : file;
}
