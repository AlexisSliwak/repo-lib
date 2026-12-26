import type {Workspace, WorkspaceAction} from './contracts.js';
import {fileTerms, searchKey, searchTerms, type indexCheck} from './catalog.js';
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
	const row = (item: Workspace['workspaces'][number]) => {
		const {name, active, projectCount} = item;
		const heading = group('workspace-title', node('h3', '', name));
		if (active) heading.append(node('span', 'current-workspace', 'Active'));
		heading.append(node('span', 'muted', projectCount + (projectCount === 1 ? ' project' : ' projects')));
		const actions = group('workspace-actions');
		const action = (label: string, workspace: 'switch' | 'archive' | 'unarchive' | 'rename', style = 'link') => {
			const control = button(label, () => open({workspace, target: name}), 'small ' + style);
			control.setAttribute('aria-label', (workspace === 'switch' ? 'Switch to' : label) + ' ' + name);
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
	const input = searchInput('Find a workspace or folder');
	const count = node('span', 'count');
	count.setAttribute('role', 'status');
	const results = group('');
	const pageSize = 8;
	const keys = workspaces.map(({name, worktreeRoot, libraryRoot}) =>
		[name, worktreeRoot, libraryRoot].map(searchKey).join('\n'),
	);
	const section = (items: typeof workspaces, container: HTMLElement) => {
		const list = group('');
		const pager = group('pager');
		const draw = (page: number) => {
			list.replaceChildren(...items.slice(page * pageSize, (page + 1) * pageSize).map(row));
			paginate(pager, page, Math.ceil(items.length / pageSize), step => {
				draw(page + step);
				list.scrollIntoView({block: 'start'});
				list.querySelector('button')?.focus({preventScroll: true});
			});
		};
		draw(0);
		container.append(list, pager);
	};
	const update = () => {
		const terms = searchTerms(input.value);
		const matches = terms.length
			? workspaces.filter((_, i) => terms.every(term => keys[i]!.includes(term)))
			: workspaces;
		count.textContent =
			matches.length === workspaces.length ? String(matches.length) : matches.length + ' / ' + workspaces.length;
		results.replaceChildren();
		if (!matches.length) results.append(node('p', 'diff-empty', 'No matching workspaces.'));
		section(
			matches.filter(item => !item.archived),
			results,
		);
		const archived = matches.filter(item => item.archived);
		if (archived.length) {
			const details = node('details');
			details.append(node('summary', '', 'Archived workspaces (' + archived.length + ')'));
			details.open = !!terms.length;
			section(archived, details);
			results.append(details);
		}
		body.scrollTop = 0;
	};
	input.oninput = update;
	input.autofocus = true;
	update();
	body.append(results);
	dialog.append(
		group('dialog-head', icon('drive'), node('h2', '', 'Workspaces'), count, close),
		...(workspaces.length > 1 ? [group('quick-input', icon('search'), input)] : []),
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
	settings: (term: string) => Choice[];
	switchWorkspace: (name: string) => void;
}
const scopes = [
	['All', 'Search projects, files, workspaces, commands and settings'],
	['Projects', 'Find a project'],
	['Files', 'Find a saved file in checked projects'],
	['Workspaces', 'Find a workspace to switch to'],
	['Commands', 'Find a command'],
	['Settings', 'Find a setting'],
] as const;
type Scope = (typeof scopes)[number][0];
const pageSize = 12;

// Each group has a place on the first page, even with thousands of matching filenames.
// Count every hit but only construct buttons and callbacks for the current page.
export function quickResults(source: QuickOptions, query: string, scope: Scope = 'All', page = 0) {
	const term = query.trim().toLowerCase();
	const parts = searchTerms(term);
	const include = (group: Scope) => scope === 'All' || scope === group;
	const matches = (text: string) => {
		const key = searchKey(text);
		return parts.every(part => key.includes(part));
	};
	const start = page * pageSize;
	const end = start + pageSize;
	const collect = (group: ChoiceGroup) => {
		const at = group.total++;
		return at >= start && at < end;
	};
	const projects: ChoiceGroup = {title: 'Projects', choices: [], total: 0};
	const files: ChoiceGroup = {title: 'Files in checked projects', choices: [], total: 0};
	const workspaces: ChoiceGroup = {title: 'Workspaces', choices: [], total: 0};
	const findFiles = scope === 'Files' || (scope === 'All' && !!term);
	if (include('Projects') || findFiles) {
		for (const id of source.projects) {
			const label = source.projectLabel(id);
			const key = searchKey(label);
			if (include('Projects') && parts.every(part => key.includes(part)) && collect(projects)) {
				projects.choices.push({
					label: visiblePath(label),
					glyph: source.pinned.has(id) ? 'pin' : 'folder',
					run: () => source.open(id, ''),
				});
			}
			if (!findFiles) continue;
			const check = source.checks.get(id);
			if (!check) continue;
			const remaining = fileTerms(key, parts);
			const terms = remaining.length || scope === 'Files' ? remaining : parts;
			const addFile = (file: string) => {
				const path = visiblePath(file);
				files.choices.push({label: path, hint: visiblePath(label), glyph: 'file', run: () => source.open(id, path)});
			};
			if (!terms.length) {
				// Browsing all checked files can skip whole projects without walking their indexes.
				const offset = files.total;
				files.total += check.files.length;
				for (let i = Math.max(0, start - offset); i < Math.min(end - offset, check.files.length); i++)
					addFile(check.files[i]!);
			} else {
				for (const file of check.matches(terms)) if (collect(files)) addFile(file);
			}
		}
	}
	if (include('Workspaces')) {
		for (const {name, active, archived} of source.workspaces) {
			const label = 'Switch to ' + name;
			if (active || archived || !matches(label) || !collect(workspaces)) continue;
			workspaces.choices.push({label, glyph: 'drive', run: () => source.switchWorkspace(name)});
		}
	}
	const slice = (title: string, choices: Choice[]) => ({
		title,
		choices: choices.slice(start, end),
		total: choices.length,
	});
	const commands = slice(
		'Commands',
		include('Commands') ? source.actions.filter(item => matches(item.label + ' ' + (item.hint ?? ''))) : [],
	);
	const settings = slice('Settings', scope === 'Settings' || (scope === 'All' && term) ? source.settings(term) : []);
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
	let scope: Scope = 'All';
	const pager = group('pager quick-pager');
	const count = node('span', 'quick-count');
	count.setAttribute('role', 'status');
	const footer = group(
		'quick-footer',
		node('kbd', '', '↑ ↓'),
		'Navigate',
		node('kbd', '', 'Enter'),
		'Open',
		count,
		pager,
	);
	dialog.append(group('quick-input', icon('search'), input, close), tabs, results, footer);
	const options: HTMLButtonElement[] = [];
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
		const result = quickResults(source, input.value, scope, page);
		pages = result.pages;
		count.textContent = result.total + (result.total === 1 ? ' result' : ' results');
		results.replaceChildren();
		options.length = 0;
		for (const {title, choices, total} of result.groups) {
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
		tab.setAttribute('aria-pressed', String(name === scope));
		tabs.append(tab);
	}
	input.oninput = () => draw();
	input.onkeydown = e => {
		if (e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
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
