import {button, group, icon, node, type Icon} from './elements.js';
import {reviewPanel, type ReviewPreferences} from './review.js';
import type {Answer, Command, Outcome, Progress, Prompt, Workspace} from './contracts.js';

const api = window.repoLib;
document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => el.replaceChildren(icon(el.dataset.icon as Icon)));
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const titles: Record<Command, string> = {
	init: 'Set up library',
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
let repository: Outcome['repository'];
const preferences: ReviewPreferences = {layout: 'Unified', selectAll: true};
try {
	preferences.layout = localStorage.getItem('review-layout') === 'Split' ? 'Split' : 'Unified';
	preferences.selectAll = localStorage.getItem('review-selection') !== 'none';
} catch {
	/* Settings still apply to this window when profile storage is unavailable. */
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
	view = next;
	loadError = '';
	generation++;
	content.scrollTop = 0;
	render();
	content.focus({preventScroll: true});
}
async function reload() {
	if (syncing || listing) return;
	const ticket = ++generation;
	try {
		const next = await api.workspace();
		if (ticket !== generation) return;
		workspace = next;
		workspaceError = '';
		loadError = '';
		if (view === 'project' || view === 'remotes') {
			if (!next?.projects.includes(project)) route('library');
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
	project = id;
	view = page;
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
		button('Set up library', () => launch('init'), 'primary', 'plus'),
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
	const search = group('search', icon('search'), input, node('kbd', '', '/'));
	let reverse = false,
		page = 0;
	const sort = button(
		'A–Z',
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
function projectView() {
	content.append(button('Project library', () => route('library'), 'link back', 'back'));
	const location = project === '.' ? workspace?.worktreeRoot : project.includes('/') ? project : '';
	content.append(
		heading(
			projectName(project),
			location ?? '',
			button('Repository settings', () => void openProject(project, 'remotes'), '', 'settings'),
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
	const store = group(
		'sync-tool',
		group('tool-heading', icon('store'), node('h2', '', 'Store in library')),
		node('p', 'muted', 'Choose private files, refresh stored copies, or discover new non-ignored files.'),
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
		node('p', 'muted', 'Copy private files from this library back into the project.'),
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
	searchable('Stored files', files, file => group('row', icon('file'), node('span', 'path', file)));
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
	content.append(heading('Workspace details', 'The library and worktree used by the desktop app and CLI.'));
	const saveStatus = node('p', 'muted preference-status');
	saveStatus.setAttribute('role', 'status');
	const preference = (
		id: string,
		label: string,
		choices: string[][],
		current: string,
		update: (value: string) => void,
	) => {
		const select = node('select');
		select.id = id;
		for (const [key, title] of choices) {
			const option = node('option', '', title!);
			option.value = key!;
			select.append(option);
		}
		select.value = current;
		select.onchange = () => {
			update(select.value);
			try {
				localStorage.setItem(id, select.value);
				saveStatus.textContent = 'Preferences saved.';
			} catch {
				saveStatus.textContent = 'Applied for this window. Profile storage is unavailable.';
			}
		};
		const name = node('label', '', label);
		name.htmlFor = id;
		return group('detail-line', name, select);
	};
	content.append(
		headerBar('File review defaults'),
		group(
			'panel review-settings',
			preference(
				'review-layout',
				'Diff layout',
				[
					['Unified', 'Unified'],
					['Split', 'Side by side'],
				],
				preferences.layout,
				value => {
					preferences.layout = value === 'Split' ? 'Split' : 'Unified';
				},
			),
			preference(
				'review-selection',
				'Initial selection',
				[
					['all', 'All files checked'],
					['none', 'Choose files individually'],
				],
				preferences.selectAll ? 'all' : 'none',
				value => {
					preferences.selectAll = value === 'all';
				},
			),
			saveStatus,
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
	content.append(
		group(
			'panel',
			group('detail-line', node('strong', '', 'Library directory'), node('span', 'path', workspace.libraryRoot)),
			group('detail-line', node('strong', '', 'Worktree directory'), node('span', 'path', workspace.worktreeRoot)),
			group('detail-line', node('strong', '', 'Projects'), node('span', '', String(workspace.projects.length))),
		),
	);
	content.append(
		headerBar('Storage'),
		node(
			'p',
			'muted',
			'The library holds plaintext copies of selected files. Keep its directory private and outside Git.',
		),
	);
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
}

function launch(command: Command) {
	if (listing || syncing || modal.open) return;
	syncing = true;
	receipt = undefined;
	question = undefined;
	active = {command, project: view === 'project' || view === 'remotes' ? project : '', messages: []};
	$('operation-title').textContent = titles[command];
	$('operation-project').textContent = active.project || 'Workspace';
	$('operation-icon').replaceChildren(icon(command === 'pull' ? 'restore' : 'archive'));
	$('operation-messages').replaceChildren();
	$('operation-prompt').replaceChildren();
	$('operation-state').textContent = 'Preparing…';
	modal.showModal();
	void execute(command);
}
function stopButton() {
	return button('Cancel operation', async () => {
		$('operation-actions').replaceChildren(node('span', 'muted', 'Finishing active work…'));
		$('operation-prompt').replaceChildren();
		question = undefined;
		await api.cancel();
	});
}
async function execute(command: Command) {
	const running = active!;
	$('operation-state').textContent = ['addFiles', 'addFolder', 'push', 'discover', 'pull'].includes(command)
		? 'Preparing file review…'
		: 'Working…';
	$('operation-actions').replaceChildren(stopButton());
	let outcome: Outcome;
	try {
		outcome = await api.run(command, running.project || undefined);
	} catch (error) {
		outcome = {status: 'failed', message: errorText(error)};
	}
	receipt = {
		title: titles[command],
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
	const done = button('Done', () => void dismiss(), 'primary');
	$('operation-actions').replaceChildren(done);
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
		const count = prompt.plan.create.length + prompt.plan.replace.length + prompt.plan.removeFromLibrary.length;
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
				apply.disabled = selected === 0;
			},
			preferences,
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
	el.onclick = () => route(el.dataset.view as View);
});
$('refresh').onclick = () => void reload();
document.addEventListener('keydown', event => {
	if (modal.open || !['/', 'f'].includes(event.key) || (event.key === 'f' && !event.ctrlKey && !event.metaKey)) return;
	const target = event.target as HTMLElement;
	if (event.key === '/' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
	const input = content.querySelector<HTMLInputElement>('input[type="search"]');
	if (input) {
		event.preventDefault();
		input.focus();
		input.select();
	}
});
void reload();
