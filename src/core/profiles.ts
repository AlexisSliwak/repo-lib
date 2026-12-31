import path from 'node:path';
import type {ProjectProfile, RepoLibConfig} from './config.js';
import type {ProjectContext} from './projects.js';
import {drainAll} from './concurrency.js';
import {RepoLibError} from './errors.js';
import {checkedPath, walkRegularFiles, type DirectoryChecks, type SkippedPath, type WalkResult} from './filesystem.js';
import {PROFILE_DIRECTORY, fromPortablePath, payloadPathIdentity, sortPayloadPaths} from './path-policy.js';

export const SHARED = 'Shared';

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

export async function assertLayer(config: RepoLibConfig, layer: LibraryLayer, checks?: DirectoryChecks) {
	const {type} = await checkedPath(config.libraryRoot, layer.root, {
		allowRoot: true,
		allowMissing: !layer.profile,
		rejectNested: true,
		checks,
		...(!layer.profile && {location: 'library'}),
	});
	if (layer.profile && type !== 'directory')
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

export function inventory(config: RepoLibConfig, context: ProjectContext, signal?: AbortSignal, selected?: string) {
	const read = readLayers(config, context, signal);
	return read(selected);
}

/** Both views describe one observation. Never reuse the walk across an approval or a write. */
export function switchInventories(
	config: RepoLibConfig,
	context: ProjectContext,
	target: ProjectProfile | undefined,
	signal?: AbortSignal,
) {
	const read = readLayers(config, context, signal);
	return drainAll([read(), read(target?.id ?? '')]);
}

function readLayers(config: RepoLibConfig, context: ProjectContext, signal?: AbortSignal) {
	const shared = {root: context.libraryPath};
	const profiles = projectProfiles(config, context.relativePath);
	const walk = async (layer: LibraryLayer) => {
		await assertLayer(config, layer);
		return walkRegularFiles(
			layer.root,
			{excludedRoots: layerExclusions(context, layer.root), mirrorRoot: context.worktreePath},
			signal,
		);
	};
	const common = walk(shared);
	return async (selected?: string) => {
		const profile = profiles.find(item => (selected === undefined ? item.active : item.id === selected));
		const active = profile && {root: profileRoot(config, profile), profile};
		const walked = active ? await drainAll([common, walk(active)]) : [await common];
		return inventoryView(profiles, shared, active, walked, signal);
	};
}

function inventoryView(
	profiles: ProjectProfile[],
	shared: LibraryLayer,
	active: LibraryLayer | undefined,
	walked: WalkResult[],
	signal?: AbortSignal,
): Inventory {
	const owners = new Map<string, LibraryLayer>();
	const paths = new Map<string, string>();
	const skipped: SkippedPath[] = [];
	const view: ProfileView = {
		current: active?.profile?.name ?? SHARED,
		profiles,
		overrides: [],
		shared: [],
	};
	const selectedLayers = active ? [shared, active] : [shared];
	for (const [index, layer] of selectedLayers.entries()) {
		const result = walked[index]!;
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
	return {
		files: active ? sortPayloadPaths([...paths.values()]) : view.shared,
		owners,
		skipped,
		primary: active ?? shared,
		view,
	};
}

export function fileLayer(state: Inventory, file: string): LibraryLayer {
	return state.owners.get(payloadPathIdentity(file)) ?? state.primary;
}

export function removalKey(layer: LibraryLayer, file: string) {
	// Internal, unambiguous review key even when several profiles contain the same file.
	return layer.profile ? `${PROFILE_DIRECTORY}/${layer.profile.id}/${file}` : file;
}
