import type {Workspace, WorkspaceAction} from './contracts.js';
import {fileTerms, projectStatus, searchKey, searchTerms, type indexCheck} from './catalog.js';
import {
	button,
	group,
	icon,
	iconButton,
	node,
	paginate,
	searchInput,
	transientDialog,
	visiblePath,
	type Icon,
} from './elements.js';

type WorkspaceFilter = 'all' | 'available' | 'archived' | 'same' | 'encrypted' | 'plaintext';

// Word matching ignores extra spaces, but a whole name can be distinguished by them.
function exactQuery(query: string) {
	return searchKey(query.trim()).replace(/^(?:\.\/)+/u, '');
}

// Keep the normal management order unless the user typed a whole name.
export function preferName<T extends {name: string}>(items: T[], query: string) {
	const name = exactQuery(query);
	if (!name) return items;
	const exact = items.findIndex(item => searchKey(item.name) === name);
	if (exact > 0) items.unshift(...items.splice(exact, 1));
	return items;
}

export function workspaceIndex(workspaces: Workspace['workspaces']) {
	const active = workspaces.find(item => item.active);
	const vault = active?.vault;
	const linked = new Set(
		workspaces.filter(
			item =>
				active &&
				vault &&
				item.libraryRoot === active.libraryRoot &&
				item.vault?.id === vault.id &&
				item.vault.member !== vault.member,
		),
	);
	if (active && linked.size) linked.add(active);
	const keys = workspaces.map(({name, worktreeRoot, libraryRoot, active, archived, vault}) =>
		[
			name,
			worktreeRoot,
			libraryRoot,
			active ? 'active available' : archived ? 'archived' : 'available',
			vault ? 'encrypted' : 'plaintext',
		]
			.map(searchKey)
			.join('\n'),
	);
	const matches = (query: string, filter: WorkspaceFilter) => {
		const terms = searchTerms(query);
		const items = workspaces.filter((item, i) => {
			if (filter === 'same' && !linked.has(item)) return false;
			if (filter === 'archived' && !item.archived) return false;
			if (filter === 'available' && item.archived) return false;
			if (filter === 'encrypted' && !item.vault) return false;
			if (filter === 'plaintext' && item.vault) return false;
			return terms.every(term => keys[i]!.includes(term));
		});
		return preferName(items, query);
	};
	return {linked, matches};
}

// Move within a bounded list of management actions. Navigation only moves
// focus. A user must still activate a button to switch or change an entry.
export function managerRows<T>(
	items: readonly T[],
	size: number,
	row: (item: T) => HTMLElement,
	search?: HTMLInputElement,
	adjacent?: (direction: -1 | 1) => boolean,
) {
	const list = group('');
	const pager = group('pager');
	const pages = Math.ceil(items.length / size);
	let page = 0;
	const focus = (index: number) => {
		const entry = list.children.item(index);
		(entry?.querySelector<HTMLButtonElement>('.switch-target') ?? entry?.querySelector('button'))?.focus();
	};
	const draw = (next: number) => {
		page = next;
		list.replaceChildren(...items.slice(page * size, (page + 1) * size).map(row));
		paginate(pager, page, pages, step => {
			draw(page + step);
			list.scrollIntoView({block: 'nearest'});
			focus(0);
		});
	};
	const edge = (last: boolean) => {
		if (!pages) return false;
		const next = last ? pages - 1 : 0;
		if (page !== next) draw(next);
		focus(last ? list.childElementCount - 1 : 0);
		return true;
	};
	const navigate = (event: KeyboardEvent) => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !items.length) return;
		if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Escape'].includes(event.key)) return;
		const index = Array.from(list.children).findIndex(entry => entry.contains(document.activeElement));
		const last = list.childElementCount - 1;
		if (event.key === 'ArrowDown') {
			if (index < last) focus(index + 1);
			else if (page + 1 < pages) {
				draw(page + 1);
				focus(0);
			} else adjacent?.(1);
		} else if (event.key === 'ArrowUp') {
			if (index < 0) focus(last);
			else if (index > 0) focus(index - 1);
			else if (page) {
				draw(page - 1);
				focus(list.childElementCount - 1);
			} else if (!adjacent?.(-1)) search?.focus();
		} else if (event.key === 'PageDown' || event.key === 'PageUp') {
			const next = page + (event.key === 'PageDown' ? 1 : -1);
			if (next >= 0 && next < pages) {
				draw(next);
				focus(0);
			} else focus(next < 0 ? 0 : last);
		} else if ((event.key === 'Home' || event.key === 'End') && index >= 0) edge(event.key === 'End');
		else if (event.key === 'Escape' && search && index >= 0) search.focus();
		else return;
		event.preventDefault();
	};
	draw(0);
	list.onkeydown = navigate;
	return {list, pager, navigate, edge};
}

