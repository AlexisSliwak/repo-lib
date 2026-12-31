import {
	button,
	group,
	icon,
	node,
	iconButton,
	paginate,
	syncButton,
	errorText,
	searchInput,
	transientDialog,
	visiblePath,
	type Icon,
} from './elements.js';
import {activityPanel, counts, initialActivity, messageLine, type ActivityState, type Receipt} from './activity.js';
import {profileBar} from './profile-controls.js';
import {transferReview} from './transfer-review.js';
import {choiceField, passphraseFeedback} from './prompt-inputs.js';
import {reviewPanel, openComparison, type ReviewTarget} from './review.js';
import {
	compareProjects,
	fileBrowser,
	hasListFilters,
	searchKey,
	searchTerms,
	filterTabs,
	initialPage,
	listView,
	projectIcon,
	projectStatus,
	indexCheck,
	type FilterOption,
} from './catalog.js';
import {quickSwitcher, workspaceSwitcher, type Choice} from './switcher.js';
import {projectKey, reviewFor, resumeProject, shortcutFor, type SavedSession} from './preferences.js';
import {Settings, bindingFor} from './settings.js';
import {isProfileRequest, isVaultRequest, type VaultRequest} from '../src/core/requests.js';
import {
	lockedWorkspace,
	projectCheck,
	type Answer,
	type Command,
	type Draft,
	type Outcome,
	type Progress,
	type Prompt,
	type Workspace,
	type CommandRequest,
} from './contracts.js';

