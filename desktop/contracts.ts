import type {ProfileRequest, ProfileView} from '../src/core/profiles.js';
import type {RepositoryInfo, ReviewContents, SelectOption, SyncReview, SyncSummary} from '../src/core/workflows.js';

export const commands = [
	'init',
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
	'profile',
] as const;
export type Command = (typeof commands)[number];
export interface Workspace {
	libraryRoot: string;
	worktreeRoot: string;
	projects: string[];
}
export type Question =
	| {kind: 'text'; message: string; placeholder: string; initial?: string}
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
export interface Outcome {
	status: 'completed' | 'cancelled' | 'failed';
	message?: string;
	files?: string[];
	profile?: ProfileView;
	project?: string;
	summary?: SyncSummary;
	repository?: RepositoryInfo;
}
export interface DesktopApi {
	workspace(): Promise<Workspace | null>;
	run(command: Command, project?: string, request?: ProfileRequest): Promise<Outcome>;
	answer(id: number, value: Answer): Promise<boolean>;
	preview(id: number, file: string): Promise<Preview>;
	browse(id: number): Promise<string | null>;
	cancel(): Promise<void>;
	onProgress(listener: (event: Progress) => void): () => void;
}
declare global {
	interface Window {
		repoLib: DesktopApi;
	}
}