export function managerSearch(
	placeholder: string,
	filterLabel: string,
	options: [string, string][],
	label = placeholder,
) {
	const input = searchInput(placeholder, label);
	input.title =
		'Use Up and Down to move between rows. From a row, Home and End jump to the first and last results. Page Up and Page Down change pages. Escape returns to search or clears filters.';
	input.setAttribute('aria-description', input.title);
	const filter = node('select', 'manager-filter');
	filter.setAttribute('aria-label', filterLabel);
	for (const [value, title] of options) {
		const option = node('option', '', title);
		option.value = value;
		filter.append(option);
	}
	return {input, filter};
}

export function workspaceSwitcher({workspaces}: Workspace, choose: (action: WorkspaceAction) => void) {
	const {dialog, dismiss} = transientDialog('workspace-switcher', 'Workspaces');
	const open = (action: WorkspaceAction) => {
		dismiss();
		choose(action);
	};
	const close = iconButton('Close workspaces', 'close', dismiss);
	const body = group(
		'dialog-body',
		node(
			'p',
			'muted',
			'Switching changes the active worktree and library for the desktop and CLI. It won’t move or sync files.',
		),
	);
	const index = workspaceIndex(workspaces);
	const row = (item: Workspace['workspaces'][number]) => {
		const {name, active, projectCount} = item;
		const heading = group('workspace-title', node('h3', '', name));
		if (active) heading.append(node('span', 'current-workspace', 'Active'));
		heading.append(node('span', 'muted', projectCount + (projectCount === 1 ? ' project' : ' projects')));
		const storage = !item.vault
			? 'Plaintext'
			: !active && index.linked.has(item)
				? 'Same encrypted library'
				: 'Encrypted';
		heading.append(node('span', 'muted', storage));
		const actions = group('workspace-actions');
		const action = (label: string, workspace: 'switch' | 'archive' | 'unarchive' | 'rename', style = 'link') => {
			const control = button(label, () => open({workspace, target: name}), 'small ' + style);
			control.setAttribute('aria-label', (workspace === 'switch' ? 'Switch to' : label) + ' ' + name);
			if (workspace === 'switch') control.classList.add('switch-target');
			actions.append(control);
		};
		if (item.archived) action('Unarchive', 'unarchive', '');
		else {
			action('Rename', 'rename');
			if (!active) {
				action('Archive', 'archive');
				action('Switch', 'switch', '');
			}
		}
		return group(
			'workspace-entry',
			group('workspace-header', heading, actions),
			group(
				'workspace-roots',
				node('span', '', 'Worktree'),
				node('span', 'path', visiblePath(item.worktreeRoot)),
				node('span', '', 'Library'),
				node('span', 'path', visiblePath(item.libraryRoot)),
			),
		);
	};
	const count = node('span', 'count');
	count.setAttribute('role', 'status');
	const results = group('');
	const options: [WorkspaceFilter, string][] = [['all', 'All workspaces']];
	if (workspaces.some(item => item.archived)) options.push(['available', 'Available'], ['archived', 'Archived']);
	if (index.linked.size) options.push(['same', 'Same library']);
	if (workspaces.some(item => item.vault) && workspaces.some(item => !item.vault))
		options.push(['encrypted', 'Encrypted'], ['plaintext', 'Plaintext']);
	const {input, filter} = managerSearch('Find a workspace, folder, status or storage type', 'Show workspaces', options);
	input.dataset.dialogFind = '';
	const searchField = workspaces.length > 1 ? input : undefined;
	const update = () => {
		const scope = options[filter.selectedIndex]?.[0] ?? 'all';
		const matches = index.matches(input.value, scope);
		count.textContent =
			matches.length === workspaces.length ? String(matches.length) : matches.length + ' / ' + workspaces.length;
		results.replaceChildren();
		if (!matches.length) results.append(node('p', 'diff-empty', 'No matching workspaces.'));
		const available = matches.filter(item => !item.archived);
		const archived = matches.filter(item => item.archived);
		const details = node('details');
		const first = managerRows(
			available,
			8,
			row,
			searchField,
			(step): boolean => step === 1 && details.open && old.edge(false),
		);
		const old = managerRows(archived, 8, row, searchField, (step): boolean => step === -1 && first.edge(true));
		results.append(first.list, first.pager);
		if (archived.length) {
			details.append(node('summary', '', 'Archived workspaces (' + archived.length + ')'), old.list, old.pager);
			details.open = !!input.value.trim() || scope !== 'all';
			results.append(details);
		}
		input.onkeydown = event => {
			if (event.isComposing) return;
			if (event.key === 'Escape' && (input.value || scope !== 'all')) {
				event.preventDefault();
				input.value = '';
				filter.value = 'all';
				update();
			} else if (available.length) first.navigate(event);
			else if (details.open) old.navigate(event);
		};
		body.scrollTop = 0;
	};
	filter.onchange = update;
	input.oninput = update;
	input.autofocus = true;
	update();
	body.append(results);
	const search = group('quick-input', icon('search'), input);
	if (filter.options.length > 1) search.append(filter);
	dialog.append(
		group('dialog-head', icon('drive'), node('h2', '', 'Workspaces'), count, close),
		...(searchField ? [search] : []),
		body,
		group(
			'dialog-actions',
			button('Add workspace', () => open({workspace: 'add'}), 'primary', 'plus'),
		),
	);
	document.body.append(dialog);
	dialog.showModal();
}