const api = window.repoLib;
document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => el.replaceChildren(icon(el.dataset.icon as Icon)));
const version = document.querySelector<HTMLMetaElement>('meta[name="repo-lib-version"]')!.content;
if (version.includes('-nightly-')) {
	const channel = node('span', 'scope personal channel', 'Nightly');
	channel.title = version;
	document.querySelector('.brand')!.append(channel);
	document.title = 'Repo Lib · ' + version;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const titles: Record<Command, string> = {
	init: 'Set up library',
	workspace: 'Workspaces',
	vault: 'Encrypted library',
	lock: 'Lock library',
	installUpdate: 'Install portable update',
	exportWorkspace: 'Export workspace',
	importWorkspace: 'Import workspace',
	register: 'Add project',
	archiveProject: 'Archive project',
	unarchiveProject: 'Unarchive project',
	recloneProject: 'Re-clone project',
	moveProject: 'Reconnect moved project',
	clone: 'Clone repository',
	repository: 'Repository settings',
	addRemote: 'Add Git remote',
	chooseRemote: 'Choose restore source',
	setUpstream: 'Set branch upstream',
	addFiles: 'Add files',
	addFolder: 'Add folder',
	push: 'Refresh stored files',
	discover: 'Discover new files',
	pull: 'Restore to worktree',
	restore: 'Restore files only',
	remove: 'Remove saved copy',
	list: 'Stored files',
	compareAll: 'Compare all sizes',
	checkProject: 'Check project',
	profile: 'Environment profiles',
};
const vaultTitles: Record<VaultRequest['action'], string> = {
	create: 'Create encrypted library',
	encrypt: 'Encrypt library',
	link: 'Link worktree',
	info: 'Encrypted library details',
	verify: 'Verify saved files',
	backup: 'Export encrypted backup',
	recover: 'Recover encrypted backup',
	share: 'Share with worktrees',
	join: 'Join shared file',
	sync: 'Sync linked files',
	detach: 'Detach from worktrees',
};
const content = $('content');
const modal = $<HTMLDialogElement>('operation');
type View = 'library' | 'activity' | 'settings' | 'project' | 'remotes';
type Message = Extract<Progress, {kind: 'message'}>;
let workspace: Workspace | null = null;
let view: View = 'library';
let project = '';
let inspection: (NonNullable<Outcome['inspection']> & {filtered?: readonly string[] | undefined}) | undefined;
// Only the current window keeps file names and point-in-time comparisons.
const checks = new Map<string, ReturnType<typeof indexCheck>>();
let lastScan = '';
let browserPage = initialPage();
let profile: Outcome['profile'];
let feedback: {project: string; title: string; detail: string} | undefined;
let repository: Outcome['repository'];
const settings = new Settings(
	version,
	(command, request) => {
		if (command === 'workspace') openWorkspaces();
		else if (workspace?.vault && (command === 'exportWorkspace' || command === 'importWorkspace'))
			launch('vault', {action: command === 'exportWorkspace' ? 'backup' : 'recover'});
		else launch(command, request);
	},
	() => route('settings'),
	preferencesChanged,
);
let lastSession = '';
// Only a locked startup can defer a position. Switching or an ordinary lock never replays it.
let pendingResume: string | undefined;
function saveSession() {
	// Checking updates or activity must not replace the last workspace position.
	if (view === 'settings' || view === 'activity') {
		// Preferences can clear the saved session. Record the next visit even if it is the same project.
		lastSession = '';
		return;
	}
	if (
		!workspace ||
		workspace.locked ||
		!settings.preferences.restoreSession ||
		syncing ||
		listing ||
		workspaceError ||
		loadError
	)
		return;
	const key = view === 'library' ? '' : projectKey(workspace, project);
	if (key === undefined) return;
	const session: SavedSession = {
		workspace: workspace.key,
		view,
		project: key,
		descending: browserPage.descending,
		page: hasListFilters(browserPage) || browserPage.sort !== 'name' ? 0 : browserPage.page,
	};
	const identity = JSON.stringify(session);
	if (identity === lastSession) return;
	lastSession = identity;
	void api.saveSession(session).catch(() => {
		lastSession = '';
	});
}
let loadError = '';
let workspaceError = '';
let listing = false;
let syncing = false;
let revoked = false;
let generation = 0;
let listVersion = 0;
let active: {command: Command; project: string; messages: Message[]; focus?: ReviewTarget} | undefined;
let question: Prompt | undefined;
let receipt: Receipt | undefined;
const history: Receipt[] = [];
let activityState = initialActivity();
const names: Record<View, string> = {
	library: 'Project library',
	activity: 'Session activity',
	settings: 'Workspace details',
	project: 'Stored files',
	remotes: 'Repository settings',
};

const base = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
const projectName = (id: string) => (id === '.' ? base(workspace?.worktreeRoot ?? '.') : base(id));

function heading(title: string | HTMLElement, lead: string | HTMLElement, action?: HTMLElement) {
	const text = group('', typeof title === 'string' ? node('h1', '', title) : title);
	if (lead) text.append(typeof lead === 'string' ? node('p', 'lead', lead) : lead);
	const el = group('page-head', text);
	if (action) el.append(action);
	return el;
}
function note(title: string, body: string, glyph: Icon = 'folder', ...actions: HTMLElement[]) {
	const detail = group('', node('h3', '', title), node('p', 'muted', body));
	if (actions.length) detail.append(group('tool-actions recovery-actions', ...actions));
	return group('empty', group('tile-icon', icon(glyph)), detail);
}
function headerBar(title: string, total?: number) {
	const label = group('section-title', node('h2', '', title));
	if (total !== undefined) label.append(node('span', 'count', String(total)));
	return group('section-head', label);
}
// Remember where to look, never a snapshot, preview or approval.
type Position = {scroll: number} & (
	| {view: 'library'; page: ReturnType<typeof initialPage>}
	| {view: 'project' | 'remotes'; id: string; page: ReturnType<typeof initialPage>; profileKey: string}
	| {view: 'settings'; settings: Settings['position']}
	| {view: 'activity'; activity: ActivityState}
);
type ProjectPosition = Extract<Position, {id: string}>;
const positions: Position[] = [];
const forward: Position[] = [];
function forgetPositions(matches: (entry: Position) => boolean) {
	for (const stack of [positions, forward]) {
		for (let i = stack.length - 1; i >= 0; i--) {
			if (matches(stack[i]!)) stack.splice(i, 1);
		}
	}
}
function resetProfileSearches(current: (id: string) => string | undefined) {
	for (const entry of [...positions, ...forward]) {
		if (!('id' in entry)) continue;
		const key = current(entry.id);
		if (key !== undefined && entry.profileKey !== key) {
			entry.profileKey = key;
			entry.page = initialPage();
			entry.scroll = 0;
		}
	}
}
function clearPrivateViews(clearHistory: boolean) {
	positions.length = 0;
	forward.length = 0;
	activityState = initialActivity();
	browserPage = initialPage();
	checks.clear();
	lastScan = '';
	feedback = undefined;
	inspection = undefined;
	profile = undefined;
	repository = undefined;
	project = '';
	lastSession = '';
	if (clearHistory) {
		settings.forgetWorkspace();
		history.length = 0;
		$('navigation-status').hidden = true;
		$('navigation-status').textContent = '';
		if (!settings.backupsOpen) settings.go('general');
	}
}
function savePosition(stack: Position[]) {
	if (!workspace || workspace.locked || workspaceError || loadError) return;
	const scroll = content.scrollTop;
	if (view === 'settings') stack.push({view, scroll, settings: settings.position});
	else if (view === 'activity') stack.push({view, scroll, activity: {...activityState}});
	else if (view === 'library') stack.push({view, scroll, page: {...browserPage}});
	else
		stack.push({
			view,
			scroll,
			id: project,
			page: {...browserPage},
			profileKey: inspection?.profileKey ?? repository?.profileKey ?? '',
		});
	if (stack.length > 20) stack.shift();
}
function rememberPosition() {
	forward.length = 0;
	savePosition(positions);
}
function navigateHistory(stack: Position[], index = stack.length - 1) {
	const position = stack[index];
	if (!position || listing || syncing || active || document.querySelector('dialog[open]')) return;
	const destination = stack === positions ? forward : positions;
	savePosition(destination);
	// The library breadcrumb can jump over several previous visits.
	destination.push(...stack.splice(index + 1).reverse());
	stack.pop();
	if ('id' in position) void openProject(position.id, position.view, {position});
	else {
		if (position.view === 'settings') settings.go(position.settings.section, position.settings.project);
		route(position.view, position);
	}
}
function route(next: View, position?: Position) {
	// A completed dialog refreshes its workspace before closing. It can
	// discover that another process removed or replaced the open project.
	if (listing || syncing || active) return;
	if (view !== next && !position) rememberPosition();
	browserPage = position?.view === 'library' ? position.page : initialPage();
	activityState = position?.view === 'activity' ? position.activity : initialActivity();
	if (inspection) {
		inspection = undefined;
		void api.forgetComparison();
	}
	view = next;
	loadError = '';
	generation++;
	content.scrollTop = 0;
	render();
	if (position) {
		content.scrollTop = position.scroll;
		const row =
			position.view === 'library' &&
			Array.from(content.querySelectorAll<HTMLElement>('.project')).find(item => item.dataset.project === project);
		if (row) {
			row.focus({preventScroll: true});
			row.scrollIntoView({block: 'nearest'});
			return;
		}
	}
	content.focus({preventScroll: true});
}
async function reload(resume = false) {
	if (syncing || listing) return;
	revoked = false;
	const ticket = ++generation;
	try {
		// Revoke the visible list at the same time as the main process
		// revokes its comparison snapshot. An old row must not start a new request.
		listing = true;
		updateNavigationState();
		content.inert = true;
		content.setAttribute('aria-busy', 'true');
		const next = await api
			.workspace()
			.then(async current => {
				const recovery = await api.recovery();
				showRecovery(recovery.draft, recovery.interrupted, recovery.command);
				return current;
			})
			.finally(() => {
				listing = false;
				content.inert = false;
				content.removeAttribute('aria-busy');
			});
		if (ticket !== generation) return;
		if (revoked) return void reload();
		const switched = workspace !== null && (workspace.key !== next?.key || workspace.locked !== next?.locked);
		if (switched || workspace?.key !== next?.key || next?.locked) clearPrivateViews(switched || !!next?.locked);
		if (next) {
			const ids = new Map(next.projects.map((id, i) => [id, next.activeProfileKeys[i]]));
			forgetPositions(
				entry =>
					('id' in entry && !ids.has(entry.id)) ||
					(entry.view === 'settings' && !!entry.settings.project && !ids.has(entry.settings.project)),
			);
			resetProfileSearches(id => ids.get(id));
			for (const id of checks.keys()) if (!ids.has(id)) checks.delete(id);
			for (const [index, id] of next.projects.entries()) {
				const cached = checks.get(id);
				if (
					cached &&
					(cached.profile !== next.activeProfiles[index] || cached.profileKey !== next.activeProfileKeys[index])
				)
					checks.delete(id);
			}
		}
		workspace = next;
		workspaceError = '';
		loadError = '';
		const restore = resume || (pendingResume !== undefined && pendingResume === next?.key);
		const position = restore && settings.preferences.restoreSession ? settings.state.session : null;
		pendingResume = next?.locked && position?.workspace === next.key ? next.key : undefined;
		const saved = next?.locked ? undefined : resumeProject(next, position);
		if (saved) {
			view = saved.view;
			project = saved.project;
			browserPage.page = saved.page;
			browserPage.descending = saved.descending;
		}
		if (view === 'project' || view === 'remotes') {
			if ((switched && !saved) || !next?.projects.includes(project))
				route('library', {view: 'library', page: initialPage(), scroll: 0});
			else await openProject(project, view);
		} else render();
	} catch (error) {
		if (ticket !== generation) return;
		if (revoked) return void reload();
		workspace = null;
		pendingResume = undefined;
		clearPrivateViews(true);
		showRecovery(undefined, false);
		workspaceError = errorText(error);
		render();
	}
}
async function openProject(
	id: string,
	page: 'project' | 'remotes' = 'project',
	{
		query,
		full,
		attention,
		position,
	}: {query?: string; full?: boolean; attention?: boolean; position?: ProjectPosition} = {},
) {
	if (listing || syncing || workspace?.locked) return;
	if (project !== id || page !== 'project') feedback = undefined;
	++generation;
	const navigating = project !== id || view !== page || query !== undefined || attention;
	const previousProfile =
		position?.profileKey ??
		(!navigating ? (inspection?.profileKey ?? repository?.profileKey) : undefined) ??
		checks.get(id)?.profileKey ??
		workspace?.activeProfileKeys[workspace.projects.indexOf(id)];
	let scroll = position?.scroll ?? (navigating ? 0 : content.scrollTop);
	if (position) browserPage = position.page;
	else if (navigating) {
		rememberPosition();
		browserPage = initialPage();
		browserPage.query = query ?? '';
		if (attention) browserPage.filter = 'attention';
	}
	project = id;
	view = page;
	profile = undefined;
	repository = undefined;
	inspection = undefined;
	loadError = '';
	listing = true;
	content.scrollTop = 0;
	const ticket = ++listVersion;
	render();
	try {
		const result = await api.run(page === 'remotes' ? 'repository' : full ? 'compareAll' : 'list', id);
		if (ticket === listVersion && view === page && project === id) {
			if (result.status !== 'completed') throw new Error(result.message ?? 'Listing failed.');
			inspection = result.inspection;
			const current = inspection?.profileKey ?? result.repository?.profileKey;
			// Names can be reused. Never restore a search into a different profile.
			resetProfileSearches(name => (name === id ? current : undefined));
			if (previousProfile !== undefined && previousProfile !== current) {
				browserPage = initialPage();
				scroll = 0;
				feedback = undefined;
			}
			if (inspection && result.profile) {
				checks.set(id, indexCheck(projectCheck(inspection.rows, result.profile.current, inspection.profileKey)));
			}
			profile = result.profile;
			repository = result.repository;
		}
	} catch (error) {
		if (ticket === listVersion && view === page && project === id) {
			loadError = errorText(error);
			// The next listing cannot establish continuity with a failed inspection.
			if (page === 'project') checks.set(id, null);
			browserPage = initialPage();
			feedback = undefined;
		}
	} finally {
		listing = false;
		if (revoked) await reload();
		else render();
		if (!loadError && scroll) content.scrollTop = scroll;
		if (!modal.open) content.focus({preventScroll: true});
	}
}
function setupPanel() {
	const logo = node('img', 'archive-art');
	logo.src = './assets/archive.png';
	logo.alt = '';
	const choice = (label: string, help: string, command: 'init' | 'importWorkspace', glyph: Icon) => {
		const control = button('', () => launch(command), 'setup-choice');
		control.append(
			group('tile-icon', icon(glyph)),
			group('', node('strong', '', label), node('span', '', help)),
			icon('right'),
		);
		control.setAttribute('aria-label', label);
		control.setAttribute('aria-description', help);
		return control;
	};
	return group(
		'setup-panel',
		group('setup-art', logo),
		node(view === 'library' ? 'h1' : 'h2', '', 'Keep the files Git leaves out.'),
		node('p', 'muted', 'Save .env files and local settings outside Git so you can restore them after a fresh clone.'),
		group(
			'setup-choices',
			choice('Set up library', 'Choose an encrypted or plaintext library for your projects.', 'init', 'plus'),
			choice(
				'Import backup…',
				'Open a plaintext workspace backup as a new library. Your checkouts stay untouched.',
				'importWorkspace',
				'archive',
			),
		),
		group(
			'tool-actions setup-vault',
			button('Link encrypted library…', () => launch('vault', {action: 'link'}), 'link small', 'drive'),
			button('Recover encrypted backup…', () => launch('vault', {action: 'recover'}), 'link small', 'restore'),
		),
		group(
			'setup-warning',
			icon('alert'),
			'Plaintext libraries are unencrypted. Keep every library private and outside every Git checkout.',
		),
	);
}
function searchHint() {
	return settings.preferences.shortcuts.find === 'Mod+F' ? '/' : settings.keyLabel('find');
}
const localTime = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'}).format;
function announce(message: string) {
	const notice = $('navigation-status');
	notice.textContent = message;
	notice.hidden = false;
	setTimeout(() => {
		if (notice.textContent === message) notice.hidden = true;
	}, 4200);
}
function pinnedProjects() {
	const keys = new Set(settings.preferences.pinned);
	return new Set(workspace?.projects.filter((_, index) => keys.has(workspace!.projectKeys[index]!)));
}
function pinButton(id: string, pinned: boolean, update?: () => void) {
	const control = iconButton(
		(pinned ? 'Unpin ' : 'Pin ') + visiblePath(id),
		'pin',
		() => {
			const key = projectKey(workspace, id);
			if (!key) return;
			control.disabled = true;
			void settings.pin(key).then(ok => {
				control.disabled = false;
				if (!ok) {
					announce('Could not save this pin. Open Workspace details to check your preferences.');
					return;
				}
				if (!control.isConnected || projectKey(workspace, id) !== key) return;
				if (update) update();
				else control.replaceWith(pinButton(id, !pinned));
				const next = Array.from(content.querySelectorAll<HTMLButtonElement>('.pin')).find(el => el.dataset.key === key);
				(next ?? content.querySelector<HTMLButtonElement>('.condition-tab[aria-pressed=true]'))?.focus({
					preventScroll: true,
				});
				announce(settings.state.warning || (pinned ? 'Project unpinned' : 'Project pinned'));
			});
		},
		'pin',
	);
	control.setAttribute('aria-pressed', String(pinned));
	control.dataset.key = projectKey(workspace, id) ?? '';
	return control;
}
function clearFilters() {
	browserPage = {...initialPage(), descending: browserPage.descending, sort: browserPage.sort};
	render();
	content.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
}

function openEncryption() {
	if (listing || syncing || document.querySelector('dialog[open]')) return;
	const {dialog, dismiss} = transientDialog('encryption-dialog', 'Library encryption');
	const choices = group('dialog-body');
	const add = (label: string, detail: string, request: VaultRequest, glyph: Icon) => {
		const option = button(
			'',
			() => {
				dismiss();
				launch('vault', request);
			},
			'setup-choice',
			glyph,
		);
		option.setAttribute('aria-label', label);
		option.setAttribute('aria-description', detail);
		option.append(group('', node('strong', '', label), node('span', '', detail)), icon('right'));
		choices.append(option);
	};
	if (workspace?.vault) {
		add(
			workspace.locked ? 'Unlock library' : 'Library details',
			workspace.locked
				? 'Enter your passphrase to open this worktree’s saved files.'
				: 'See the active worktree and its file links.',
			{action: 'info'},
			'hide',
		);
		if (!workspace.locked) {
			add(
				'Verify saved files',
				'Check encrypted data for all profiles in this workspace. No files are restored or changed.',
				{action: 'verify'},
				'scan',
			);
			add(
				'Back up this workspace…',
				'Create an independent encrypted copy of all its saved files.',
				{action: 'backup'},
				'archive',
			);
		}
	} else if (workspace) {
		add(
			'Encrypt library…',
			'Copy this library into a new encrypted folder. The original stays in plaintext.',
			{action: 'encrypt'},
			'store',
		);
	}
	add('Create encrypted library…', 'Start with a new library and worktree.', {action: 'create'}, 'plus');
	add(
		'Link worktree…',
		'Connect another worktree to an encrypted library. Files stay separate until you share them.',
		{action: 'link'},
		'drive',
	);
	add(
		'Recover encrypted backup…',
		'Open a verified backup in a new encrypted library.',
		{action: 'recover'},
		'restore',
	);
	choices.append(
		node(
			'p',
			'muted',
			'Anyone with the library key can decrypt the entire library. Use separate libraries for people you don’t trust with every file.',
		),
	);
	dialog.append(
		group('dialog-head', icon('hide'), node('h2', '', 'Library encryption')),
		choices,
		group('dialog-actions', button('Close', dismiss)),
	);
	document.body.append(dialog);
	dialog.showModal();
}

function libraryView() {
	if (workspaceError) {
		content.append(heading('Project library', ''));
		problem(workspaceError);
		return;
	}
	if (!workspace) {
		content.append(setupPanel());
		return;
	}
	if (workspace.locked) {
		content.append(
			heading('Project library', ''),
			group(
				'locked-library',
				note(
					'Encrypted library locked',
					'Unlock to browse saved files for this worktree. Sleep, switching workspaces and closing Repo Lib clear the key.',
					'hide',
				),
				button('Unlock library', () => launch('vault', {action: 'info'}), 'primary'),
			),
		);
		return;
	}
	const actions = group(
		'tool-actions',
		button('Clone repository', () => launch('clone'), 'link', 'git'),
		button('Add project', () => launch('register'), workspace.projects.length ? '' : 'primary', 'plus'),
	);
	if (workspace.archivedCount)
		actions.prepend(
			button(`Archived projects (${workspace.archivedCount})`, () => launch('unarchiveProject'), 'link', 'archive'),
		);
	if (!workspace.projects.length) {
		content.append(
			heading('Project library', '', actions),
			note(
				workspace.archivedCount ? 'No active projects' : 'Add your first project',
				workspace.archivedCount
					? 'Unarchive a project to include it in checks and backups again, or choose another Git checkout.'
					: 'Choose one or more Git projects inside your worktree. Registering them leaves your files untouched.',
			),
		);
		return;
	}
	const {projects, activeProfiles} = workspace;
	const profiles = new Map(projects.map((id, i) => [id, activeProfiles[i]!]));
	const pinned = pinnedProjects();
	const attention = new Set<string>();
	const inSync = new Set<string>();
	const empty = new Set<string>();
	let unavailable = 0;
	for (const [id, check] of checks) {
		if (check === null) unavailable++;
		if (check === null || check.attention) attention.add(id);
		else if (check.files.length) inSync.add(id);
		else empty.add(id);
	}
	const scanned = checks.size - unavailable;
	const unchecked = projects.length - checks.size;
	const scan = button('Check projects', () => void checkProjects(), 'primary', 'scan');
	scan.title = 'Compare saved files with local worktrees. No downloads or file changes.';
	actions.append(scan);
	const status = checks.size
		? [
				scanned + ' of ' + projects.length + ' checked',
				...(unavailable ? [unavailable + ' unavailable'] : []),
				lastScan || 'This session',
			].join(' · ')
		: 'Check saved files against local worktrees. No downloads or file changes.';
	const checkStatus = group('lead check-status', icon(checks.size ? 'clock' : 'drive'), node('span', '', status));
	if (checks.size && unchecked)
		checkStatus.append(
			button('Check remaining (' + unchecked + ')', () => void checkProjects('remaining'), 'small link'),
		);
	if (unavailable)
		checkStatus.append(
			button('Retry unavailable (' + unavailable + ')', () => void checkProjects('unavailable'), 'small link'),
		);
	const filters: FilterOption[] = [['all', 'All projects', projects.length]];
	if (checks.size) {
		filters.push(['attention', 'Needs review', attention.size], ['same', 'In sync', inSync.size]);
		if (unavailable) filters.push(['blocked', 'Unavailable', unavailable]);
		if (empty.size) filters.push(['empty-result', 'No stored files', empty.size]);
		if (unchecked) filters.push(['unchecked', 'Not checked', unchecked]);
	}
	filters.push(['pinned', 'Pinned', pinned.size]);
	if (!filters.some(([id]) => id === browserPage.filter)) browserPage.filter = 'all';
	let matches: readonly string[] = [];
	const filtered = button('', () => void checkProjects(new Set(matches)), 'small link');
	filtered.title = 'Check every matching project across all pages. Other results stay in place.';
	checkStatus.append(filtered);
	const browse = listView({
		files: false,
		onResults: results => {
			matches = results;
			filtered.hidden = results.length === 0 || results.length === projects.length;
			filtered.textContent = 'Check matches (' + results.length + ')';
		},
		state: browserPage,
		hint: searchHint(),
		items: projects,
		clearFilters,
		save: saveSession,
		...(scanned
			? {
					matchedFile: (id: string, terms: string[]) => checks.get(id)?.matches(terms).next().value,
				}
			: {}),
		projectLabel: id => (id === '.' ? projectName(id) : id),
		sortPinned: id => pinned.has(id),
		sortItems: (a, b) => compareProjects(a, b, checks, browserPage.sort),
		filter: id => {
			switch (browserPage.filter) {
				case 'pinned':
					return pinned.has(id);
				case 'attention':
					return attention.has(id);
				case 'same':
					return inSync.has(id);
				case 'blocked':
					return checks.get(id) === null;
				case 'empty-result':
					return empty.has(id);
				case 'unchecked':
					return !checks.has(id);
				default:
					return true;
			}
		},
		render: id => {
			let match: string | undefined;
			let fileQuery = '';
			const item = node('button', 'project');
			item.type = 'button';
			item.dataset.project = id;
			item.oncontextmenu = event => {
				event.preventDefault();
				void api.checkoutMenu(id);
			};
			item.onclick = () => void openProject(id, 'project', match ? {query: fileQuery} : {});
			const summary = checks.get(id);
			const name = group('project-copy', node('h3', '', visiblePath(projectName(id))));
			name.title = visiblePath(id === '.' ? projectName(id) : id);
			if (id.includes('/')) name.append(node('span', 'path', visiblePath(id)));
			const active = summary?.profile ?? profiles.get(id)!;
			const profileName = node('span', 'library-profile', active);
			profileName.title = active === 'Shared' ? 'Base files shared across profiles' : active + ' profile';
			if (active === 'Shared' && workspace?.vault) profileName.textContent = 'Base profile';
			const {kind, label, glyph} = projectStatus(summary);
			const result =
				kind === 'different'
					? button(label, () => void openProject(id, 'project', {attention: true}), 'project-result different', glyph)
					: group('project-result ' + kind, icon(glyph), label);
			if (summary) result.title = 'Checked locally at ' + localTime(summary.checkedAt);
			result.append(icon(kind === 'different' ? 'arrow' : 'right'));
			const meta = group('project-meta', icon('layers'), profileName);
			if (summary) {
				const n = summary.files.length;
				meta.append(node('span', 'saved-count', n + (n === 1 ? ' file' : ' files')));
			}
			item.append(projectIcon(id), name, meta);
			const entry = group('project-entry', item, pinButton(id, pinned.has(id), render));
			// A cached difference only opens a fresh, filtered inspection. It cannot approve or reveal a file.
			if (kind === 'different') {
				const hint = 'Check again and show files that need review.';
				result.setAttribute('aria-label', label + ' in ' + visiblePath(id));
				result.setAttribute('aria-description', hint);
				result.title = hint + ' ' + result.title;
				entry.append(result);
			} else item.append(result);
			return {
				row: entry,
				showMatch(file, query) {
					fileQuery = query;
					if (file === match) return;
					match = file;
					item.querySelector('.file-match')?.remove();
					if (file) {
						const label = visiblePath(file);
						const path = node('span', 'path', label);
						path.title = label;
						meta.after(group('file-match', icon('file'), path));
					}
				},
			};
		},
	});
	const layouts = group('layouts');
	layouts.setAttribute('role', 'group');
	layouts.setAttribute('aria-label', 'Project layout');
	for (const layout of ['grid', 'list'] as const) {
		const toggle = iconButton(layout === 'grid' ? 'Grid view' : 'List view', layout, () => {
			void settings.layout({projectLayout: layout});
			browse.list.dataset.layout = layout;
			for (const control of layouts.querySelectorAll('button'))
				control.setAttribute('aria-pressed', String(control === toggle));
		});
		toggle.setAttribute('aria-pressed', String(layout === settings.preferences.projectLayout));
		layouts.append(toggle);
	}
	browse.list.dataset.layout = settings.preferences.projectLayout;
	browse.controls.append(layouts);
	content.append(
		heading(group('section-title', node('h1', '', 'Project library'), browse.count), checkStatus, actions),
		group('library-tools', filterTabs(browserPage, 'Filter projects', filters, browse.reset), browse.controls),
		browse.list,
		browse.pager,
	);
}

async function checkProjects(scope: 'all' | 'remaining' | 'unavailable' | ReadonlySet<string> = 'all') {
	if (!workspace || listing || syncing || document.querySelector('dialog[open]')) return;
	// The underlying scan reports in workspace order even when the list is sorted differently.
	const selected = workspace.projects.filter(id => {
		if (scope === 'all') return true;
		if (scope === 'remaining') return !checks.has(id);
		if (scope === 'unavailable') return checks.get(id) === null;
		return scope.has(id);
	});
	if (!selected.length) return;
	listing = true;
	++generation;
	let stopped = false;
	const {dialog, dismiss} = transientDialog('scan-dialog', 'Checking projects');
	const progress = node('progress');
	progress.value = 0;
	progress.max = selected.length;
	const detail = node('p', 'path');
	const stop = () => {
		if (stopped) return;
		stopped = true;
		cancel.disabled = true;
		cancel.textContent = 'Stopping…';
		void api.cancel();
	};
	const cancel = button('Stop checking', stop);
	dialog.oncancel = e => {
		e.preventDefault();
		stop();
	};
	dialog.append(
		group('dialog-head', icon('scan'), node('h2', '', 'Checking projects locally')),
		group(
			'dialog-body',
			node('p', 'muted', 'Only saved files in each active profile are compared. No Git fetch or file changes.'),
			progress,
			detail,
		),
		group('dialog-actions', cancel),
	);
	document.body.append(dialog);
	dialog.showModal();
	if (scope === 'all') checks.clear();
	const unsubscribe = api.onProgress(event => {
		if (event.kind !== 'busy' || stopped) return;
		progress.value++;
		detail.textContent = progress.value + ' / ' + selected.length + ' · ' + visiblePath(event.message);
	});
	try {
		const result = await api.run('checkProject', undefined, {projects: selected});
		if (revoked) return;
		if (result.status === 'failed') throw new Error(result.message);
		result.checks?.forEach((check, index) => checks.set(selected[index]!, indexCheck(check)));
		stopped ||= result.status === 'cancelled';
		const scanned = result.checks?.length ?? 0;
		lastScan =
			(stopped
				? `Stopped after ${scanned} of ${selected.length} at `
				: scope === 'all'
					? 'Last scan at '
					: `Updated ${scanned} at `) + localTime(new Date());
		if (stopped)
			announce(
				checks.size
					? 'Check stopped. Completed results are still available.'
					: 'Check stopped before any results were ready.',
			);
	} catch {
		checks.clear();
		lastScan = 'Check interrupted';
		announce('Could not finish checking. Reload the workspace and try again.');
	} finally {
		unsubscribe();
		listing = false;
		await reload();
		dismiss();
		content.focus({preventScroll: true});
	}
}

function problem(message: string) {
	content.append(
		node('p', 'alert trouble', message),
		button('Reload workspace', () => void reload(), '', 'refresh'),
	);
}
function projectView() {
	const location = project === '.' ? workspace?.worktreeRoot : project.includes('/') ? project : '';
	const config = group(
		'tool-actions project-config',
		button('Repository settings', () => void openProject(project, 'remotes'), 'link', 'git'),
		button(
			'Review defaults',
			() => {
				settings.go('general', project);
				route('settings');
			},
			'link',
			'settings',
		),
	);
	if (workspace?.vault) {
		const join = button('Join shared file…', () => launch('vault', {action: 'join', file: ''}), 'link', 'drive');
		join.title = 'Choose a file shared by another worktree for this project. Your local files stay untouched.';
		config.append(join);
	}
	if (!loadError && !workspaceError && !listing)
		config.append(button('Project location…', () => void api.checkoutMenu(project), 'link', 'folder'));
	config.append(button('Archive project…', () => launch('archiveProject'), 'link', 'archive'));
	const title = node('h1', '', visiblePath(projectName(project)));
	title.title = title.textContent;
	const name = group('project-title', projectIcon(project), title, pinButton(project, pinnedProjects().has(project)));
	content.append(heading(name, location ? visiblePath(location) : '', config));
	if (listing) {
		content.append(
			group(
				'actionbar',
				node('p', 'busy', 'Comparing saved files locally…'),
				button('Cancel listing', () => void api.cancel(), 'small'),
			),
		);
		return;
	}
	if (workspaceError || loadError) {
		if (!workspaceError && workspace?.projects.includes(project)) {
			content.append(
				node('p', 'alert trouble', loadError),
				note(
					'Missing checkout?',
					'Re-clone tracked source from its saved address, or reconnect a checkout you moved. Both leave private files for a separate restore. You can also archive the project to leave it out of backups.',
					'git',
					button('Reload workspace', () => void reload(), '', 'refresh'),
					button('Re-clone project…', () => launch('recloneProject'), '', 'git'),
					button('Reconnect moved project…', () => launch('moveProject'), '', 'folder'),
				),
			);
		} else problem(workspaceError || loadError);
		return;
	}
	if (feedback?.project === project) {
		const notice = group(
			'profile-feedback',
			icon('check'),
			group('', node('strong', '', feedback.title), node('span', '', feedback.detail)),
		);
		notice.setAttribute('role', 'status');
		const close = button(
			'×',
			() => {
				feedback = undefined;
				notice.remove();
			},
			'icon-button',
		);
		close.setAttribute('aria-label', 'Dismiss status');
		notice.append(close);
		content.append(notice);
	}
	if (!profile || !inspection) {
		problem('Stored files are unavailable. Reload to check again.');
		return;
	}
	const snapshot = inspection;
	const localProfile = profile;
	const tool = (label: string, command: Command, glyph: Icon, hint: string, cls = '') => {
		const item = button(label, () => launch(command), cls, glyph);
		item.title = hint;
		return item;
	};
	config.replaceWith(
		group(
			'tool-actions',
			tool(
				'Discover new',
				'discover',
				'scan',
				'Find new untracked files that are not ignored or already stored.',
				'link',
			),
			tool('Add folder', 'addFolder', 'folder', 'Choose folders to review, including ignored files.'),
			tool('Add files', 'addFiles', 'plus', 'Choose untracked files, including ignored files.', 'primary'),
		),
	);
	const toolbar = node('aside', 'sync-tools');
	toolbar.setAttribute('aria-label', 'Project controls');
	toolbar.append(
		profileBar(profile, snapshot.rows.length, request => launch('profile', request), !!workspace?.vault),
		group(
			'sync-actions',
			node('h2', '', 'Sync project'),
			...(snapshot.rows.some(row => row.linked && row.condition !== 'tracked' && row.condition !== 'blocked')
				? [syncButton('Sync linked files', 'linked', () => launch('vault', {action: 'sync', file: ''}))]
				: []),
			syncButton('Refresh stored', 'push', () => launch('push')),
			syncButton('Restore', 'pull', () => launch('pull')),
			tool('Restore files only', 'restore', 'file', 'Review private files without fetching or updating Git.', 'small'),
			node('p', 'muted', 'Choose Restore files only to leave Git unchanged. Project reviews include hidden files.'),
		),
		config,
	);
	const files = group('project-files');
	// Project-wide controls stay within keyboard reach even on a full page of files.
	content.append(group('project-workspace', toolbar, files));
	if (!snapshot.rows.length) {
		files.append(
			headerBar('Stored files', 0),
			note(
				'No stored files yet',
				'Use Add files for ignored files like .env. Discover new finds only untracked files that Git does not ignore.',
				'archive',
			),
		);
		return;
	}
	const prefs = reviewFor(settings.preferences, projectKey(workspace, project));
	files.append(
		...fileBrowser(snapshot.rows, localProfile, browserPage, searchHint(), saveSession, {
			onFilter: files => {
				snapshot.filtered = files;
			},
			change: (action, target) => launch('profile', {action, target}),
			location: file => void api.checkoutMenu(project, file),
			saved: (command, file) => launch(command, {file}),
			...(workspace?.vault && {
				link: (action: 'share' | 'detach' | 'sync', file: string) => launch('vault', {action, file}),
			}),
			compare: (file, scope, linked) =>
				openComparison(
					file,
					scope,
					prefs.layout,
					() => api.compare(snapshot.id, file),
					(command, action) =>
						launch(command, undefined, {
							file,
							action,
							linked,
							profileId: localProfile.overrides.includes(file)
								? localProfile.profiles.find(p => p.active)?.id
								: undefined,
						}),
					() => void reload(),
					linked
						? () =>
								launch('vault', {action: 'sync', file}, {file, action: 'linked', linked: true, profileId: undefined})
						: undefined,
				),
			clearFilters,
			full: () => void openProject(project, 'project', {full: true}),
		}),
	);
	const at = checks.get(project)?.checkedAt;
	const guide = node('details', 'sync-guide');
	guide.append(
		node('summary', '', 'How do I sync files?'),
		node(
			'p',
			'',
			'Refresh stored copies worktree changes to the library. Restore checks Git first. Choose Restore files only to skip Git updates and tracked files. Open a row to restore or remove one saved copy.',
		),
		node(
			'p',
			'',
			'Use Add files or Add folder for ignored files. Discover new suggests only untracked, non-ignored files. Open a row to manage its profile scope.',
		),
	);
	files.append(
		group('comparison-note', node('span', '', at ? 'Checked locally at ' + localTime(at) : 'Local comparison'), guide),
	);
}
async function restoreFromRepository() {
	const key = workspace?.key;
	const id = project;
	if (!key || !repository?.ready || view !== 'remotes') return;
	// Return to the project for the ordinary live Git check and file review.
	// Local repository settings can be stale even when they look ready.
	await openProject(id);
	if (workspace?.key === key && project === id && inspection && !workspaceError && !loadError) launch('pull');
}

function returnToFiles() {
	const previous = positions.at(-1);
	if (previous?.view === 'project' && previous.id === project) navigateHistory(positions);
	else void openProject(project);
}

function repositoryView() {
	const refresh = button('Check again', () => void openProject(project, 'remotes'), '', 'refresh');
	refresh.disabled = listing || !!workspaceError;
	refresh.title = 'Read the local branch and Git remotes again without fetching';
	content.append(
		button('Project files', returnToFiles, 'link back', 'back'),
		heading('Repository settings', visiblePath(project), refresh),
	);
	if (listing) {
		content.append(node('p', 'muted', 'Reading local Git configuration…'));
		return;
	}
	if (!repository || workspaceError || loadError) {
		problem(workspaceError || loadError || 'Repository settings unavailable.');
		return;
	}
	const info = repository;
	const upstream = button('Set upstream', () => launch('setUpstream'));
	upstream.disabled = !!info.upstreamHint;
	if (info.upstreamHint) upstream.title = info.upstreamHint;
	const source = button('Choose restore source', () => launch('chooseRemote'));
	source.disabled = !info.remotes.some(remote => remote.selectable && !remote.selected);
	const actions = group('tool-actions', source, upstream);
	if (info.ready) {
		const restore = button('Check and restore…', () => void restoreFromRepository(), '', 'restore');
		restore.title = 'Check the remote for updates and start a fresh Restore review in Project files';
		actions.append(restore);
	}
	const tracking = node('p', 'message muted branch-distance');
	if (info.upstream) {
		const counts = info.distance;
		if (!counts) tracking.textContent = 'Commit counts unavailable from local history.';
		else {
			const {ahead, behind} = counts;
			const state =
				!ahead && !behind
					? 'Up to date'
					: [ahead && ahead + ' ahead', behind && behind + ' behind'].filter(Boolean).join(' · ');
			tracking.textContent =
				(ahead && behind ? 'Diverged · ' : '') + state + ' · Based on local Git refs. No fetch performed.';
			if (ahead && behind) tracking.classList.add('warn');
		}
	}
	const row = (label: string, value: string) =>
		group('detail-line', node('strong', '', label), node('span', 'path', visiblePath(value)));
	const branch = info.remotes.find(remote => remote.branchRemote && remote.primary);
	content.append(
		headerBar('Tracked source'),
		group(
			'panel',
			row('Local branch', info.branch ?? 'Detached HEAD'),
			row('Upstream branch', info.upstream ?? 'No resolved upstream'),
			...(info.upstream ? [tracking] : []),
			row('Restore source', info.source ?? 'None selected'),
			...(info.source && branch && !branch.selected ? [row('Branch fetch URL', branch.address)] : []),
			node('p', 'message ' + (info.ready ? 'success' : 'info'), info.status),
			actions,
			...(info.upstreamHint ? [node('p', 'muted help-copy upstream-hint', info.upstreamHint)] : []),
		),
	);
	remoteUrls(info.remotes);
}

function remoteUrls(remotes: NonNullable<Outcome['repository']>['remotes']) {
	const heading = headerBar('Fetch URLs', remotes.length);
	heading.append(button('Add remote', () => launch('addRemote'), '', 'plus'));
	content.append(heading);
	if (!remotes.length) {
		content.append(node('p', 'muted', 'No Git remotes configured.'));
		return;
	}
	const list = group('panel');
	const pager = group('pager');
	const row = (remote: (typeof remotes)[number]) => {
		const name = visiblePath(remote.name);
		const url = visiblePath(remote.address);
		const address = node('span', 'path', url);
		const line = group('detail-line fetch-url', node('strong', '', name), address);
		line.tabIndex = -1;
		if (remote.branchRemote && remote.primary)
			address.append(node('span', 'remote-source branch-remote', 'Branch remote'));
		if (!remote.primary) address.append(node('span', 'remote-source secondary-url', 'Additional URL'));
		if (!remote.selectable) address.append(node('span', 'remote-source', 'Update this URL in Git before using it.'));
		else if (remote.selected) address.append(node('span', 'remote-source', 'Restore source'));
		else {
			const use = button(
				'Use as source',
				() => launch('chooseRemote', {remote: remote.name, address: remote.address}),
				'link',
			);
			use.setAttribute('aria-label', 'Use as source for Restore — ' + name + ' — ' + url);
			line.append(use);
		}
		return line;
	};
	const state = browserPage;
	if (remotes.length < 5 && !state.query && state.filter === 'all') {
		list.append(...remotes.map(row));
		content.append(list);
		return;
	}
	const search = searchInput('Filter remote names and URLs', 'Filter remote names and URLs', 'text-input');
	search.value = state.query;
	const filter = node('select');
	filter.setAttribute('aria-label', 'Show fetch URLs');
	filter.add(new Option('All URLs', 'all'));
	filter.add(new Option('Branch remote', 'branch'));
	filter.add(new Option('Restore source', 'source'));
	if (state.filter === 'additional' || remotes.some(remote => !remote.primary))
		filter.add(new Option('Additional URLs', 'additional'));
	if (state.filter === 'unusable' || remotes.some(remote => !remote.selectable))
		filter.add(new Option('Needs repair', 'unusable'));
	filter.value = state.filter;
	const count = node('span', 'muted');
	count.setAttribute('role', 'status');
	const clear = button(
		'Clear filters',
		() => {
			search.value = '';
			filter.value = 'all';
			update();
			search.focus();
		},
		'small link',
	);
	const keys = remotes.map(remote => searchKey(remote.name + ' ' + remote.address));
	const pageSize = 20;
	let matches = remotes;
	function draw() {
		const pages = Math.ceil(matches.length / pageSize);
		state.page = Math.max(0, Math.min(state.page, pages - 1));
		const first = state.page * pageSize;
		list.replaceChildren(...matches.slice(first, first + pageSize).map(row));
		list.hidden = !matches.length;
		paginate(pager, state.page, pages, step => {
			state.page += step;
			draw();
			list.querySelector<HTMLElement>('.fetch-url')?.focus();
		});
	}
	function update(reset = true) {
		if (reset) state.page = 0;
		state.query = search.value;
		state.filter = filter.value;
		const terms = searchTerms(state.query);
		matches = remotes.filter((remote, index) => {
			if (state.filter === 'source' && !remote.selected) return false;
			if (state.filter === 'branch' && !remote.branchRemote) return false;
			if (state.filter === 'additional' && remote.primary) return false;
			if (state.filter === 'unusable' && remote.selectable) return false;
			return terms.every(term => keys[index]!.includes(term));
		});
		clear.hidden = !state.query && state.filter === 'all';
		count.textContent = matches.length ? matches.length + ' of ' + remotes.length : 'No matching remotes.';
		draw();
	}
	search.oninput = filter.onchange = () => update();
	search.onkeydown = event => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === 'Escape' && !clear.hidden) {
			event.preventDefault();
			if (!search.value) filter.value = 'all';
			search.value = '';
			update();
		} else if (event.key === 'ArrowDown' && matches.length) {
			event.preventDefault();
			list.querySelector<HTMLElement>('.fetch-url')?.focus();
		}
	};
	list.onkeydown = event => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const line = document.activeElement?.closest('.fetch-url');
		if (!line || !['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(event.key)) return;
		event.preventDefault();
		const target =
			event.key === 'Escape'
				? search
				: event.key === 'Home'
					? list.firstElementChild
					: event.key === 'End'
						? list.lastElementChild
						: event.key === 'ArrowUp'
							? (line.previousElementSibling ?? search)
							: line.nextElementSibling;
		if (target instanceof HTMLElement) target.focus();
	};
	update(false);
	content.append(group('remote-filter', search, filter, count, clear), list, pager);
}

