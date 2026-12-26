import type {ProfileRequest} from '../src/core/profiles.js';
import {button, group, icon, node, iconButton, syncButton, visiblePath, type Icon} from './elements.js';
import {reviewPanel, openComparison, type ReviewTarget} from './review.js';
import {
	fileBrowser,
	filterTabs,
	initialPage,
	listView,
	projectIcon,
	projectStatus,
	type FilterOption,
} from './catalog.js';
import {quickSwitcher, type Choice} from './switcher.js';
import {projectKey, reviewFor, resumeProject, shortcutFor, type SavedSession} from './preferences.js';
import {Settings, bindingFor} from './settings.js';
import {
	projectCheck,
	type ProjectCheck,
	type Answer,
	type Command,
	type Draft,
	type Outcome,
	type Progress,
	type Prompt,
	type Workspace,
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
	installUpdate: 'Install portable update',
	exportWorkspace: 'Export workspace',
	importWorkspace: 'Import workspace',
	register: 'Add project',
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
	list: 'Stored files',
	compareAll: 'Compare all sizes',
	checkProject: 'Check project',
	profile: 'Environment profiles',
};
const content = $('content');
const modal = $<HTMLDialogElement>('operation');
type View = 'library' | 'activity' | 'settings' | 'project' | 'remotes';
type Message = Extract<Progress, {kind: 'message'}>;
type Receipt = {title: string; project: string; time: Date; outcome: Outcome; messages: Message[]};
let workspace: Workspace | null = null;
let view: View = 'library';
let project = '';
let inspection: Outcome['inspection'];
// Only the current window keeps file names and point-in-time comparisons.
const checks = new Map<string, ProjectCheck | null>();
let lastScan = '';
let browserPage = initialPage();
let profile: Outcome['profile'];
let feedback: {project: string; title: string; detail: string} | undefined;
let repository: Outcome['repository'];
const settings = new Settings(
	version,
	command => launch(command),
	() => route('settings'),
	preferencesChanged,
);
let lastSession = '';
function saveSession() {
	// Checking updates or activity must not replace the last workspace position.
	if (view === 'settings' || view === 'activity') {
		// Preferences can clear the saved session. Record the next visit even if it is the same project.
		lastSession = '';
		return;
	}
	if (!workspace || !settings.preferences.restoreSession || syncing || listing || workspaceError || loadError) return;
	const key = view === 'library' ? '' : projectKey(workspace, project);
	if (key === undefined) return;
	const session: SavedSession = {
		workspace: workspace.key,
		view,
		project: key,
		descending: browserPage.descending,
		page: browserPage.query || browserPage.filter !== 'all' || browserPage.scope !== 'all' ? 0 : browserPage.page,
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
let generation = 0;
let listVersion = 0;
let active: {command: Command; project: string; messages: Message[]; focus?: ReviewTarget} | undefined;
let question: Prompt | undefined;
let receipt: Receipt | undefined;
const history: Receipt[] = [];
const names: Record<View, string> = {
	library: 'Project library',
	activity: 'Session activity',
	settings: 'Workspace details',
	project: 'Stored files',
	remotes: 'Repository settings',
};

const errorText = (e: unknown) =>
	e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : String(e);
const base = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
const projectName = (id: string) => (id === '.' ? base(workspace?.worktreeRoot ?? '.') : base(id));

function heading(title: string | HTMLElement, lead: string | HTMLElement, action?: HTMLElement) {
	const text = group('', typeof title === 'string' ? node('h1', '', title) : title);
	if (lead) text.append(typeof lead === 'string' ? node('p', 'lead', lead) : lead);
	const el = group('page-head', text);
	if (action) el.append(action);
	return el;
}
function note(title: string, body: string, glyph: Icon = 'folder') {
	return group('empty', group('tile-icon', icon(glyph)), group('', node('h3', '', title), node('p', 'muted', body)));
}
function headerBar(title: string, total?: number) {
	const label = group('section-title', node('h2', '', title));
	if (total !== undefined) label.append(node('span', 'count', String(total)));
	return group('section-head', label);
}
function route(next: View) {
	// A completed dialog refreshes its workspace before closing. It can
	// discover that another process removed or replaced the open project.
	if (listing || syncing || active) return;
	browserPage = initialPage();
	if (inspection) {
		inspection = undefined;
		void api.forgetComparison();
	}
	view = next;
	loadError = '';
	generation++;
	content.scrollTop = 0;
	render();
	content.focus({preventScroll: true});
}
async function reload(resume = false) {
	if (syncing || listing) return;
	const ticket = ++generation;
	try {
		// Revoke the visible list at the same time as the main process
		// revokes its comparison snapshot. An old row must not start a new request.
		listing = true;
		$<HTMLButtonElement>('refresh').disabled = true;
		content.inert = true;
		content.setAttribute('aria-busy', 'true');
		const next = await api
			.workspace()
			.then(async current => {
				const recovery = await api.recovery();
				showRecovery(recovery.draft, recovery.interrupted);
				return current;
			})
			.finally(() => {
				listing = false;
				content.inert = false;
				content.removeAttribute('aria-busy');
			});
		if (ticket !== generation) return;
		const switched = workspace !== null && workspace.key !== next?.key;
		if (workspace?.key !== next?.key) {
			browserPage = initialPage();
			checks.clear();
			lastScan = '';
			feedback = undefined;
		}
		if (next) {
			const ids = new Set(next.projects);
			for (const id of checks.keys()) if (!ids.has(id)) checks.delete(id);
			for (const [index, id] of next.projects.entries()) {
				const cached = checks.get(id);
				if (cached && cached.profile !== next.activeProfiles[index]) checks.delete(id);
			}
		}
		workspace = next;
		workspaceError = '';
		loadError = '';
		const saved =
			resume && settings.preferences.restoreSession ? resumeProject(workspace, settings.state.session) : undefined;
		if (saved) {
			view = saved.view;
			project = saved.project;
			browserPage.page = saved.page;
			browserPage.descending = saved.descending;
		}
		if (view === 'project' || view === 'remotes') {
			if (switched || !next?.projects.includes(project)) route('library');
			else await openProject(project, view);
		} else render();
	} catch (error) {
		if (ticket !== generation) return;
		workspace = null;
		checks.clear();
		lastScan = '';
		inspection = undefined;
		$('recovery-notice').hidden = true;
		workspaceError = errorText(error);
		render();
	}
}
async function openProject(
	id: string,
	page: 'project' | 'remotes' = 'project',
	{query, full, attention}: {query?: string; full?: boolean; attention?: boolean} = {},
) {
	if (listing || syncing) return;
	if (project !== id || page !== 'project') feedback = undefined;
	++generation;
	if (project !== id || view !== page || query !== undefined || attention) {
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
			if (inspection && result.profile) checks.set(id, projectCheck(inspection.rows, result.profile.current));
			profile = result.profile;
			repository = result.repository;
		}
	} catch (error) {
		if (view === page) {
			loadError = errorText(error);
			if (page === 'project') checks.set(id, null);
		}
	} finally {
		listing = false;
		render();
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
			choice(
				'Set up library',
				'Choose your projects folder and a library. You’ll add files after setup.',
				'init',
				'plus',
			),
			choice(
				'Import backup…',
				'Open a workspace backup as a new library. Your checkouts stay untouched.',
				'importWorkspace',
				'archive',
			),
		),
		group(
			'setup-warning',
			icon('alert'),
			'Files are stored unencrypted. Keep your library private and outside every Git checkout.',
		),
	);
}
function searchHint() {
	return settings.preferences.shortcuts.find === 'Mod+F' ? '/' : settings.keyLabel('find');
}
function localTime(date: Date) {
	return date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
}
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
	browserPage = {...initialPage(), descending: browserPage.descending};
	render();
	content.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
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
	const actions = group(
		'tool-actions',
		button('Clone repository', () => launch('clone'), 'link', 'git'),
		button('Add project', () => launch('register'), workspace.projects.length ? '' : 'primary', 'plus'),
	);
	if (!workspace.projects.length) {
		content.append(
			heading('Project library', '', actions),
			note(
				'Add your first project',
				'Choose a Git project inside your worktree. Registering it leaves your files untouched.',
			),
		);
		return;
	}
	const {projects, activeProfiles} = workspace;
	const profiles = new Map(projects.map((id, i) => [id, activeProfiles[i]!]));
	const pinned = pinnedProjects();
	const attention = new Set<string>();
	const inSync = new Set<string>();
	let unavailable = 0;
	for (const [id, check] of checks) {
		if (check === null) unavailable++;
		if (check === null || check.attention) attention.add(id);
		else if (check.files.length) inSync.add(id);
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
	const filters: FilterOption[] = [['all', 'All projects', projects.length]];
	if (checks.size) {
		filters.push(['attention', 'Needs review', attention.size], ['same', 'In sync', inSync.size]);
		if (unchecked) filters.push(['unchecked', 'Not checked', unchecked]);
	}
	filters.push(['pinned', 'Pinned', pinned.size]);
	if (!filters.some(([id]) => id === browserPage.filter)) browserPage.filter = 'all';
	const browse = listView({
		files: false,
		state: browserPage,
		hint: searchHint(),
		items: projects,
		clearFilters,
		save: saveSession,
		...(scanned
			? {
					matchedFile: (id: string, term: string) =>
						checks.get(id)?.files.find(file => visiblePath(file).toLocaleLowerCase().includes(term)),
				}
			: {}),
		sortPinned: id => pinned.has(id),
		filter: id => {
			switch (browserPage.filter) {
				case 'pinned':
					return pinned.has(id);
				case 'attention':
					return attention.has(id);
				case 'same':
					return inSync.has(id);
				case 'unchecked':
					return !checks.has(id);
				default:
					return true;
			}
		},
		render: (id, match) => {
			const item = node('button', 'project');
			item.type = 'button';
			item.onclick = () => void openProject(id, 'project', match ? {query: browserPage.query} : {});
			const summary = checks.get(id);
			const name = group('project-copy', node('h3', '', visiblePath(projectName(id))));
			if (id.includes('/')) name.append(node('span', 'path', visiblePath(id)));
			const active = summary?.profile ?? profiles.get(id)!;
			const profileName = node('span', 'library-profile', active);
			profileName.title = active === 'Shared' ? 'Shared files' : active + ' profile';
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
			if (match) item.append(group('file-match', icon('file'), node('span', 'path', visiblePath(match))));
			const entry = group('project-entry', item, pinButton(id, pinned.has(id), render));
			// A cached difference only opens a fresh, filtered inspection. It cannot approve or reveal a file.
			if (kind === 'different') {
				const hint = 'Check again and show files that need review.';
				result.setAttribute('aria-label', label + ' in ' + visiblePath(id));
				result.setAttribute('aria-description', hint);
				result.title = hint + ' ' + result.title;
				entry.append(result);
			} else item.append(result);
			return entry;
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
		heading(
			group('section-title', node('h1', '', 'Project library'), browse.count),
			group('lead check-status', icon(checks.size ? 'clock' : 'drive'), status),
			actions,
		),
		group('library-tools', filterTabs(browserPage, 'Filter projects', filters, browse.reset), browse.controls),
		browse.list,
		browse.pager,
	);
}

async function checkProjects() {
	if (!workspace || listing || syncing || document.querySelector('dialog[open]')) return;
	listing = true;
	++generation;
	const current = workspace;
	let stopped = false;
	const dialog = node('dialog', 'scan-dialog');
	dialog.setAttribute('aria-label', 'Checking projects');
	const progress = node('progress');
	progress.value = 0;
	progress.max = current.projects.length;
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
	checks.clear();
	try {
		for (const [i, id] of current.projects.entries()) {
			if (stopped) break;
			detail.textContent = i + 1 + ' / ' + current.projects.length + ' · ' + visiblePath(id);
			const result = await api.run('checkProject', id);
			if (stopped || result.status === 'cancelled') {
				stopped = true;
				break;
			}
			checks.set(id, result.check ?? null);
			progress.value = i + 1;
		}
		lastScan = (stopped ? 'Stopped at ' : 'Last scan at ') + localTime(new Date());
		if (stopped) announce('Check stopped. Completed results are still available.');
	} catch {
		lastScan = 'Check interrupted';
		announce('Could not finish checking. Reload the workspace and try again.');
	} finally {
		listing = false;
		await reload();
		dialog.close();
		dialog.remove();
		content.focus({preventScroll: true});
	}
}

function problem(message: string) {
	content.append(
		node('p', 'alert trouble', message),
		button('Reload workspace', () => void reload(), '', 'refresh'),
	);
}
function profileBar(state: NonNullable<Outcome['profile']>) {
	const manages = state.profiles.length > 0;
	const current = state.profiles.find(item => item.active);
	const run = (request: ProfileRequest) => launch('profile', request);
	const lead = group(
		'environment-name',
		icon('layers'),
		node('strong', '', manages ? 'Active profile' : 'Environment profiles'),
	);
	const select = node('select', 'profile-select');
	select.setAttribute('aria-label', 'Active profile');
	for (const name of ['Shared', ...state.profiles.filter(item => !item.archived).map(item => item.name)]) {
		const option = node('option', '', name);
		option.value = name;
		select.append(option);
	}
	select.value = state.current;
	select.title = state.current;
	select.onchange = () => {
		const target = select.value;
		select.value = state.current;
		if (target !== state.current) run({action: 'switch', target});
	};
	const controls = group('profile-controls', lead);
	if (manages) controls.append(select);
	const panel = group('profile-manager');
	panel.hidden = true;
	const manage = button(
		'Manage',
		() => {
			panel.hidden = !panel.hidden;
			manage.setAttribute('aria-expanded', String(!panel.hidden));
		},
		'small',
		'settings',
	);
	panel.id = 'profile-manager';
	manage.setAttribute('aria-controls', panel.id);
	manage.setAttribute('aria-expanded', 'false');
	const actions = group(
		'profile-controls',
		button('New profile', () => run({action: 'create'}), 'small', 'plus'),
	);
	if (manages) actions.append(manage);
	const hint = current
		? 'New files go to ' + state.current + '. Shared files keep updating for every profile until you customize them.'
		: manages
			? 'Updates to Shared affect every profile without its own copy.'
			: 'Use separate versions of .env and keep other files shared.';
	if (manages) panel.append(node('p', 'muted', hint));
	const caption = current
		? state.overrides.length + ' private · ' + ((inspection?.rows.length ?? 0) - state.overrides.length) + ' shared'
		: 'Shared by default';
	const summary = node('span', 'profile-caption', manages ? caption : 'Keep a separate .env for each environment.');
	summary.title = hint;
	const bar = group('profile-bar', group('profile-top', controls, summary, actions), panel);
	for (const item of [...state.profiles].sort((a, b) => Number(a.archived) - Number(b.archived))) {
		const target = item.name;
		const tools = group('profile-actions');
		if (item.archived) tools.append(button('Unarchive', () => run({action: 'unarchive', target}), 'small'));
		else {
			if (!item.active) tools.append(button('Switch', () => run({action: 'switch', target}), 'small'));
			tools.append(button('Rename', () => run({action: 'rename', target}), 'small'));
			if (item.active) tools.append(button('Duplicate', () => run({action: 'duplicate'}), 'small'));
			else tools.append(button('Archive', () => run({action: 'archive', target}), 'small'));
		}
		const title = group('profile-identity', node('strong', '', target));
		if (item.active || item.archived)
			title.append(node('span', item.active ? 'scope personal' : 'scope', item.active ? 'Active' : 'Archived'));
		panel.append(group('profile-entry', title, tools));
	}
	return bar;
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
		problem(workspaceError || loadError);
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
		profileBar(profile),
		group(
			'sync-actions',
			node('h2', '', 'Sync project'),
			syncButton('Refresh stored', 'push', () => launch('push')),
			syncButton('Restore', 'pull', () => launch('pull')),
			node('p', 'muted', 'Reviews include files hidden by filters. Restore checks Git first.'),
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
			change: (action, target) => launch('profile', {action, target}),
			compare: (file, scope) =>
				openComparison(
					file,
					scope,
					prefs.layout,
					() => api.compare(snapshot.id, file),
					(command, action) =>
						launch(command, undefined, {
							file,
							action,
							profileId: localProfile.overrides.includes(file)
								? localProfile.profiles.find(p => p.active)?.id
								: undefined,
						}),
					() => void reload(),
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
			'Refresh stored copies worktree changes to the library. Restore checks Git first, then copies saved files back to the worktree. You review any changes.',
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
function repositoryView() {
	content.append(
		button('Project files', () => void openProject(project), 'link back', 'back'),
		heading('Repository settings', project),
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
	upstream.disabled = !info.branch || !info.remotes.some(remote => remote.selected);
	const source = button('Choose restore source', () => launch('chooseRemote'));
	source.disabled = !info.remotes.length;
	const row = (label: string, value: string) =>
		group('detail-line', node('strong', '', label), node('span', 'path', value));
	content.append(
		headerBar('Tracked source'),
		group(
			'panel',
			row('Local branch', info.branch ?? 'Detached HEAD'),
			row('Upstream branch', info.upstream ?? 'No resolved upstream'),
			row('Restore source', info.source ?? 'None selected'),
			node('p', 'message ' + (info.ready ? 'success' : 'info'), info.status),
			group('tool-actions', source, upstream),
		),
	);
	const remoteList = group('panel');
	for (const remote of info.remotes) {
		const line = row(remote.name, remote.address);
		if (remote.selected) line.lastElementChild?.append(node('span', 'remote-source', 'Restore source'));
		remoteList.append(line);
	}
	if (!info.remotes.length) remoteList.append(node('p', 'muted', 'No Git remotes configured.'));
	const remoteHeading = headerBar('Fetch URLs', info.remotes.length);
	remoteHeading.append(button('Add remote', () => launch('addRemote'), '', 'plus'));
	content.append(remoteHeading, remoteList);
}

function settingsView() {
	content.append(
		heading('Workspace details', '', settings.identity()),
		settings.render(workspace, !workspace && !workspaceError ? setupPanel() : undefined),
	);
	if (workspaceError) problem(workspaceError);
}
function messageLine(message: Message) {
	return node('div', 'message ' + message.level, message.message);
}
function counts(outcome: Outcome) {
	const s = outcome.summary;
	const result = group('summary-counts');
	if (s) {
		for (const [label, paths] of [
			['copied', s.copied],
			['pruned', s.removed],
			['skipped', s.skipped],
			['left out', s.notSelected],
		] as const) {
			if (!paths) continue;
			if (!paths.length) {
				result.append(node('span', '', '0 ' + label));
				continue;
			}
			const detail = node('details');
			detail.append(node('summary', '', `${paths.length} ${label}`));
			detail.ontoggle = () => {
				if (detail.open && detail.childElementCount === 1) detail.append(node('pre', 'message', paths.join('\n')));
			};
			result.append(detail);
		}
	}
	return result;
}
function activityView() {
	content.append(
		heading('Session activity', 'Operations performed in this window. Activity is cleared when you close it.'),
	);
	if (!history.length) {
		content.append(
			note('No operations this session', 'Setup, file additions, refreshes and restores will appear here.', 'activity'),
		);
		return;
	}
	for (const entry of history) {
		const row = node('details', 'row-list activity-item'),
			summary = node('summary');
		summary.append(
			node('span', 'pill ' + entry.outcome.status, entry.outcome.status),
			node('strong', '', entry.title),
			node('span', 'muted', entry.project),
			node('time', 'path', entry.time.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})),
		);
		const detail = group('inner', counts(entry.outcome), ...entry.messages.map(messageLine));
		if (entry.outcome.message) detail.append(node('p', 'muted', entry.outcome.message));
		row.append(summary, detail);
		content.append(row);
	}
}
const lightMode = window.matchMedia('(prefers-color-scheme: light)');
function applyAppearance() {
	const theme = settings.preferences.theme;
	document.documentElement.dataset.theme = theme === 'System' ? (lightMode.matches ? 'Light' : 'Dark') : theme;
}
lightMode.onchange = applyAppearance;
function preferencesChanged() {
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
			const check = checks.get(id);
			if (check === null || check?.attention) {
				const status = projectStatus(check);
				item.append(node('span', 'side-status ' + status.kind));
				item.title += ' · ' + status.label;
				item.setAttribute('aria-label', item.title);
			}
			item.disabled = syncing || listing;
			if (selected && project === id) item.setAttribute('aria-current', 'page');
			nav.append(item);
		}
		if (ids.length > visible.length) {
			const all = button('View all projects', () => route('library'), 'project-shortcut');
			all.disabled = syncing || listing;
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
	const location = $('library-location');
	location.textContent = workspace ? visiblePath(base(workspace.libraryRoot)) : 'Local workspace';
	location.title = workspace?.libraryRoot ?? '';
}
function openQuick() {
	if (listing || syncing || document.querySelector('dialog[open]')) return;
	const projects = workspace?.projects ?? [];
	const pinned = pinnedProjects();
	const ordered = [...projects.filter(id => pinned.has(id)), ...projects.filter(id => !pinned.has(id))];
	const actions: Choice[] = [];
	const go = (section: Parameters<Settings['go']>[0]) => () => {
		settings.go(section);
		route('settings');
	};
	if (view === 'project' && !loadError && inspection) {
		actions.push(
			{label: 'Add files', hint: settings.keyLabel('addFiles'), glyph: 'plus', run: () => launch('addFiles')},
			{label: 'Add folder', glyph: 'folder', run: () => launch('addFolder')},
			{label: 'Discover new files', hint: settings.keyLabel('discover'), glyph: 'scan', run: () => launch('discover')},
			{label: 'Refresh stored files', hint: 'Worktree → Library', glyph: 'store', run: () => launch('push')},
			{label: 'Restore files', hint: 'Library → Worktree', glyph: 'restore', run: () => launch('pull')},
			{label: 'New profile', glyph: 'layers', run: () => launch('profile', {action: 'create'})},
			{label: 'Repository settings', glyph: 'git', run: () => void openProject(project, 'remotes')},
		);
	}
	actions.push({
		label: 'Project library',
		hint: settings.keyLabel('library'),
		glyph: 'library',
		run: () => route('library'),
	});
	if (workspace) {
		actions.push(
			{
				label: 'Add project',
				glyph: 'plus',
				run: () => {
					route('library');
					launch('register');
				},
			},
			{
				label: 'Clone repository',
				glyph: 'restore',
				run: () => {
					route('library');
					launch('clone');
				},
			},
		);
		if (projects.length)
			actions.push({
				label: 'Check projects',
				hint: 'Find saved files across projects',
				glyph: 'scan',
				run: () => {
					route('library');
					void checkProjects();
				},
			});
	}
	actions.push(
		{label: 'Session activity', hint: settings.keyLabel('activity'), glyph: 'activity', run: () => route('activity')},
		{label: 'Workspace details', hint: 'Preferences and appearance', glyph: 'settings', run: go('general')},
		{label: 'Keyboard shortcuts', glyph: 'keys', run: go('keys')},
		{label: 'Updates', hint: 'Stable and Nightly', glyph: 'restore', run: go('updates')},
		{label: 'Backups', hint: 'Export and import', glyph: 'archive', run: go('backup')},
		{label: 'Help & logs', glyph: 'help', run: go('help')},
		{label: 'Reload workspace', hint: settings.keyLabel('reload'), glyph: 'refresh', run: () => void reload()},
	);
	quickSwitcher(term => {
		const files: Choice[] = [];
		const projectChoices: Choice[] = [];
		const parts = term.split(/\s+/u);
		const matches = (text: string) => parts.every(token => text.toLocaleLowerCase().includes(token));
		for (const id of ordered) {
			const label = visiblePath(id === '.' ? projectName(id) : id);
			if (projectChoices.length < 12 && matches(label))
				projectChoices.push({label, glyph: pinned.has(id) ? 'pin' : 'folder', run: () => void openProject(id)});
			if (!term || files.length >= 12) continue;
			for (const file of checks.get(id)?.files ?? []) {
				const path = visiblePath(file);
				if (matches(path) || (!matches(label) && matches(label + ' ' + path)))
					files.push({
						label: path,
						hint: label,
						glyph: 'file',
						run: () => void openProject(id, 'project', {query: path}),
					});
				if (files.length >= 12) break;
			}
		}
		const groups = [
			{title: 'Projects', choices: projectChoices},
			{title: 'Files in checked projects', choices: files},
		];
		const commands = {
			title: 'Commands',
			choices: actions.filter(item => matches(item.label + ' ' + (item.hint ?? ''))),
		};
		return term ? [...groups, commands] : [commands, ...groups];
	});
}
function render() {
	renderProjectNav();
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
	for (const id of ['home-crumb', 'quick']) $<HTMLButtonElement>(id).disabled = listing || syncing;
	const backups = view === 'settings' && settings.backupsOpen;
	document.querySelectorAll<HTMLButtonElement>('[data-view], #backups').forEach(el => {
		const selected = backups ? el.id === 'backups' : el.dataset.view === view;
		el.classList.toggle('active', selected);
		if (selected) el.setAttribute('aria-current', 'page');
		else el.removeAttribute('aria-current');
		el.disabled = syncing || listing;
	});
	$<HTMLButtonElement>('refresh').disabled = syncing || listing;
	if (view === 'library') libraryView();
	else if (view === 'project') projectView();
	else if (view === 'remotes') repositoryView();
	else if (view === 'settings') settingsView();
	else activityView();
	if (listing)
		for (const action of content.querySelectorAll<HTMLButtonElement>('.page-head button,.back')) action.disabled = true;
	for (const action of document.querySelectorAll<HTMLButtonElement>('.app-prompt button, #ready-update'))
		action.disabled = listing || syncing;
	$<HTMLButtonElement>('toggle-sidebar').disabled = listing || syncing;
	$('refresh').title = 'Reload workspace · ' + settings.keyLabel('reload');
	saveSession();
}

function showRecovery(draft: Draft | undefined, interrupted: boolean) {
	const notice = $('recovery-notice');
	notice.hidden = !draft && !interrupted;
	if (notice.hidden) return;
	const detail = $('recovery-detail');
	$('recovery-title').textContent = draft
		? `Unfinished form · ${titles[draft.command]}${draft.project ? ' · ' + visiblePath(draft.project) : ''}`
		: 'Repo Lib reopened after an interruption';
	detail.textContent = interrupted
		? 'Check any completed changes. Nothing resumed automatically.'
		: 'Recover your last entries before typing into another form. Review each step again.';
	const recover = $('recover-draft');
	recover.hidden = !draft;
	recover.onclick = async () => {
		if (!draft || listing || syncing) return;
		if (draft.project) await openProject(draft.project, draft.command === 'profile' ? 'project' : 'remotes');
		else if (draft.command === 'init' || draft.command === 'clone') route('library');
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
		if (!draft || (await api.discardDraft())) notice.hidden = true;
	};
}
function launch(command: Command, request?: ProfileRequest, focus?: ReviewTarget, recover = false) {
	if (listing || syncing || modal.open) return;
	feedback = undefined;
	syncing = true;
	receipt = undefined;
	question = undefined;
	active = {
		command,
		project: view === 'project' || view === 'remotes' ? project : '',
		messages: [],
		...(focus && {focus}),
	};
	$('operation-title').textContent = titles[command];
	$('operation-project').textContent =
		visiblePath(active.project || 'Workspace') +
		(profile?.profiles.length && view === 'project' ? ' · ' + profile.current : '');
	if (request)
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
	$('operation-icon').replaceChildren(icon(command === 'pull' ? 'restore' : 'archive'));
	$('operation-messages').replaceChildren();
	$('operation-prompt').replaceChildren();
	$('operation-state').textContent = 'Preparing…';
	modal.showModal();
	void execute(command, request, recover);
}
function stopButton() {
	return button('Cancel operation', async () => {
		$('operation-actions').replaceChildren(node('span', 'muted', 'Finishing active work…'));
		$('operation-prompt').replaceChildren();
		question = undefined;
		await api.cancel();
	});
}
async function execute(command: Command, request: ProfileRequest | undefined, recover: boolean) {
	const running = active!;
	$('operation-state').textContent = ['addFiles', 'addFolder', 'push', 'discover', 'pull'].includes(command)
		? 'Preparing file review…'
		: 'Working…';
	$('operation-actions').replaceChildren(stopButton());
	let outcome: Outcome;
	try {
		outcome = await api.run(command, running.project || undefined, request, recover);
	} catch (error) {
		outcome = {status: 'failed', message: errorText(error)};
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
	if (outcome.status === 'failed' && !outcome.retryRemote) {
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
	if (outcome.draftAvailable) {
		const retry = button('Edit and retry', async () => {
			retry.disabled = true;
			const original = workspace?.key;
			await dismiss();
			if (
				workspace?.key === original &&
				!workspaceError &&
				!loadError &&
				(!running.project || project === running.project)
			)
				launch(command, request, undefined, true);
		});
		actions.prepend(retry);
	} else if (outcome.retryRemote && command === 'pull') {
		const retry = button('Retry Restore', async () => {
			retry.disabled = true;
			const original = workspace?.key;
			await dismiss();
			if (
				workspace?.key === original &&
				!workspaceError &&
				!loadError &&
				view === 'project' &&
				project === running.project
			)
				launch(command, undefined, running.focus);
		});
		actions.prepend(retry);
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
		browserPage = initialPage();
		project = result.project;
		view = 'project';
	}
	await reload();
	modal.close();
}
function showQuestion(prompt: Prompt) {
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
			if (!active || question) return;
			question = prompt;
			field.replaceChildren(...promptNodes);
			actions.replaceChildren(...actionNodes);
			$('operation-state').textContent = errorText(error);
			actions.querySelector('button')?.focus();
		}
	};
	if (prompt.kind === 'review') {
		const count =
			prompt.plan.create.length +
			prompt.plan.replace.length +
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
		);
		field.append(review.panel);
		actions.replaceChildren(selection, ...(review.selectionTools ? [review.selectionTools] : []), cancel, apply);
		cancel.focus();
		return;
	}
	const title = node('label', 'prompt-title', prompt.message);
	title.htmlFor = 'question-value';
	field.append(title);
	if (prompt.kind === 'confirm') {
		const no = button('No', () => void respond(false));
		actions.replaceChildren(
			stopButton(),
			no,
			button(prompt.acceptLabel ?? 'Yes, continue', () => void respond(true), 'primary'),
		);
		no.focus();
		return;
	}
	let control: HTMLInputElement | HTMLSelectElement;
	if (prompt.kind === 'select') {
		const select = node('select');
		select.id = 'question-value';
		for (const option of prompt.options) {
			const item = node('option', '', option.label);
			item.value = option.value;
			select.append(item);
		}
		field.append(select);
		control = select;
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
		field.append(prompt.initial === undefined ? group('input-row', input, browse) : input);
		control = input;
	}
	const next = button('Continue', () => void respond(control.value), 'primary');
	next.disabled = !control.value.trim();
	control.oninput = () => {
		if (prompt.kind === 'text' && question?.id === prompt.id) void api.edit(prompt.id, control.value);
		next.disabled = !control.value.trim();
	};
	control.onkeydown = e => {
		if (e.key === 'Enter' && !next.disabled) {
			e.preventDefault();
			next.click();
		}
	};
	actions.replaceChildren(stopButton(), next);
	control.focus();
}
api.onProgress(event => {
	if (!active) return;
	if (event.kind === 'prompt') showQuestion(event.prompt);
	else if (event.kind === 'message') {
		active.messages.push(event);
		$('operation-messages').append(messageLine(event));
	} else $('operation-state').textContent = event.message || 'Working…';
});
modal.addEventListener('cancel', event => {
	event.preventDefault();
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
$('home-crumb').onclick = () => route('library');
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
window.addEventListener('online', connection);
window.addEventListener('offline', connection);
connection();
document.addEventListener('keydown', event => {
	if (
		event.defaultPrevented ||
		event.repeat ||
		document.querySelector('dialog[open]') ||
		syncing ||
		listing ||
		$<HTMLButtonElement>('refresh').disabled
	)
		return;
	const binding = bindingFor(event, settings.state.mac);
	if (!binding) return;
	const action = shortcutFor(binding, settings.preferences);
	if (!action) return;
	const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes((event.target as HTMLElement)?.tagName);
	if (action === 'quick') {
		event.preventDefault();
		openQuick();
		return;
	}
	if (editing && (binding === '/' || action !== 'find')) return;
	if (action === 'find') {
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