export interface Choice {
	label: string;
	hint?: string;
	glyph: Icon;
	run: () => void;
}
interface ChoiceGroup {
	title: string;
	choices: Choice[];
	total: number;
}
interface QuickOptions {
	projects: readonly string[];
	pinned: ReadonlySet<string>;
	checks: ReadonlyMap<string, ReturnType<typeof indexCheck>>;
	actions: readonly Choice[];
	workspaces: Workspace['workspaces'];
	projectLabel: (id: string) => string;
	open: (id: string, query: string) => void;
	reviewProject: (id: string) => void;
	settings: (term: string) => Choice[];
	switchWorkspace: (name: string) => void;
}
const scopes = [
	['All', 'Search projects, files, workspaces, commands and settings'],
	['Projects', 'Find a project'],
	['Needs review', 'Find a project that needs review'],
	['Files', 'Find a saved file in checked projects'],
	['Workspaces', 'Find another workspace by name or folder'],
	['Commands', 'Find a command'],
	['Settings', 'Find a setting'],
] as const;
type Scope = (typeof scopes)[number][0];
const pageSize = 12;

function needsReview(check: ReturnType<typeof indexCheck> | undefined) {
	return check === null || !!check?.attention;
}

type Match = 'exact' | 'name' | 'partial' | 'hint';
interface FileRanks {
	exact: number;
	name: number;
}

function pathMatch(key: string, query: string): Match {
	if (key === query) return 'exact';
	return query && key.endsWith('/' + query) ? 'name' : 'partial';
}

function commandMatch(label: string, query: string): Match {
	if (label === query) return 'exact';
	return label.startsWith(query + ' ') || label.endsWith(' ' + query) ? 'name' : 'partial';
}

function fileMatch(file: string, query: string): Match {
	// The index already found the substring. Only normalize again at a possible
	// path boundary or when Unicode, escaping or slash conversion can move it.
	const start = file.length - query.length;
	if (start === 0 || file[start - 1] === '/') {
		if (file.endsWith(query)) return start ? 'name' : 'exact';
	} else if (!/[^ -~]|\\/u.test(file)) return 'partial';
	return pathMatch(searchKey(file), query);
}