function settingsView() {
	content.append(
		heading('Workspace details', '', settings.identity()),
		settings.render(workspace, !workspace && !workspaceError ? setupPanel() : undefined),
	);
	if (workspaceError) problem(workspaceError);
}
function activityView() {
	content.append(
		heading(
			'Session activity',
			'The last 30 operations in this window. Closing the window or switching workspaces clears the list.',
		),
	);
	if (!history.length) {
		content.append(
			note('No operations this session', 'Setup, file additions, refreshes and restores will appear here.', 'activity'),
		);
		return;
	}
	content.append(
		activityPanel(
			history,
			workspace?.projects ?? [],
			id => void openProject(id),
			() => {
				history.length = 0;
				activityState = initialActivity();
				forgetPositions(entry => entry.view === 'activity');
				render();
				content.focus({preventScroll: true});
			},
			activityState,
		),
	);
}
const lightMode = window.matchMedia('(prefers-color-scheme: light)');
function applyAppearance() {
	const theme = settings.preferences.theme;
	document.documentElement.dataset.theme = theme === 'System' ? (lightMode.matches ? 'Light' : 'Dark') : theme;
}
lightMode.onchange = applyAppearance;
function preferencesChanged() {
	if (!settings.preferences.restoreSession || !settings.state.session) pendingResume = undefined;
	applyAppearance();
	$('sidebar').hidden = settings.preferences.sidebarHidden;
	$('toggle-sidebar').setAttribute('aria-expanded', String(!$('sidebar').hidden));
	const key = $('quick').querySelector('kbd')!;
	key.textContent = settings.keyLabel('quick').replaceAll(' ', '');
	key.toggleAttribute('data-long', key.textContent.length > 6);
	$('quick').title = 'Quick switcher · ' + settings.keyLabel('quick');
	$('refresh').title = 'Reload workspace · ' + settings.keyLabel('reload');
	renderProjectNav();
}
// Reload keeps the old view mounted until the workspace is known. Disable
// its navigation immediately so a click cannot silently disappear.
function updateNavigationState() {
	for (const action of document.querySelectorAll<HTMLButtonElement>(
		'#sidebar button, .topbar button, .app-prompt button',
	))
		action.disabled = listing || syncing || (action.id === 'vault-lock' && !!action.hidden);
}
function renderProjectNav() {
	const nav = $('project-nav');
	const projects = workspace?.projects ?? [];
	const pinned = pinnedProjects();
	const scroll = nav.scrollTop;
	nav.hidden = !projects.length;
	nav.replaceChildren();
	const section = (label: string, ids: string[]) => {
		if (!ids.length) return;
		nav.append(node('div', 'side-label', label));
		const selected = view === 'project' || view === 'remotes';
		const visible = ids.slice(0, 50);
		if (selected && ids.includes(project) && !visible.includes(project)) visible[visible.length - 1] = project;
		for (const id of visible) {
			const label = visiblePath(id === '.' ? projectName(id) : id);
			const item = button('', () => void openProject(id), 'project-shortcut');
			item.append(projectIcon(id), node('span', 'sidebar-name', label));
			item.title = label;
			item.oncontextmenu = event => {
				event.preventDefault();
				void api.checkoutMenu(id);
			};
			const check = checks.get(id);
			if (check === null || check?.attention) {
				const status = projectStatus(check);
				item.append(node('span', 'side-status ' + status.kind));
				item.title += ' · ' + status.label;
				item.setAttribute('aria-label', item.title);
			}
			if (selected && project === id) item.setAttribute('aria-current', 'page');
			nav.append(item);
		}
		if (ids.length > visible.length) {
			const all = button('View all projects', () => route('library'), 'project-shortcut');
			nav.append(all);
		}
	};
	section(
		'Pinned',
		projects.filter(id => pinned.has(id)),
	);
	section(
		'Projects',
		projects.filter(id => !pinned.has(id)),
	);
	nav.scrollTop = scroll;
	const selected = nav.querySelector<HTMLElement>('[aria-current]');
	if (selected) {
		const frame = nav.getBoundingClientRect(),
			rect = selected.getBoundingClientRect();
		if (rect.bottom > frame.bottom || rect.top < frame.top) selected.scrollIntoView({block: 'nearest'});
	}
	const switcher = $<HTMLButtonElement>('workspaces');
	switcher.hidden = !workspace;
	$('workspace-name').textContent = workspace?.name ?? '';
	switcher.title = workspace
		? `Worktree: ${visiblePath(workspace.worktreeRoot)}\nLibrary: ${visiblePath(workspace.libraryRoot)}`
		: '';
	updateNavigationState();
}
function openWorkspaces() {
	if (!workspace || listing || syncing || document.querySelector('dialog[open]')) return;
	workspaceSwitcher(workspace, action => launch('workspace', action));
}
function openQuick() {
	if (listing || syncing || document.querySelector('dialog[open]')) return;
	const projects = workspace?.projects ?? [];
	const pinned = pinnedProjects();
	const ordered = [...projects.filter(id => pinned.has(id)), ...projects.filter(id => !pinned.has(id))];
	const actions: Choice[] = [];
	const action = (label: string, glyph: Icon, run: () => void, hint = '') => actions.push({label, glyph, run, hint});
	const go = (section: Parameters<Settings['go']>[0]) => () => {
		settings.go(section);
		route('settings');
	};
	const fromLibrary = (command: 'clone' | 'register' | 'checkProject') => () => {
		route('library');
		if (command === 'checkProject') void checkProjects();
		else launch(command);
	};
	if (view === 'project' && !loadError && inspection) {
		action('Add files', 'plus', () => launch('addFiles'), settings.keyLabel('addFiles'));
		action('Add folder', 'folder', () => launch('addFolder'));
		action('Discover new files', 'scan', () => launch('discover'), settings.keyLabel('discover'));
		action('Refresh stored files', 'store', () => launch('push'), 'Worktree → Library');
		action('Restore files', 'restore', () => launch('pull'), 'Check Git, then restore private files');
		action('Restore files only', 'file', () => launch('restore'), 'Leave Git unchanged');
		action('New profile', 'layers', () => launch('profile', {action: 'create'}));
		action('Repository settings', 'git', () => void openProject(project, 'remotes'));
		if (workspace?.vault) {
			action('Join shared file', 'drive', () => launch('vault', {action: 'join', file: ''}));
			if (inspection.rows.some(row => row.linked && row.condition !== 'tracked' && row.condition !== 'blocked'))
				action('Sync linked files', 'sync', () => launch('vault', {action: 'sync', file: ''}), 'Worktree ↔ Library');
		}
	}
	if (view === 'remotes' && !loadError && repository) {
		action('Project files', 'folder', returnToFiles);
		action('Add remote', 'plus', () => launch('addRemote'));
		if (repository.remotes.some(remote => remote.selectable && !remote.selected))
			action('Choose restore source', 'git', () => launch('chooseRemote'));
		if (!repository.upstreamHint) action('Set upstream', 'git', () => launch('setUpstream'));
		if (repository.ready)
			action('Check and restore…', 'restore', () => void restoreFromRepository(), 'Check the remote for updates');
	}
	action('Project library', 'library', () => route('library'), settings.keyLabel('library'));
	action('Library encryption', 'hide', openEncryption, 'Create, link or recover an encrypted library');
	action(
		'Recover encrypted backup…',
		'restore',
		() => launch('vault', {action: 'recover'}),
		'Create a new encrypted library',
	);
	if (workspace) {
		action('Switch workspace', 'drive', openWorkspaces, 'Manage worktrees and libraries');
		action('Add workspace', 'plus', () => launch('workspace', {workspace: 'add'}));
		if (workspace.locked) action('Unlock library', 'hide', () => launch('vault', {action: 'info'}));
		else {
			if (workspace.vault) {
				action('Lock library', 'hide', () => launch('lock'));
				action(
					'Export encrypted backup…',
					'archive',
					() => launch('vault', {action: 'backup'}),
					'Active workspace only',
				);
				action(
					'Verify saved files',
					'scan',
					() => launch('vault', {action: 'verify'}),
					'Check encrypted data for this workspace',
				);
			} else {
				action('Encrypt library', 'store', () => launch('vault', {action: 'encrypt'}));
				action(
					'Export plaintext backup…',
					'archive',
					() => {
						go('backup')();
						launch('exportWorkspace');
					},
					'Active workspace only · Unencrypted',
				);
			}
			action('Add project', 'plus', fromLibrary('register'));
			action('Clone repository', 'restore', fromLibrary('clone'));
		}
		if (projects.length)
			action('Check projects', 'scan', fromLibrary('checkProject'), 'Find saved files across projects');
	}
	action('Session activity', 'activity', () => route('activity'), settings.keyLabel('activity'));
	action('Workspace details', 'settings', go('general'), 'Preferences and appearance');
	action('Keyboard shortcuts', 'keys', go('keys'));
	action('Updates', 'restore', go('updates'), 'Stable and Nightly');
	action('Backups', 'archive', go('backup'), 'Export and import');
	action('Help & logs', 'help', go('help'));
	action('Reload workspace', 'refresh', () => void reload(), settings.keyLabel('reload'));
	if (view === 'project' && !loadError && inspection && profile) {
		const current = profile.current;
		const available = ['Shared', ...profile.profiles.filter(entry => !entry.archived).map(entry => entry.name)];
		for (const target of available) {
			if (target !== current)
				action(
					'Switch profile to ' + target,
					'layers',
					() => launch('profile', {action: 'switch', target}),
					'Review project changes',
				);
		}
		const index = ordered.indexOf(project);
		for (let offset = 1; offset < ordered.length; offset++) {
			const id = ordered[(index + offset) % ordered.length]!;
			if (!checks.get(id)?.attention) continue;
			action(
				'Next project to review',
				'arrow',
				() => void openProject(id, 'project', {attention: true}),
				visiblePath(id),
			);
			break;
		}
	}
	quickSwitcher({
		projects: ordered,
		pinned,
		checks,
		actions,
		projectLabel: id => (id === '.' ? projectName(id) : id),
		open: (id, query) => void openProject(id, 'project', {query}),
		reviewProject: id => void openProject(id, 'project', {attention: true}),
		settings: term => settings.search(term, false, workspace),
		workspaces: workspace?.workspaces ?? [],
		switchWorkspace: target => launch('workspace', {workspace: 'switch', target}),
	});
}
function render() {
	content.replaceChildren();
	const crumb = $('breadcrumb');
	crumb.textContent =
		view === 'library'
			? workspace
				? 'Worktree · ' + visiblePath(base(workspace.worktreeRoot))
				: 'Getting started'
			: view === 'project'
				? visiblePath(project === '.' ? projectName(project) : project)
				: names[view];
	crumb.title = view === 'library' && workspace ? visiblePath(workspace.worktreeRoot) : crumb.textContent;
	$('home-crumb').hidden = view === 'library' || view === 'activity' || view === 'settings';
	for (const [id, target, direction, key] of [
		['go-back', positions.at(-1), 'Back', settings.state.mac ? '⌘[' : 'Alt+Left'],
		['go-forward', forward.at(-1), 'Forward', settings.state.mac ? '⌘]' : 'Alt+Right'],
	] as const) {
		const control = $(id);
		control.hidden = !target;
		const destination =
			target?.view === 'project'
				? visiblePath(target.id)
				: target?.view === 'remotes'
					? names.remotes + ' · ' + visiblePath(target.id)
					: target && names[target.view];
		control.title = destination ? direction + ' to ' + destination + ' · ' + key : '';
	}
	const lock = $<HTMLButtonElement>('vault-lock');
	lock.hidden = !workspace?.vault;
	lock.textContent = workspace?.locked ? 'Unlock' : 'Lock';
	lock.title = workspace?.locked ? 'Unlock library' : 'Lock library';
	lock.setAttribute('aria-label', lock.title);
	const backups = view === 'settings' && settings.backupsOpen;
	document.querySelectorAll<HTMLButtonElement>('[data-view], #backups').forEach(el => {
		const selected = backups ? el.id === 'backups' : el.dataset.view === view;
		el.classList.toggle('active', selected);
		if (selected) el.setAttribute('aria-current', 'page');
		else el.removeAttribute('aria-current');
	});
	renderProjectNav();
	if (view === 'library') libraryView();
	else if (view === 'project') projectView();
	else if (view === 'remotes') repositoryView();
	else if (view === 'settings') settingsView();
	else activityView();
	if (listing)
		for (const action of content.querySelectorAll<HTMLButtonElement>('.page-head button,.back')) action.disabled = true;
	$('refresh').title = 'Reload workspace · ' + settings.keyLabel('reload');
	saveSession();
}

