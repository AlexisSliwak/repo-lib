import type {DesktopState, Preferences, SavedSession} from './preferences.js';
import type {UpdateStatus} from './updater.js';
import type {ProfileRequest, RestoreSource, VaultRequest} from '../src/core/requests.js';
import type {ProfileView} from '../src/core/profiles.js';
import type {VaultBinding, WorkspaceSummary} from '../src/core/config.js';
import type {
	RepositoryInfo,
	StoredFile,
	ReviewContents,
	SelectOption,
	TextField,
	SyncReview,
	TransferReview,
	SyncSummary,
} from '../src/core/workflows.js';

export const commands = [
	'init',
	'workspace',
	'vault',
	'lock',
	'installUpdate',
	'exportWorkspace',
	'importWorkspace',
	'register',
	'archiveProject',
	'unarchiveProject',
	'recloneProject',
	'moveProject',
	'clone',
	'repository',
	'addRemote',
	'chooseRemote',
	'setUpstream',
	'addFiles',
	'addFolder',
	'push',
	'discover',
	'pull',
	'restore',
	'remove',
	'list',
	'compareAll',
	'checkProject',
	'profile',
] as const;
export type Command = (typeof commands)[number];
export type WorkspaceAction =
	| {workspace: 'add'}
	| {workspace: 'switch' | 'rename' | 'archive' | 'unarchive'; target: string};

export type CommandRequest = ProfileRequest | WorkspaceAction | RestoreSource | VaultRequest | {file: string};

export interface Workspace {
	name: string;
	workspaces: WorkspaceSummary[];
	libraryRoot: string;
	worktreeRoot: string;
	projects: string[];
	archivedCount?: number;
	lastBackup?: number;
	needsProjectArchives?: boolean;
	key: string;
	projectKeys: string[];
	usesProfiles: boolean;
	multiWorkspace: boolean;
	vaultRegistry?: boolean;
	vault?: VaultBinding;
	locked?: boolean;
	activeProfiles: string[];
	activeProfileKeys: string[];
}
// Keep workspace management available without disclosing the project catalog.
export function lockedWorkspace(workspace: Workspace): Workspace {
	const locked = {...workspace, locked: true, projects: [], projectKeys: [], activeProfiles: [], activeProfileKeys: []};
	delete locked.archivedCount;
	delete locked.lastBackup;
	return locked;
}
export const formCommands = [
	'workspace',
	'init',
	'importWorkspace',
	'exportWorkspace',
	'clone',
	'profile',
	'setUpstream',
	'addRemote',
] as const;
export interface Draft {
	command: (typeof formCommands)[number];
	project?: string;
	request?: ProfileRequest | WorkspaceAction;
}
export type Question =
	| ({kind: 'text'; message: string; placeholder: string; draft?: string} & TextField)
	| {kind: 'secret'; message: string; minimumCharacters?: number}
	| {kind: 'select'; message: string; options: readonly SelectOption[]}
	| {kind: 'confirm'; message: string; acceptLabel?: string; transfer?: TransferReview}
	| {kind: 'review'; plan: SyncReview};
export type Prompt = Question & {id: number; canEdit?: true};
export type Answer = string | boolean | string[] | {edit: true};
export type Preview = ReviewContents | {kind: 'unavailable'};
export type Progress =
	| {kind: 'locked'}
	| {kind: 'message'; level: 'info' | 'warn' | 'success'; message: string}
	| {kind: 'busy'; message: string}
	| {kind: 'prompt'; prompt: Prompt};
// Closed vocabulary for diagnostics. Never record raw causes or user input.
export const failureReasons = [
	'network or ref',
	'authentication',
	'git',
	'git conflict',
	'diverged',
	'disk full',
	'permissions',
	'missing Git',
	'partial output',
] as const;
export type FailureReason = (typeof failureReasons)[number];
// Project-wide searches need filenames and a count, never the comparison
// reader, file states, preview content or other profiles from a bulk scan.
export function projectCheck(rows: readonly StoredFile[], profile: string, profileKey: string) {
	return {
		profile,
		profileKey,
		files: rows.map(row => row.file),
		attention: rows.reduce((count, row) => count + Number(row.condition !== 'same'), 0),
		checkedAt: new Date(),
	};
}
export type ProjectCheck = ReturnType<typeof projectCheck>;

export interface Outcome {
	/** The preload waits for this progress event before returning the result. */
	lastProgress?: number;
	reason?: FailureReason;
	status: 'completed' | 'cancelled' | 'failed';
	message?: string;
	retryRemote?: boolean;
	draftAvailable?: boolean;
	checks?: (ProjectCheck | null)[];
	inspection?: {id: number; rows: StoredFile[]; profileKey: string};
	profile?: ProfileView;
	project?: string;
	summary?: SyncSummary;
	repository?: RepositoryInfo & {profileKey: string};
	installed?: {version: string; directory: string};
}
export type SupportPage = 'report' | 'suggest' | 'guide' | 'releases';
export interface DesktopApi {
	settings(layout?: string | null, selection?: string | null): Promise<DesktopState>;
	savePreferences(preferences: Preferences, answered?: boolean): Promise<DesktopState>;
	resetPreferences(): Promise<DesktopState | null>;
	removeAppData(): Promise<void>;
	saveSession(session: SavedSession): Promise<void>;
	updateStatus(): Promise<UpdateStatus>;
	checkUpdates(): Promise<void>;
	backgroundDownload(version: string, action: 'start' | 'cancel' | 'discard'): Promise<void>;
	dismissUpdate(): Promise<void>;
	downloadInstaller(version: string, name: string, digest: string): Promise<void>;
	openInstalled(relaunch: boolean, version: string): Promise<void>;
	forgetInstalled(version: string): Promise<void>;
	onUpdate(listener: (state: UpdateStatus) => void): () => void;
	support(page: SupportPage): Promise<void>;
	diagnostics(action: 'read' | 'copy' | 'clear'): Promise<string>;
	workspace(): Promise<Workspace | null>;
	run(
		command: Command,
		project?: string,
		request?: CommandRequest | {projects: string[]},
		recover?: boolean,
	): Promise<Outcome>;
	recovery(): Promise<{draft?: Draft; interrupted: boolean; command?: Command}>;
	acknowledge(): Promise<void>;
	discardDraft(): Promise<boolean>;
	edit(id: number, value: string): Promise<void>;
	answer(id: number, value: Answer): Promise<boolean>;
	preview(id: number, file: string): Promise<Preview>;
	compare(id: number, file: string): Promise<Preview>;
	forgetComparison(): Promise<void>;
	checkoutMenu(project: string, file?: string): Promise<void>;
	browse(id: number): Promise<string | null>;
	cancel(): Promise<void>;
	onProgress(listener: (event: Progress) => void): () => void;
}
// Register only request methods. Update and progress notifications flow in the other direction.
export type HandleRequest = <K extends Exclude<keyof DesktopApi, 'onProgress' | 'onUpdate'>>(
	name: K,
	listener: (...args: Parameters<DesktopApi[K]>) => ReturnType<DesktopApi[K]> | Awaited<ReturnType<DesktopApi[K]>>,
) => void;
declare global {
	interface Window {
		repoLib: DesktopApi;
	}
}