// Keep at most one page of each kind of match, even when Up wraps to the last
// page of a very large index. Preserve source order within each kind.
function rankedPage<T>(
	title: string,
	start: number,
	visit: (
		collect: (rank: Match) => T[] | undefined,
		append: (length: number, row: (index: number) => T) => void,
	) => void,
	choice: (row: T) => Choice,
	previous?: FileRanks,
): ChoiceGroup {
	// On repeated file searches the previous counts let us page in a single pass.
	// Verify them against this scan before using the rows. Never retain names.
	const section = (before = 0) => ({skip: Math.max(0, start - before), count: 0, rows: new Array<T>()});
	const sections = {
		exact: section(),
		name: section(previous?.exact),
		partial: section(previous && previous.exact + previous.name),
		hint: section(),
	};
	const collect = (rank: Match) => {
		const list = sections[rank];
		if (list.count++ >= list.skip && list.rows.length < pageSize) return list.rows;
		return undefined;
	};
	const append = (length: number, row: (index: number) => T) => {
		const list = sections.partial;
		const from = Math.max(0, list.skip - list.count);
		const to = Math.min(length, from + pageSize - list.rows.length);
		for (let i = from; i < to; i++) list.rows.push(row(i));
		list.count += length;
	};
	visit(collect, append);
	const lists = Object.values(sections);
	let total = 0;
	let shifted = false;
	for (const list of lists) {
		// Only a later page with hits displaced by a higher rank needs a second pass.
		const skip = Math.max(0, start - total);
		if (total >= start + pageSize || total + list.count <= start) list.rows.length = 0;
		else if (list.skip !== skip && list.count) shifted = true;
		list.skip = skip;
		total += list.count;
	}
	if (shifted) {
		for (const list of lists) {
			list.count = 0;
			list.rows.length = 0;
		}
		visit(collect, append);
	}
	if (previous) {
		previous.exact = sections.exact.count;
		previous.name = sections.name.count;
	}
	return {
		title,
		total,
		choices: lists
			.flatMap(list => list.rows)
			.slice(0, pageSize)
			.map(choice),
	};
}

// Each group has a place on the first page, even with thousands of matching filenames.
// Count every hit but only construct buttons and callbacks for the current page.
export function quickResults(
	source: QuickOptions,
	query: string,
	scope: Scope = 'All',
	page = 0,
	fileRanks?: FileRanks,
) {
	const term = query.trim().toLowerCase();
	const parts = searchTerms(term);
	const phrase = parts.join(' ');
	const typed = exactQuery(query);
	const include = (group: Scope) => scope === 'All' || scope === group;
	const matches = (key: string) => parts.every(part => key.includes(part));
	const start = page * pageSize;
	const review = scope === 'Needs review';
	const projects = rankedPage<string>(
		review ? 'Needs review' : 'Projects',
		start,
		collect => {
			if (!include('Projects') && !review) return;
			for (const id of source.projects) {
				const key = searchKey(source.projectLabel(id));
				if (matches(key) && (!review || needsReview(source.checks.get(id)))) collect(pathMatch(key, typed))?.push(id);
			}
		},
		id => ({
			label: visiblePath(source.projectLabel(id)),
			glyph: source.pinned.has(id) ? 'pin' : 'folder',
			...(review && {hint: projectStatus(source.checks.get(id)).label}),
			run: () => (review ? source.reviewProject(id) : source.open(id, '')),
		}),
	);
	const files = rankedPage<{id: string; file: string}>(
		'Files in checked projects',
		start,
		(collect, append) => {
			if (scope !== 'Files' && !(scope === 'All' && term)) return;
			for (const id of source.projects) {
				const check = source.checks.get(id);
				if (!check) continue;
				const remaining = fileTerms(searchKey(source.projectLabel(id)), parts);
				const terms = remaining.length || scope === 'Files' ? remaining : parts;
				if (!terms.length) {
					// Browsing all checked files can skip whole projects without walking their indexes.
					append(check.files.length, i => ({id, file: check.files[i]!}));
				} else {
					const relative = terms.join(' ');
					const fileQuery = relative === phrase ? typed : relative;
					for (const file of check.matches(terms)) collect(fileMatch(file, fileQuery))?.push({id, file});
				}
			}
		},
		({id, file}) => {
			const path = visiblePath(file);
			return {label: path, hint: visiblePath(source.projectLabel(id)), glyph: 'file', run: () => source.open(id, path)};
		},
		fileRanks,
	);
	const folders = scope === 'Workspaces';
	const workspaces = rankedPage<Workspace['workspaces'][number]>(
		'Workspaces',
		start,
		collect => {
			if (!include('Workspaces')) return;
			for (const item of source.workspaces) {
				const {name, active, archived, worktreeRoot, libraryRoot} = item;
				if (active || archived) continue;
				const key = searchKey(name);
				const label = 'switch to ' + key;
				if (!matches(folders ? [label, searchKey(worktreeRoot ?? ''), searchKey(libraryRoot ?? '')].join('\n') : label))
					continue;
				collect(key === typed || label === typed ? 'exact' : matches(label) ? 'name' : 'partial')?.push(item);
			}
		},
		item => {
			const {name, worktreeRoot, libraryRoot} = item;
			const label = 'Switch to ' + name;
			const library =
				folders &&
				libraryRoot &&
				matches(searchKey(label) + '\n' + searchKey(libraryRoot)) &&
				!matches(searchKey(label) + '\n' + searchKey(worktreeRoot));
			return {
				label,
				glyph: 'drive',
				...(folders &&
					worktreeRoot && {hint: library ? 'Library · ' + visiblePath(libraryRoot) : visiblePath(worktreeRoot)}),
				run: () => source.switchWorkspace(name),
			};
		},
	);
	const commands = rankedPage<Choice>(
		'Commands',
		start,
		collect => {
			if (!include('Commands')) return;
			// Keep forgiving spacing for ordinary commands unless a literal name matches.
			const command =
				typed !== phrase && source.actions.some(item => commandMatch(searchKey(item.label), typed) !== 'partial')
					? typed
					: phrase;
			for (const item of source.actions) {
				const label = searchKey(item.label);
				if (matches(label)) collect(commandMatch(label, command))?.push(item);
				else if (item.hint && matches(label + ' ' + searchKey(item.hint))) collect('hint')?.push(item);
			}
		},
		item => item,
	);
	const matchesSettings = scope === 'Settings' || (scope === 'All' && term) ? source.settings(term) : [];
	const settings = {
		title: 'Settings',
		choices: matchesSettings.slice(start, start + pageSize),
		total: matchesSettings.length,
	};
	const groups = term
		? [projects, files, workspaces, commands, settings]
		: [commands, projects, files, workspaces, settings];
	const pages = Math.ceil(Math.max(...groups.map(group => group.total)) / pageSize);
	const total = groups.reduce((n, group) => n + group.total, 0);
	return {groups: groups.filter(group => group.choices.length), pages, total};
}

