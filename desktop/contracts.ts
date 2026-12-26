import type {DesktopState, Preferences, SavedSession} from './preferences.js';
import type {UpdateStatus} from './updater.js';
import type {ProfileRequest, ProfileView} from '../src/core/profiles.js';
import type {
	RepositoryInfo,
	StoredFile,
	ReviewContents,
	SelectOption,
	SyncReview,
	SyncSummary,
} from '../src/core/workflows.js';

export const commands = [
	'init',
	'installUpdate',
	'exportWorkspace',
	'importWorkspace',
	'register',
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
	'list',
	'compareAll',
	'checkProject',
	'profile',
] as const;
export type Command = (typeof commands)[number];
export interface Workspace {
	libraryRoot: string;
	worktreeRoot: string;
	projects: string[];
	key: string;
	projectKeys: string[];
	usesProfiles: boolean;
	activeProfiles: string[];
}
export const formCommands = [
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
	request?: ProfileRequest;
}
export type Question =
	| {kind: 'text'; message: string; placeholder: string; initial?: string; draft?: string}
	| {kind: 'select'; message: string; options: readonly SelectOption[]}
	| {kind: 'confirm'; message: string; acceptLabel?: string}
	| {kind: 'review'; plan: SyncReview};
export type Prompt = Question & {id: number};
export type Answer = string | boolean | string[];
export type Preview = ReviewContents | {kind: 'unavailable'};
export type Progress =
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
export function projectCheck(rows: readonly StoredFile[], profile: string) {
	return {
		profile,
		files: rows.map(row => row.file),
		attention: rows.reduce((count, row) => count + Number(row.condition !== 'same'), 0),
		checkedAt: new Date(),
	};
}
export type ProjectCheck = ReturnType<typeof projectCheck>;

export interface Outcome {
	reason?: FailureReason;
	status: 'completed' | 'cancelled' | 'failed';
	message?: string;
	retryRemote?: boolean;
	draftAvailable?: boolean;
	check?: ProjectCheck;
	inspection?: {id: number; rows: StoredFile[]};
	profile?: ProfileView;
	project?: string;
	summary?: SyncSummary;
	repository?: RepositoryInfo;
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
	run(command: Command, project?: string, request?: ProfileRequest, recover?: boolean): Promise<Outcome>;
	recovery(): Promise<{draft?: Draft; interrupted: boolean}>;
	discardDraft(): Promise<boolean>;
	edit(id: number, value: string): Promise<void>;
	answer(id: number, value: Answer): Promise<boolean>;
	preview(id: number, file: string): Promise<Preview>;
	compare(id: number, file: string): Promise<Preview>;
	forgetComparison(): Promise<void>;
	browse(id: number): Promise<string | null>;
	cancel(): Promise<void>;
	onProgress(listener: (event: Progress) => void): () => void;
}
declare global {
	interface Window {
		repoLib: DesktopApi;
	}
}
