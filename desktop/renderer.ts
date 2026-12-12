import type {ProfileRequest} from '../src/core/profiles.js';
import {button, group, icon, node, type Icon} from './elements.js';
import {reviewPanel} from './review.js';
import {projectKey, reviewFor, resumeProject, shortcutFor, type SavedSession} from './preferences.js';
import {Settings, bindingFor} from './settings.js';
import type {Answer, Command, Outcome, Progress, Prompt, Workspace} from './contracts.js';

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
let files: string[] = [];
let profile: Outcome['profile'];
let feedback: {project: string; title: string; detail: string} | undefined;
let repository: Outcome['repository'];
const settings = new Settings(
	version,
	command => launch(command),
	() => route('settings'),
);
let descending = false;
let pageIndex = 0;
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
		descending,
		page: pageIndex,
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
let active: {command: Command; project: string; messages: Message[]} | undefined;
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
const pathOrder = new Intl.Collator(undefined, {numeric: true});
const errorText = (e: unknown) =>
	e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : String(e);
const base = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
const projectName = (id: string) => (id === '.' ? base(workspace?.worktreeRoot ?? '.') : base(id));

function heading(title: string, lead: string, action?: HTMLElement) {
	const text = group('', node('h1', '', title));
	if (lead) text.append(node('p', 'lead', lead));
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
	descending = false;
	pageIndex = 0;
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
		const next = await api.workspace();
		if (ticket !== generation) return;
		const switched = workspace !== null && workspace.key !== next?.key;
		if (workspace?.key !== next?.key) {
			pageIndex = 0;
			descending = false;
			feedback = undefined;
		}
		workspace = next;
		workspaceError = '';
		loadError = '';
		const saved =
			resume && settings.preferences.restoreSession ? resumeProject(workspace, settings.state.session) : undefined;
		if (saved) {
			view = saved.view;
			project = saved.project;
			pageIndex = saved.page;
			descending = saved.descending;
		}
		if (view === 'project' || view === 'remotes') {
			if (switched || !next?.projects.includes(project)) route('library');
			else await openProject(project, view);
		} else render();
	} catch (error) {
		if (ticket !== generation) return;
		workspace = null;
		workspaceError = errorText(error);
		render();
	}
}
async function openProject(id: string, page: 'project' | 'remotes' = 'project') {
	if (listing || syncing) return;
	if (project !== id || page !== 'project') feedback = undefined;
	if (project !== id || view !== page) {
		descending = false;
		pageIndex = 0;
	}
	project = id;
	view = page;
	profile = undefined;
	repository = undefined;
	files = [];
	loadError = '';
	listing = true;
	content.scrollTop = 0;
	const ticket = ++listVersion;
	render();
	try {
		const result = await api.run(page === 'remotes' ? 'repository' : 'list', id);
		if (ticket === listVersion && view === page && project === id) {
			if (result.status !== 'completed') throw new Error(result.message ?? 'Listing failed.');
			files = result.files ?? [];
			profile = result.profile;
			repository = result.repository;
		}
	} catch (error) {
		if (view === page) loadError = errorText(error);
	} finally {
		listing = false;
		render();
	}
}
function setupPanel() {
	const diagram = group(
		'directory-pair',
		group('directory', icon('folder'), node('strong', '', 'Worktree'), node('span', '', 'Git projects')),
		node('span', 'direction-arrow', '⇄'),
		group(
			'directory library-directory',
			icon('archive'),
			node('strong', '', 'Library'),
			node('span', '', 'Private files'),
		),
	);
	return group(
		'setup-panel',
		diagram,
		node('h2', '', 'Connect your folders'),
		node(
			'p',
			'muted',
			'Choose the worktree that holds your Git projects and a separate directory for your private files.',
		),
		group(
			'tool-actions',
			button('Set up library', () => launch('init'), 'primary', 'plus'),
			button('Import backup…', () => launch('importWorkspace')),
		),
	);
}
function libraryView() {
	content.append(
		heading(
			'Project library',
			workspace ? workspace.libraryRoot : 'Store and restore private project files on this machine.',
			workspace
				? group(
						'tool-actions',
						button('Clone repository', () => launch('clone'), '', 'restore'),
						button('Add project', () => launch('register'), 'primary', 'plus'),
					)
				: undefined,
		),
	);
	if (workspaceError) {
		problem(workspaceError);
		return;
	}
	if (!workspace) {
		content.append(setupPanel());
		return;
	}
	if (!workspace.projects.length) {
		content.append(
			headerBar('Projects', 0),
			note(
				'Add your first project',
				'Choose a Git project inside the configured worktree. You can select files to store afterward.',
			),
		);
		return;
	}
	searchable(
		'Projects',
		workspace.projects,
		id => {
			const el = node('button', 'project');
			el.type = 'button';
			el.onclick = () => void openProject(id);
			el.append(
				group('tile-icon', icon('folder')),
				group('project-copy', node('h3', '', projectName(id)), ...(id.includes('/') ? [node('div', 'path', id)] : [])),
				icon('right'),
			);
			return el;
		},
		true,
	);
}
function searchable(title: string, values: string[], item: (s: string) => HTMLElement, grid = false) {
	const head = headerBar(title, values.length);
	const input = node('input');
	input.type = 'search';
	input.placeholder = grid ? 'Find a project' : 'Find a file';
	input.setAttribute('aria-label', input.placeholder);
	const search = group(
		'search',
		icon('search'),
		input,
		node('kbd', '', settings.preferences.shortcuts.find === 'Mod+F' ? '/' : settings.keyLabel('find')),
	);
	let reverse = descending,
		page = pageIndex;
	const sort = button(
		reverse ? 'Z–A' : 'A–Z',
		() => {
			reverse = !reverse;
			sort.lastChild!.textContent = reverse ? 'Z–A' : 'A–Z';
			page = 0;
			update();
		},
		'small',
		'sort',
	);
	sort.title = 'Reverse sort order';
	head.append(group('tools', search, sort));
	const list = group('');
	const pager = group('pager');
	content.append(head, list, pager);
	const ordered = [...values].sort(pathOrder.compare);
	let matches = ordered;
	function update() {
		const size = grid ? 36 : 60;
		page = Math.max(0, Math.min(page, Math.ceil(matches.length / size) - 1));
		descending = reverse;
		pageIndex = input.value ? 0 : page;
		saveSession();
		const start = page * size;
		const visible = reverse
			? matches.slice(Math.max(0, matches.length - start - size), matches.length - start).reverse()
			: matches.slice(start, start + size);
		list.className = matches.length ? (grid ? 'grid' : 'row-list') : '';
		list.replaceChildren(...visible.map(item));
		if (!matches.length) list.append(note('No matches', 'Try a different name or clear your search.', 'search'));
		pager.replaceChildren();
		if (matches.length > size) {
			const prev = button(
				'Previous',
				() => {
					page--;
					update();
				},
				'small',
			);
			prev.disabled = page === 0;
			const next = button(
				'Next',
				() => {
					page++;
					update();
				},
				'small',
			);
			next.disabled = (page + 1) * size >= matches.length;
			pager.append(prev, node('span', '', `${page + 1} / ${Math.ceil(matches.length / size)}`), next);
		}
	}
	input.oninput = () => {
		const term = input.value.toLocaleLowerCase();
		matches = term ? ordered.filter(value => value.toLocaleLowerCase().includes(term)) : ordered;
		page = 0;
		update();
	};
	update();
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
	const help = current
		? `${state.overrides.length} private · ${files.length - state.overrides.length} shared. New files go to ${state.current}. Customize a shared file to give it a separate version.`
		: manages
			? 'Changes here affect all profiles without a separate version. Switch profiles to customize individual files.'
			: 'Keep different versions of files like .env and share the rest across environments.';
	const bar = group('profile-bar', group('profile-top', controls, actions), node('p', 'muted', help), panel);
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

function storedFileRows(state: NonNullable<Outcome['profile']>) {
	const privateFiles = new Set(state.overrides);
	const shared = new Set(state.shared);
	const active = state.profiles.some(item => item.active);
	return (file: string) => {
		const row = group('row file-row', icon('file'), node('span', 'path', file));
		const local = privateFiles.has(file);
		if (state.profiles.length)
			row.append(node('span', local ? 'scope personal' : 'scope', local ? state.current : 'Shared'));
		if (active) {
			const action = (label: string, operation: ProfileRequest['action'], hint: string) => {
				const control = button(label, () => launch('profile', {action: operation, target: file}), 'small scope-action');
				control.setAttribute('aria-label', label + ' ' + file);
				control.title = hint;
				return control;
			};
			if (local) {
				if (shared.has(file))
					row.append(action('Use shared', 'reset', 'Review removing this override and using the shared file.'));
				row.append(
					action(
						shared.has(file) ? 'Replace shared' : 'Make shared',
						'share',
						'Review making this saved version the shared version.',
					),
				);
			} else
				row.append(action('Customize', 'customize', 'Save an independent copy of this file for the active profile.'));
		}
		return row;
	};
}

function projectView() {
	content.append(button('Project library', () => route('library'), 'link back', 'back'));
	const location = project === '.' ? workspace?.worktreeRoot : project.includes('/') ? project : '';
	content.append(
		heading(
			projectName(project),
			location ?? '',
			group(
				'tool-actions',
				button('Review defaults', () => {
					settings.go('general', project);
					route('settings');
				}),
				button('Repository settings', () => void openProject(project, 'remotes'), '', 'settings'),
			),
		),
	);
	if (listing) {
		content.append(
			group(
				'actionbar',
				node('p', 'busy', 'Reading stored files…'),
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
	if (profile) content.append(profileBar(profile));
	const store = group(
		'sync-tool',
		group('tool-heading', icon('store'), node('h2', '', 'Store in library')),
		node('p', 'muted', 'Discover only new untracked, non-ignored files. Use Add files to include ignored files.'),
		group(
			'tool-actions',
			button('Add files', () => launch('addFiles'), 'primary', 'plus'),
			button('Add folder', () => launch('addFolder')),
			button('Refresh stored', () => launch('push')),
			button('Discover new', () => launch('discover')),
		),
	);
	const restore = group(
		'sync-tool',
		group('tool-heading', icon('restore'), node('h2', '', 'Restore to worktree')),
		node('p', 'muted', 'Check Git for updates, then review only the private files that would change.'),
		group(
			'tool-actions',
			button('Restore', () => launch('pull'), '', 'restore'),
		),
	);
	content.append(group('sync-tools', store, restore));
	if (!files.length) {
		content.append(
			headerBar('Stored files', 0),
			note('No stored files yet', 'Add individual files or a folder from this project to keep a local copy.'),
		);
		return;
	}
	searchable('Stored files', files, storedFileRows(profile!));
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
function renderProjectNav() {
	const nav = $('project-nav');
	const projects = workspace?.projects ?? [];
	nav.hidden = projects.length === 0;
	nav.replaceChildren();
	if (!nav.hidden) {
		nav.append(node('div', 'side-label', 'Projects'));
		const visible = projects.slice(0, 8);
		if ((view === 'project' || view === 'remotes') && !visible.includes(project)) visible[visible.length - 1] = project;
		for (const id of visible) {
			const item = button(id === '.' ? projectName(id) : id, () => void openProject(id), 'project-shortcut', 'folder');
			item.title = id;
			item.disabled = syncing || listing;
			if ((view === 'project' || view === 'remotes') && project === id) item.setAttribute('aria-current', 'page');
			nav.append(item);
		}
		if (projects.length > visible.length) {
			const all = button('View all projects', () => route('library'), 'project-shortcut');
			all.disabled = syncing || listing;
			nav.append(all);
		}
	}
	const location = $('library-location');
	location.textContent = workspace ? base(workspace.libraryRoot) : 'Local workspace';
	location.title = workspace?.libraryRoot ?? '';
}
function render() {
	renderProjectNav();
	content.replaceChildren();
	$('breadcrumb').textContent = view === 'project' ? projectName(project) : names[view];
	document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(el => {
		const selected = el.dataset.view === view;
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
	const notice = $<HTMLButtonElement>('update-notice');
	notice.disabled = listing || syncing;
	$('refresh').title = 'Reload workspace · ' + settings.keyLabel('reload');
	saveSession();
}

function launch(command: Command, request?: ProfileRequest) {
	if (listing || syncing || modal.open) return;
	feedback = undefined;
	syncing = true;
	receipt = undefined;
	question = undefined;
	active = {command, project: view === 'project' || view === 'remotes' ? project : '', messages: []};
	$('operation-title').textContent = titles[command];
	$('operation-project').textContent =
		(active.project || 'Workspace') + (profile?.profiles.length && view === 'project' ? ' · ' + profile.current : '');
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
	void execute(command, request);
}
function stopButton() {
	return button('Cancel operation', async () => {
		$('operation-actions').replaceChildren(node('span', 'muted', 'Finishing active work…'));
		$('operation-prompt').replaceChildren();
		question = undefined;
		await api.cancel();
	});
}
async function execute(command: Command, request?: ProfileRequest) {
	const running = active!;
	$('operation-state').textContent = ['addFiles', 'addFolder', 'push', 'discover', 'pull'].includes(command)
		? 'Preparing file review…'
		: 'Working…';
	$('operation-actions').replaceChildren(stopButton());
	let outcome: Outcome;
	try {
		outcome = await api.run(command, running.project || undefined, request);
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
				? 'Return to Updates to check again or download the archive from GitHub Releases.'
				: command === 'pull'
					? 'Check Repository settings and review any completed Git changes before trying again.'
					: command === 'importWorkspace' || command === 'exportWorkspace'
						? 'Check the private folders and matching Git checkouts before retrying.'
						: 'Review any completed changes, then reload the workspace before trying again.';
		$('operation-prompt').append(node('p', 'muted help-copy', step));
	}
	const done = button('Done', () => void dismiss(), 'primary');
	const actions = $('operation-actions');
	actions.replaceChildren(done);
	if (outcome.retryRemote && (command === 'pull' || command === 'clone')) {
		const retry = button(command === 'pull' ? 'Retry Restore' : 'Start clone again', async () => {
			retry.disabled = true;
			const original = workspace?.key;
			await dismiss();
			if (
				workspace?.key === original &&
				!workspaceError &&
				!loadError &&
				(command === 'clone' || (view === 'project' && project === running.project))
			)
				launch(command);
		});
		actions.prepend(retry);
	}
	if (outcome.installed) {
		const open = async (relaunch: boolean) => {
			try {
				await api.openInstalled(relaunch);
			} catch (error) {
				$('operation-state').textContent = errorText(error);
			}
		};
		actions.prepend(button('Show in folder', () => void open(false)));
		if (outcome.installed.compatible)
			actions.append(button('Open new version and quit', () => void open(true), 'primary'));
		else
			$('operation-prompt').append(
				node('p', 'pending', 'Use a separate workspace for this older version. Your current workspace uses profiles.'),
			);
	}
	done.focus();
}
async function dismiss() {
	if (!receipt) return;
	const result = receipt.outcome;
	receipt = undefined;
	$('operation-actions').replaceChildren(node('span', 'muted', 'Refreshing workspace…'));
	if (result?.project && result.status === 'completed') {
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
		$('operation-state').textContent = 'Review file changes';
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
		);
		field.append(review.panel);
		actions.replaceChildren(selection, cancel, apply);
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
		input.value = prompt.initial ?? '';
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
		modal.open ||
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
void settings.start().then(() => reload(true));
