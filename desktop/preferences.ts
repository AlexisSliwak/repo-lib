import type {Workspace} from './contracts.js';

export type Channel = 'Stable' | 'Nightly';
export interface ReviewPreferences {
	layout: 'Unified' | 'Split';
	selectAll: boolean;
}

export const shortcutLabels = {
	quick: 'Quick switcher',
	find: 'Find projects or files',
	library: 'Project library',
	activity: 'Session activity',
	settings: 'Workspace details',
	reload: 'Reload workspace',
	addFiles: 'Add files',
	discover: 'Discover new',
	push: 'Refresh stored',
	pull: 'Restore',
} as const;
export type Shortcut = keyof typeof shortcutLabels;
export const shortcuts = Object.keys(shortcutLabels) as Shortcut[];

export interface Preferences {
	theme: 'Dark' | 'Light' | 'System';
	pinned: string[];
	projectLayout: 'grid' | 'list';
	sidebarHidden: boolean;
	channel: Channel;
	automaticChecks: boolean;
	automaticDownloads: boolean;
	notifications: boolean;
	restoreSession: boolean;
	shortcuts: Record<Shortcut, string>;
	review: ReviewPreferences;
	overrides: Record<string, Partial<ReviewPreferences>>;
}

export function defaults(): Preferences {
	return {
		theme: 'Dark',
		pinned: [],
		projectLayout: 'grid',
		sidebarHidden: false,
		channel: 'Stable',
		automaticChecks: false,
		automaticDownloads: false,
		notifications: true,
		restoreSession: true,
		shortcuts: {
			quick: 'Mod+K',
			find: 'Mod+F',
			library: 'Mod+1',
			activity: 'Mod+2',
			settings: 'Mod+,',
			reload: 'Mod+R',
			addFiles: 'Mod+O',
			discover: 'Mod+Shift+D',
			push: 'Mod+Shift+S',
			pull: 'Mod+Shift+R',
		},
		review: {layout: 'Unified', selectAll: true},
		overrides: {},
	};
}

export function projectKey(workspace: Workspace | null, project: string) {
	return workspace?.projectKeys[workspace.projects.indexOf(project)];
}

export function reviewFor(preferences: Preferences, key?: string): ReviewPreferences {
	return {...preferences.review, ...(key && preferences.overrides[key])};
}

export function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}
function reviewValid(value: unknown, partial = false) {
	if (!record(value) || Object.keys(value).some(k => k !== 'layout' && k !== 'selectAll')) return false;
	return (
		((partial && !('layout' in value)) || value.layout === 'Unified' || value.layout === 'Split') &&
		((partial && !('selectAll' in value)) || typeof value.selectAll === 'boolean')
	);
}

export function validShortcut(binding: string) {
	// Leave application, window and text editing commands to the OS.
	return (
		/^(?:Mod\+(?:Shift\+)?[A-Z0-9,]|\/)$/u.test(binding) &&
		!/^Mod\+(?:Shift\+)?[ACVXZYWQHM]$/u.test(binding) &&
		!['Mod+Shift+I', 'Mod+Shift+J'].includes(binding)
	);
}

const preferenceKeys = new Set(Object.keys(defaults()));
export function checkPreferences(value: unknown): asserts value is Preferences {
	if (
		!record(value) ||
		Object.keys(value).some(key => !preferenceKeys.has(key)) ||
		(value.theme !== 'Dark' && value.theme !== 'Light' && value.theme !== 'System') ||
		(value.projectLayout !== 'grid' && value.projectLayout !== 'list') ||
		typeof value.sidebarHidden !== 'boolean' ||
		typeof value.automaticDownloads !== 'boolean' ||
		!Array.isArray(value.pinned) ||
		new Set(value.pinned).size !== value.pinned.length ||
		!Array.from(value.pinned).every(key => typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key)) ||
		(value.channel !== 'Stable' && value.channel !== 'Nightly') ||
		typeof value.automaticChecks !== 'boolean' ||
		typeof value.notifications !== 'boolean' ||
		typeof value.restoreSession !== 'boolean' ||
		!reviewValid(value.review) ||
		!record(value.overrides) ||
		!Object.entries(value.overrides).every(([id, review]) => /^[a-f0-9]{64}$/u.test(id) && reviewValid(review, true)) ||
		!record(value.shortcuts)
	)
		throw new Error('Invalid preferences. Restore the defaults and try again.');
	const bindings = value.shortcuts;
	if (
		Object.keys(bindings).length !== shortcuts.length ||
		!shortcuts.every(k => {
			const binding = bindings[k];
			return typeof binding === 'string' && validShortcut(binding) && (binding !== '/' || k === 'find');
		})
	)
		throw new Error('Use Ctrl or Command with a letter, digit or comma. Some keys are reserved.');
	if (new Set(Object.values(bindings)).size !== shortcuts.length)
		throw new Error('That shortcut already has an action. Choose another key.');
}

export interface SavedSession {
	workspace: string;
	view: 'project' | 'remotes' | 'library';
	project: string;
	descending: boolean;
	page: number;
}

export function validSession(value: unknown): value is SavedSession {
	return (
		record(value) &&
		Object.keys(value).length === 5 &&
		typeof value.workspace === 'string' &&
		/^[a-f0-9]{64}$/u.test(value.workspace) &&
		typeof value.project === 'string' &&
		(value.view === 'library'
			? value.project === ''
			: (value.view === 'project' || value.view === 'remotes') && /^[a-f0-9]{64}$/u.test(value.project)) &&
		typeof value.descending === 'boolean' &&
		typeof value.page === 'number' &&
		Number.isSafeInteger(value.page) &&
		value.page >= 0
	);
}

export function resumeProject(current: Workspace | null, session: SavedSession | null) {
	if (!session || !current || current.key !== session.workspace) return;
	if (session.view === 'library') return {...session, project: ''};
	const project = current.projects[current.projectKeys.indexOf(session.project)];
	if (project) return {...session, project};
	return undefined;
}

export function shortcutFor(binding: string, preferences: Preferences) {
	if (binding === '/' && preferences.shortcuts.find === defaults().shortcuts.find) return 'find';
	return shortcuts.find(k => preferences.shortcuts[k] === binding);
}

export interface DesktopState {
	preferences: Preferences;
	session: SavedSession | null;
	warning: string;
	mac: boolean;
	askForUpdates: boolean;
}