function showRecovery(draft: Draft | undefined, interrupted: boolean, command?: Command) {
	const notice = $('recovery-notice');
	notice.hidden = !draft && !interrupted;
	if (notice.hidden) {
		$('recovery-title').textContent = '';
		$('recovery-detail').textContent = '';
		$('recover-draft').onclick = null;
		$('discard-draft').onclick = null;
		return;
	}
	const detail = $('recovery-detail');
	$('recovery-title').textContent = draft
		? `Unfinished form · ${titles[draft.command]}${draft.project ? ' · ' + visiblePath(draft.project) : ''}`
		: command
			? 'Interrupted · ' + titles[command]
			: 'Repo Lib reopened after an interruption';
	detail.textContent = interrupted
		? 'Check any completed changes. Nothing resumed automatically.'
		: 'Recover your last entries before typing into another form. Review each step again.';
	const recover = $('recover-draft');
	recover.hidden = !draft;
	recover.onclick = async () => {
		if (!draft || listing || syncing) return;
		if (draft.project) await openProject(draft.project, draft.command === 'profile' ? 'project' : 'remotes');
		else if (draft.command === 'init' || draft.command === 'clone' || draft.command === 'workspace') route('library');
		else {
			settings.go('backup');
			route('settings');
		}
		if (workspaceError || loadError || (draft.project && draft.project !== project)) {
			detail.textContent = 'Reload this workspace and check the project before recovering the form.';
			return;
		}
		launch(draft.command, draft.request, undefined, true);
	};
	const discard = $('discard-draft');
	discard.textContent = draft ? 'Discard' : 'Dismiss';
	discard.onclick = async () => {
		if (listing || syncing || discard.hasAttribute('disabled')) return;
		discard.setAttribute('disabled', '');
		try {
			if (draft && !(await api.discardDraft())) return;
			if (!draft) await api.acknowledge();
			showRecovery(undefined, false);
		} catch {
			detail.textContent =
				'Could not clear this notice on disk. Check access to the desktop data folder and try again.';
		} finally {
			discard.toggleAttribute('disabled', listing || syncing);
		}
	};
}
function launch(command: Command, request?: CommandRequest, focus?: ReviewTarget, recover = false) {
	if (listing || syncing || modal.open) return;
	feedback = undefined;
	syncing = true;
	receipt = undefined;
	question = undefined;
	const vault = command === 'vault' && isVaultRequest(request) ? request : undefined;
	active = {
		command,
		project:
			command !== 'workspace' &&
			command !== 'lock' &&
			(!vault || 'file' in vault) &&
			(view === 'project' || view === 'remotes')
				? project
				: '',
		messages: [],
		...(focus && {focus}),
	};
	$('operation-title').textContent = titles[command];
	$('operation-project').textContent =
		visiblePath(active.project || workspace?.name || 'Workspace') +
		(active.project && profile?.profiles.length && view === 'project' ? ' · ' + profile.current : '');
	if (request && 'workspace' in request)
		$('operation-title').textContent = {
			add: 'Add workspace',
			rename: 'Rename workspace',
			switch: 'Switch workspace',
			archive: 'Archive workspace',
			unarchive: 'Unarchive workspace',
		}[request.workspace];
	else if (vault)
		$('operation-title').textContent =
			vault.action === 'info' && workspace?.locked ? 'Unlock library' : vaultTitles[vault.action];
	else if (isProfileRequest(request))
		$('operation-title').textContent = {
			create: 'Create profile',
			duplicate: 'Duplicate profile',
			switch: 'Switch profile',
			rename: 'Rename profile',
			archive: 'Archive profile',
			unarchive: 'Unarchive profile',
			customize: 'Customize file',
			share: 'Share saved version',
			reset: 'Use shared version',
			list: 'Profiles',
		}[request.action];
	$('operation-icon').replaceChildren(icon(command === 'pull' || command === 'restore' ? 'restore' : 'archive'));
	$('operation-messages').replaceChildren();
	$('operation-prompt').replaceChildren();
	$('operation-state').textContent = 'Preparing…';
	modal.showModal();
	void execute(command, request, recover);
}
function clearSecret() {
	const input = modal.querySelector<HTMLInputElement>('input[type="password"]');
	if (input) input.value = '';
}
function stopButton() {
	return button('Cancel operation', async () => {
		clearSecret();
		$('operation-actions').replaceChildren(node('span', 'muted', 'Finishing active work…'));
		$('operation-prompt').replaceChildren();
		question = undefined;
		await api.cancel();
	});
}
async function execute(command: Command, request: CommandRequest | undefined, recover: boolean) {
	const running = active!;
	$('operation-state').textContent = ['addFiles', 'addFolder', 'push', 'discover', 'pull', 'restore'].includes(command)
		? 'Preparing file review…'
		: 'Working…';
	$('operation-actions').replaceChildren(stopButton());
	let outcome: Outcome;
	try {
		outcome = await api.run(command, running.project || undefined, request, recover);
	} catch (error) {
		outcome = {status: 'failed', message: errorText(error)};
	}
	clearSecret();
	if (revoked && outcome.reason !== 'partial output') {
		active = undefined;
		syncing = false;
		closeOperation();
		await reload();
		if (command !== 'lock') announce('Library locked. Check any completed changes before continuing.');
		return;
	}
	receipt = {
		title: $('operation-title').textContent ?? titles[command],
		project: running.project || outcome.project || '',
		time: new Date(),
		outcome,
		messages: running.messages,
	};
	history.unshift(receipt);
	if (history.length > 30) history.pop();
	active = undefined;
	question = undefined;
	syncing = false;
	if (outcome.status === 'completed' && command === 'lock') {
		view = 'library';
		await dismiss();
		return;
	}
	if (
		outcome.status === 'completed' &&
		command === 'vault' &&
		isVaultRequest(request) &&
		!('file' in request) &&
		request.action !== 'backup' &&
		request.action !== 'verify' &&
		(request.action !== 'info' || workspace?.locked)
	) {
		// Unlocking from Backups returns there without starting an export.
		if (request.action === 'info' && view === 'settings' && settings.backupsOpen) pendingResume = undefined;
		else view = 'library';
	}
	if (command === 'workspace' && request && 'workspace' in request && outcome.status === 'completed') {
		const message = running.messages.at(-1)?.message;
		if (request.workspace === 'switch' || request.workspace === 'add') view = 'library';
		await dismiss();
		if (message && !workspaceError) announce(message);
		return;
	}
	const noChanges =
		outcome.summary &&
		!outcome.summary.copied.length &&
		!outcome.summary.removed.length &&
		!outcome.summary.skipped.some(file => !file.endsWith(' (reserved)'));
	if (outcome.status === 'completed' && (command === 'profile' || noChanges)) {
		const messages = running.messages.filter(
			event => event.level !== 'success' || command === 'discover' || command === 'profile',
		);
		feedback = {
			project: running.project,
			title: command === 'profile' ? (messages.pop()?.message ?? 'Profile updated') : 'No private-file changes',
			detail: messages.map(event => event.message).join(' '),
		};
		await dismiss();
		return;
	}
	$('operation-state').replaceChildren(
		node(
			'strong',
			'pill ' + outcome.status,
			outcome.status === 'completed'
				? outcome.summary && !outcome.summary.copied.length && !outcome.summary.removed.length
					? 'No private-file changes'
					: 'Completed'
				: outcome.status === 'cancelled'
					? 'Cancelled'
					: 'Operation failed',
		),
	);
	$('operation-prompt').replaceChildren(counts(outcome));
	if (outcome.message) $('operation-prompt').append(node('p', 'message', outcome.message));
	const failedUnlock =
		outcome.status === 'failed' &&
		command === 'vault' &&
		isVaultRequest(request) &&
		request.action === 'info' &&
		workspace?.locked;
	if (outcome.status === 'failed' && !outcome.retryRemote && !failedUnlock) {
		const step =
			command === 'installUpdate'
				? 'Return to Updates to check again or download the installer from GitHub Releases.'
				: command === 'pull'
					? 'Check Repository settings and review any completed Git changes before trying again.'
					: command === 'importWorkspace' || command === 'exportWorkspace'
						? 'Check the private folders and matching Git checkouts before retrying.'
						: 'Review any completed changes, then reload the workspace before trying again.';
		$('operation-prompt').append(node('p', 'muted help-copy', step));
	}
	const done = button(outcome.installed ? 'Later' : 'Done', () => void dismiss(), outcome.installed ? '' : 'primary');
	const actions = $('operation-actions');
	actions.replaceChildren(done);
	const inCurrentProject = async () => {
		const original = workspace?.key;
		await dismiss();
		return (
			workspace?.key === original && !workspaceError && !loadError && (!running.project || project === running.project)
		);
	};
	if (failedUnlock) {
		const retry = button('Try unlocking again', async () => {
			retry.disabled = true;
			if ((await inCurrentProject()) && workspace?.locked) launch('vault', {action: 'info'});
		});
		actions.prepend(retry);
	} else if (outcome.draftAvailable) {
		const retry = button('Edit and retry', async () => {
			retry.disabled = true;
			if (await inCurrentProject()) launch(command, request, undefined, true);
		});
		actions.prepend(retry);
	} else if (outcome.status === 'failed' && command === 'pull' && running.project) {
		actions.prepend(
			button(
				'Repository settings',
				async () => {
					if ((await inCurrentProject()) && view === 'project') await openProject(project, 'remotes');
				},
				'',
				'git',
			),
		);
		actions.prepend(
			button('Restore files only', async () => {
				if ((await inCurrentProject()) && view === 'project') launch('restore', undefined, running.focus);
			}),
		);
		if (outcome.retryRemote)
			actions.prepend(
				button('Retry Restore', async () => {
					if ((await inCurrentProject()) && view === 'project') launch(command, undefined, running.focus);
				}),
			);
	}
	if (outcome.installed) {
		const {version} = outcome.installed;
		const open = async (relaunch: boolean) => {
			const controls = actions.querySelectorAll('button');
			for (const control of controls) control.disabled = true;
			try {
				await api.openInstalled(relaunch, version);
			} catch (error) {
				$('operation-state').textContent = errorText(error);
			} finally {
				for (const control of controls) control.disabled = false;
			}
		};
		actions.prepend(button('Show in folder', () => void open(false)));
		actions.append(button('Update and Restart', () => void open(true), 'primary'));
	}
	done.focus();
}
async function dismiss() {
	if (!receipt) return;
	const result = receipt.outcome;
	receipt = undefined;
	$('operation-actions').replaceChildren(node('span', 'muted', 'Refreshing workspace…'));
	if (result.project && result.status === 'completed') {
		rememberPosition();
		browserPage = initialPage();
		project = result.project;
		view = 'project';
	}
	await reload();
	closeOperation();
}
function closeOperation() {
	modal.close();
	// A closed operation can still contain private paths from the previous workspace.
	for (const id of [
		'operation-project',
		'operation-title',
		'operation-state',
		'operation-messages',
		'operation-prompt',
		'operation-actions',
	])
		$(id).replaceChildren();
}
function showQuestion(prompt: Prompt) {
	clearSecret();
	question = prompt;
	$('operation-state').textContent = 'Waiting for your choice';
	const field = $('operation-prompt');
	field.replaceChildren();
	const actions = $('operation-actions');
	const respond = async (value: Answer) => {
		if (question?.id !== prompt.id) return;
		const promptNodes = [...field.childNodes];
		const actionNodes = [...actions.childNodes];
		question = undefined;
		field.replaceChildren();
		actions.replaceChildren(stopButton());
		$('operation-state').textContent =
			prompt.kind === 'review' && Array.isArray(value) ? 'Applying selected changes…' : 'Working…';
		try {
			if (await api.answer(prompt.id, value)) return;
			throw new Error('This choice was not accepted. Review your selection and try again.');
		} catch (error) {
			if (!active || question || revoked) return;
			if (prompt.kind === 'secret') {
				showQuestion(prompt);
				$('operation-state').textContent = 'Passphrase not accepted. Try again or cancel.';
				return;
			}
			question = prompt;
			field.replaceChildren(...promptNodes);
			actions.replaceChildren(...actionNodes);
			$('operation-state').textContent = errorText(error);
			actions.querySelector('button')?.focus();
		}
	};
	const correction = () => {
		if (!prompt.canEdit) return [];
		const edit = button('Edit entries', () => {
			if (question?.id !== prompt.id || !active) return;
			active.messages.length = 0;
			$('operation-messages').replaceChildren();
			void respond({edit: true});
		});
		edit.title = 'Return to the first step with your text filled in. Choose options and review changes again.';
		return [edit];
	};
	if (prompt.kind === 'review') {
		const count =
			prompt.plan.create.length +
			prompt.plan.replace.length +
			(prompt.plan.publish?.length ?? 0) +
			(prompt.plan.remember?.length ?? 0) +
			prompt.plan.removeFromLibrary.length +
			(prompt.plan.removeFromWorktree?.length ?? 0);
		$('operation-state').replaceChildren(node('span', 'sr-only', 'Review file changes'));
		const cancel = button('Cancel', () => void respond(false));
		const selection = node('span', 'selection-count');
		selection.setAttribute('role', 'status');
		const apply = button('Apply', () => void respond(review.selectedFiles()), 'primary');
		const review = reviewPanel(
			prompt.plan,
			file => api.preview(prompt.id, file),
			selected => {
				selection.textContent = `${selected} of ${count} selected`;
				apply.textContent = `Apply ${selected} ${selected === 1 ? 'change' : 'changes'}`;
				if (prompt.plan.profileChange) {
					selection.textContent = count === 1 ? '1 file' : count + ' files · review together';
					apply.textContent = prompt.plan.profileChange.label;
				}
				apply.disabled = selected === 0;
			},
			reviewFor(settings.preferences, projectKey(workspace, active?.project ?? '')),
			active?.focus,
			inspection?.filtered &&
				profile &&
				(active?.command === 'push' || active?.command === 'pull' || active?.command === 'restore')
				? {files: inspection.filtered, rows: inspection.rows, profile}
				: undefined,
		);
		field.append(review.panel);
		actions.replaceChildren(selection, ...(review.selectionTools ? [review.selectionTools] : []), cancel, apply);
		cancel.focus();
		return;
	}
	const title = node('label', 'prompt-title', prompt.message);
	title.id = 'question-title';
	title.htmlFor = 'question-value';
	field.append(title);
	if (prompt.kind === 'confirm') {
		if (prompt.transfer) field.append(transferReview(prompt.transfer));
		const no = button('No', () => void respond(false));
		actions.replaceChildren(
			stopButton(),
			...correction(),
			no,
			button(prompt.acceptLabel ?? 'Yes, continue', () => void respond(true), 'primary'),
		);
		no.focus();
		return;
	}
	const help = node('p', 'question-hint muted');
	help.id = 'question-hint';
	let control: HTMLInputElement | HTMLSelectElement;
	let validSecret: (() => boolean) | undefined;
	if (prompt.kind === 'secret') {
		const input = node('input', 'text-input');
		input.type = 'password';
		input.id = 'question-secret';
		title.htmlFor = input.id;
		input.autocomplete = 'off';
		input.autocapitalize = 'off';
		input.spellcheck = false;
		help.textContent = 'Repo Lib never saves the passphrase. Keep a private copy so you can unlock the library again.';
		field.append(input);
		validSecret = passphraseFeedback(field, input, prompt.minimumCharacters);
		control = input;
	} else if (prompt.kind === 'select') {
		control = choiceField(field, help, prompt.options);
	} else {
		const input = node('input', 'text-input');
		input.id = 'question-value';
		input.placeholder = prompt.placeholder;
		input.value = prompt.draft ?? prompt.initial ?? '';
		input.autocomplete = 'off';
		input.spellcheck = false;
		const browse = button(
			'Browse…',
			async () => {
				try {
					const choice = await api.browse(prompt.id);
					if (choice && question?.id === prompt.id) {
						input.value = choice;
						input.dispatchEvent(new Event('input'));
						input.focus();
					}
				} catch (error) {
					$('operation-state').textContent = errorText(error);
				}
			},
			'',
			'folder',
		);
		field.append(prompt.initial === undefined || prompt.localRepository ? group('input-row', input, browse) : input);
		help.textContent = prompt.detail ?? '';
		control = input;
	}
	field.append(help);
	if (!validSecret) control.setAttribute('aria-describedby', help.id);
	const next = button(
		'Continue',
		() => {
			const value = control.value;
			if (prompt.kind === 'secret') control.value = '';
			void respond(value);
		},
		'primary',
	);
	next.disabled = validSecret ? !validSecret() : !control.value.trim();
	control.oninput = () => {
		if (prompt.kind === 'text' && question?.id === prompt.id) void api.edit(prompt.id, control.value);
		next.disabled = validSecret ? !validSecret() : !control.value.trim();
	};
	control.onkeydown = e => {
		if (e.key === 'Enter' && !e.repeat && !e.isComposing && !next.disabled) {
			e.preventDefault();
			next.click();
		}
	};
	actions.replaceChildren(stopButton(), ...correction(), next);
	(field.querySelector<HTMLInputElement>('#question-filter') ?? control).focus();
	if (control instanceof HTMLInputElement && prompt.kind === 'text' && prompt.initial && !prompt.draft)
		control.select();
}
api.onProgress(event => {
	if (event.kind === 'locked') {
		// A CLI switch can arrive while a comparison, review or form is open.
		// Hide private data now, even if the cancelled workflow is still draining.
		revoked = true;
		listVersion++;
		clearSecret();
		clearPrivateViews(true);
		showRecovery(undefined, false);
		if (workspace) workspace = lockedWorkspace(workspace);
		view = 'library';
		question = undefined;
		receipt = undefined;
		for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
			if (dialog === modal) continue;
			dialog.close();
			dialog.remove();
		}
		if (active) {
			active.project = '';
			delete active.focus;
			active.messages.length = 0;
			for (const id of ['operation-project', 'operation-prompt', 'operation-messages', 'operation-actions'])
				$(id).replaceChildren();
			$('operation-state').textContent = active.command === 'lock' ? 'Locking library…' : 'Library locked. Stopping…';
		} else closeOperation();
		render();
		if (!listing && !syncing) void reload();
		return;
	}
	if (!active || revoked) return;
	if (event.kind === 'prompt') showQuestion(event.prompt);
	else if (event.kind === 'message') {
		active.messages.push(event);
		$('operation-messages').append(messageLine(event));
	} else $('operation-state').textContent = event.message || 'Working…';
});
modal.addEventListener('cancel', event => {
	event.preventDefault();
	clearSecret();
	if (receipt) void dismiss();
	else if (active) void api.cancel();
});
document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(el => {
	el.onclick = () => {
		if (el.dataset.view === 'settings') settings.go('general');
		route(el.dataset.view as View);
	};
});
$('refresh').onclick = () => void reload();
$('toggle-sidebar').onclick = () => {
	const sidebar = $('sidebar');
	sidebar.hidden = !sidebar.hidden;
	void settings.layout({sidebarHidden: sidebar.hidden});
	$('toggle-sidebar').setAttribute('aria-expanded', String(!sidebar.hidden));
	if (!sidebar.hidden) renderProjectNav();
};
$('quick').onclick = openQuick;
$('encryption').onclick = openEncryption;
$('vault-lock').onclick = () => (workspace?.locked ? launch('vault', {action: 'info'}) : launch('lock'));
$('workspaces').onclick = openWorkspaces;
$('go-back').onclick = () => navigateHistory(positions);
$('go-forward').onclick = () => navigateHistory(forward);
$('home-crumb').onclick = () => {
	const index = positions.findLastIndex(entry => entry.view === 'library');
	if (index < 0) route('library');
	else navigateHistory(positions, index);
};
$('backups').onclick = () => {
	settings.go('backup');
	route('settings');
};
function connection() {
	const el = $('connection');
	el.textContent = navigator.onLine ? 'Online' : 'Offline';
	el.classList.toggle('offline', !navigator.onLine);
	el.title = navigator.onLine
		? 'Network connected. Git checks each remote when needed.'
		: 'No network detected. Local files and local Git remotes remain available.';
}
// A single local refresh after returning from another app. Never poll in the
// background or replace an open comparison, edited field or expanded details.
let away: {started: number; ticket: number} | undefined;
let focusRefresh: number | undefined;
function canRefreshProject() {
	return (
		view === 'project' &&
		!!workspace &&
		!workspace.locked &&
		!workspaceError &&
		!listing &&
		!syncing &&
		!revoked &&
		!document.querySelector(
			'dialog[open], .file-details:not([hidden]), .profile-manager:not([hidden]), details[open]',
		) &&
		!document.activeElement?.matches('input, textarea, select, [contenteditable=true]') &&
		!window.getSelection()?.toString()
	);
}
window.addEventListener('blur', () => {
	window.clearTimeout(focusRefresh);
	away = canRefreshProject() ? {started: performance.now(), ticket: generation} : undefined;
});
window.addEventListener('focus', () => {
	const previous = away;
	away = undefined;
	if (!previous || performance.now() - previous.started < 1000) return;
	focusRefresh = window.setTimeout(() => {
		if (generation === previous.ticket && canRefreshProject()) void openProject(project);
	}, 200);
});
window.addEventListener('online', connection);
window.addEventListener('offline', connection);
connection();
document.addEventListener('keydown', event => {
	if (event.defaultPrevented || event.isComposing || event.repeat) return;
	const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes((event.target as HTMLElement)?.tagName);
	const binding = bindingFor(event, settings.state.mac);
	const action = binding && shortcutFor(binding, settings.preferences);
	const dialog = document.querySelector('dialog[open]');
	if (dialog) {
		// Find may target a control inside the current dialog. All other global shortcuts stay suspended.
		if (action !== 'find' || (editing && binding === '/')) return;
		const targets = Array.from(
			dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement>('[data-dialog-find]'),
		).filter(el => !el.disabled && el.getClientRects().length);
		const target = targets.find(el => el instanceof HTMLButtonElement) ?? targets[0];
		if (target) {
			event.preventDefault();
			if (target instanceof HTMLButtonElement) target.click();
			else {
				target.focus();
				target.select();
			}
		}
		return;
	}
	if (syncing || listing || $<HTMLButtonElement>('refresh').disabled) return;
	if (!editing && !event.ctrlKey && !event.shiftKey) {
		const alt = event.altKey && !event.metaKey;
		const mac = settings.state.mac && event.metaKey && !event.altKey;
		if ((alt && event.key === 'ArrowLeft') || (mac && event.key === '[')) {
			event.preventDefault();
			navigateHistory(positions);
			return;
		}
		if ((alt && event.key === 'ArrowRight') || (mac && event.key === ']')) {
			event.preventDefault();
			navigateHistory(forward);
			return;
		}
	}
	if (!action) return;
	if (action === 'quick') {
		event.preventDefault();
		openQuick();
		return;
	}
	if (editing && (binding === '/' || action !== 'find')) return;
	if (action === 'find') {
		if (view === 'settings') {
			event.preventDefault();
			settings.find();
			return;
		}
		const input = content.querySelector<HTMLInputElement>('input[type="search"]');
		if (input) {
			event.preventDefault();
			input.focus();
			input.select();
		}
		return;
	}
	event.preventDefault();
	if (action === 'reload') void reload();
	else if (action === 'settings' || action === 'activity' || action === 'library') {
		if (action === 'settings') settings.go('general');
		route(action);
	} else if (view === 'project' && !loadError && !workspaceError && profile) launch(action);
});
void settings.start().then(() => {
	preferencesChanged();
	return reload(true);
});