// Native dialog focus containment keeps global key bindings and underlying actions out of reach.
export function quickSwitcher(source: QuickOptions) {
	const {dialog, dismiss} = transientDialog('switcher', 'Quick switcher');
	const input = searchInput(scopes[0][1]);
	input.dataset.dialogFind = '';
	input.setAttribute('role', 'combobox');
	input.setAttribute('aria-expanded', 'true');
	input.setAttribute('aria-autocomplete', 'list');
	const results = group('quick-results');
	results.id = 'quick-results';
	results.setAttribute('role', 'listbox');
	results.setAttribute('aria-label', 'Results');
	input.setAttribute('aria-controls', results.id);
	const close = button('Esc', dismiss, 'small');
	close.setAttribute('aria-label', 'Close quick switcher');
	const tabs = group('quick-scopes');
	tabs.setAttribute('role', 'group');
	tabs.setAttribute('aria-label', 'Search in');
	input.setAttribute(
		'aria-description',
		'Ctrl+Up or Ctrl+Down jumps between result groups. Ctrl+Page Up or Ctrl+Page Down changes the search category.',
	);
	let scope: Scope = 'All';
	const pager = group('pager quick-pager');
	const count = node('span', 'quick-count');
	count.setAttribute('role', 'status');
	const jump = node('span');
	jump.append(node('kbd', '', 'Ctrl ↑↓'), ' Group');
	const footer = group(
		'quick-footer',
		node('kbd', '', '↑ ↓'),
		'Move',
		node('kbd', '', 'Enter'),
		'Open',
		jump,
		count,
		pager,
	);
	dialog.append(group('quick-input', icon('search'), input, close), tabs, results, footer);
	const options: HTMLButtonElement[] = [];
	const starts: number[] = [];
	const fileRanks = {exact: 0, name: 0};
	let index = 0;
	let page = 0;
	let pages = 0;
	const select = (i: number, scroll = true) => {
		options[index]?.setAttribute('aria-selected', 'false');
		if (!options.length) {
			input.removeAttribute('aria-activedescendant');
			return;
		}
		index = (i + options.length) % options.length;
		const current = options[index]!;
		current.setAttribute('aria-selected', 'true');
		input.setAttribute('aria-activedescendant', current.id);
		if (scroll) current.scrollIntoView({block: 'nearest'});
	};
	const draw = (next = 0, last = false) => {
		page = next;
		const result = quickResults(source, input.value, scope, page, fileRanks);
		pages = result.pages;
		count.textContent = result.total + (result.total === 1 ? ' result' : ' results');
		results.replaceChildren();
		options.length = 0;
		starts.length = 0;
		jump.hidden = result.groups.length < 2;
		for (const {title, choices, total} of result.groups) {
			starts.push(options.length);
			const offset = page * pageSize;
			const range = total > pageSize ? ' · ' + (offset + 1) + '–' + (offset + choices.length) + ' of ' + total : '';
			const section = group('quick-section', node('div', 'side-label', title + range));
			section.setAttribute('role', 'group');
			section.setAttribute('aria-label', title);
			for (const [i, choice] of choices.entries()) {
				const slot = options.length;
				const el = button(
					'',
					() => {
						dismiss();
						choice.run();
					},
					'quick-option',
					choice.glyph,
				);
				el.append(node('span', 'option-title', choice.label));
				if (choice.hint) el.append(node('span', 'option-hint', choice.hint));
				el.setAttribute('role', 'option');
				el.setAttribute('aria-selected', 'false');
				el.setAttribute('aria-posinset', String(offset + i + 1));
				el.setAttribute('aria-setsize', String(total));
				el.id = 'choice-' + slot;
				el.tabIndex = -1;
				el.onpointermove = event => {
					if (event.movementX || event.movementY) select(slot, false);
				};
				options.push(el);
				section.append(el);
			}
			results.append(section);
		}
		if (!options.length) {
			const message =
				scope === 'Files'
					? 'No matching saved files. Open a project or use Check projects to search more files.'
					: 'No matches. Try another search or change the scope.';
			results.append(node('p', 'diff-empty', message));
		}
		paginate(pager, page, pages, step => {
			draw(page + step);
			input.focus();
		});
		results.scrollTop = 0;
		select(last ? options.length - 1 : 0, last);
	};
	for (const [name, prompt] of scopes) {
		if ((name === 'Projects' || name === 'Files') && !source.projects.length) continue;
		if (name === 'Needs review' && !source.projects.some(id => needsReview(source.checks.get(id)))) continue;
		if (name === 'Workspaces' && !source.workspaces.some(item => !item.archived && !item.active)) continue;
		const tab = button(
			name,
			() => {
				scope = name;
				input.placeholder = prompt;
				input.setAttribute('aria-label', prompt);
				for (const el of tabs.querySelectorAll('button')) el.setAttribute('aria-pressed', String(el === tab));
				draw();
				input.focus();
			},
			'small quick-scope',
		);
		tab.title = prompt + ' · Ctrl+Page Up or Ctrl+Page Down to change category';
		tab.setAttribute('aria-pressed', String(name === scope));
		tabs.append(tab);
	}
	input.oninput = () => draw();
	input.onkeydown = e => {
		if (e.isComposing || e.altKey || e.metaKey) return;
		if (e.ctrlKey) {
			if (e.shiftKey) return;
			if (starts.length > 1 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
				e.preventDefault();
				const group = starts.findLastIndex(start => start <= index);
				const offset = e.key === 'ArrowDown' ? 1 : -1;
				select(starts[(group + starts.length + offset) % starts.length]!);
			} else if (e.key === 'PageDown' || e.key === 'PageUp') {
				e.preventDefault();
				const choices = Array.from(tabs.querySelectorAll('button'));
				const active = choices.findIndex(choice => choice.getAttribute('aria-pressed') === 'true');
				const offset = e.key === 'PageDown' ? 1 : -1;
				choices[(active + choices.length + offset) % choices.length]?.click();
			}
			return;
		}
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const next = index + (e.key === 'ArrowDown' ? 1 : -1);
			if (pages > 1 && next >= options.length) draw((page + 1) % pages);
			else if (pages > 1 && next < 0) draw((page + pages - 1) % pages, true);
			else select(next);
		} else if (e.key === 'PageDown' || e.key === 'PageUp') {
			e.preventDefault();
			if (e.key === 'PageDown' && page + 1 < pages) draw(page + 1);
			else if (e.key === 'PageUp' && page) draw(page - 1);
			else select(e.key === 'PageDown' ? options.length - 1 : 0);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			if (!e.repeat) options[index]?.click();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			dismiss();
		}
	};
	document.body.append(dialog);
	draw();
	dialog.showModal();
	input.focus();
}
