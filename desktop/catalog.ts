import type {FileCondition, StoredFile} from '../src/core/workflows.js';
import type {ProfileView} from '../src/core/profiles.js';
import type {ProjectCheck} from './contracts.js';
import {
	button,
	group,
	icon,
	iconButton,
	node,
	paginate,
	searchInput,
	size,
	visiblePath,
	type Icon,
} from './elements.js';

export const conditions: Record<FileCondition, {label: string; glyph: Icon; description: string}> = {
	different: {
		label: 'Different',
		glyph: 'different',
		description: 'The two copies differ. Compare them before choosing which to keep.',
	},
	missing: {
		label: 'Library only',
		glyph: 'archive',
		description: 'No worktree copy. Restore can bring it back. Refresh keeps the saved copy.',
	},
	tracked: {
		label: 'Git tracked',
		glyph: 'git',
		description: 'Git now tracks this path. Refresh or Restore can remove the saved copy after review.',
	},
	blocked: {
		label: 'Unavailable',
		glyph: 'alert',
		description: 'Check for a link, folder conflict, permission issue or recent change. Reload when the path is safe.',
	},
	unchecked: {
		label: 'Not checked',
		glyph: 'clock',
		description: 'The copies have the same size. Use Check all sizes for a full comparison.',
	},
	same: {
		label: 'In sync',
		glyph: 'checkCircle',
		description: 'The saved and local copies were identical at the last check.',
	},
};

const linkedChanges: Record<NonNullable<StoredFile['linkChange']>, typeof conditions.different> = {
	local: {
		label: 'Local edit',
		glyph: 'store',
		description: 'Only this worktree changed since the last match. Review updating the linked library.',
	},
	incoming: {
		label: 'Incoming',
		glyph: 'restore',
		description: 'The linked library changed since the last match. Review updating this worktree.',
	},
	conflict: {
		label: 'Both changed',
		glyph: 'alert',
		description:
			'Both copies changed since the last match. Compare them, then choose a version or keep both unchanged.',
	},
	unknown: {
		label: 'Choose a side',
		glyph: 'alert',
		description: 'These copies differ and have no known match. Compare them before choosing which version to use.',
	},
	match: {
		label: 'Match found',
		glyph: 'checkCircle',
		description: 'Both files match. Sync to remember this for future comparisons without rewriting either file.',
	},
};

function needsChoice(row: StoredFile) {
	return row.linkChange === 'conflict' || row.linkChange === 'unknown';
}

export function projectIcon(id: string) {
	let hash = 0;
	for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
	const folder = group('project-icon tone-' + (hash % 6), node('span', 'sheets'));
	folder.setAttribute('aria-hidden', 'true');
	return folder;
}

export function fileIcon(file: string) {
	const name = file.toLowerCase().split('/').pop()!;
	if (/^\.env(\.|$)/u.test(name) || /\.(json|toml|ya?ml|ini|conf)$/u.test(name)) return icon('env');
	if (/\.(ps1|sh|cmd|bat)$/u.test(name)) return icon('terminal');
	return icon(/\.(txt|md|log|csv)$/u.test(name) ? 'text' : 'file');
}

interface Page {
	page: number;
	descending: boolean;
	sort: 'name' | 'filename' | 'status' | 'largest' | 'smallest';
	query: string;
	searchIn: 'all' | 'projects' | 'files' | 'filename' | 'folder';
	folder: string;
	filter: string;
	scope: string;
}
export const initialPage = (): Page => ({
	page: 0,
	descending: false,
	sort: 'name',
	query: '',
	searchIn: 'all',
	folder: '',
	filter: 'all',
	scope: 'all',
});

export function hasListFilters(state: Page) {
	return !!state.query || !!state.folder || state.searchIn !== 'all' || state.filter !== 'all' || state.scope !== 'all';
}

export type FilterOption = [id: string, title: string, count: number];

export function projectStatus(check: ProjectCheck | null | undefined) {
	if (check === null) return {kind: 'blocked', label: 'Unavailable', glyph: 'alert'} as const;
	if (!check) return {kind: 'unchecked', label: 'Not checked', glyph: 'clock'} as const;
	if (!check.files.length) return {kind: 'empty-result', label: 'No stored files', glyph: 'archive'} as const;
	if (check.attention) return {kind: 'different', label: check.attention + ' to review', glyph: 'different'} as const;
	return {kind: 'same', label: 'In sync', glyph: 'checkCircle'} as const;
}

export function filterTabs(state: Page, label: string, options: FilterOption[], reset: () => void) {
	const tabs = group('condition-tabs');
	tabs.setAttribute('role', 'group');
	tabs.setAttribute('aria-label', label);
	for (const [id, title, count] of options) {
		const tab = button(
			title,
			() => {
				state.filter = id;
				for (const option of tabs.querySelectorAll('button'))
					option.setAttribute('aria-pressed', String(tab === option));
				reset();
			},
			'condition-tab ' + id,
		);
		tab.setAttribute('aria-pressed', String(state.filter === id));
		tab.append(node('span', '', String(count)));
		tabs.append(tab);
	}
	return tabs;
}

interface ListOptions {
	files: boolean;
	state: Page;
	hint: string;
	items: string[];
	filter?: (item: string) => boolean;
	projectLabel?: (id: string) => string;
	matchedFile?: (item: string, terms: string[]) => string | undefined;
	onResults?: (matches: readonly string[]) => void;
	render: (id: string) => {row: HTMLElement; showMatch?: (file: string | undefined, query: string) => void};
	save: () => void;
	clearFilters: () => void;
	sortPinned?: (id: string) => boolean;
	sortFiles?: (a: string, b: string) => number;
}
const order = new Intl.Collator(undefined, {numeric: true});
const statusOrder = Object.keys(conditions);
const filename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function compareFiles(a: StoredFile, b: StoredFile, sort: Page['sort']) {
	if (sort === 'filename') {
		const difference = order.compare(filename(a.file), filename(b.file));
		if (difference) return difference;
	} else if (sort === 'status') {
		const difference = statusOrder.indexOf(a.condition) - statusOrder.indexOf(b.condition);
		if (difference) return difference;
	} else if (sort === 'largest' || sort === 'smallest') {
		// Unavailable and tracked files have no size. Never present those as zero-byte copies.
		if (a.storedBytes === undefined || b.storedBytes === undefined) {
			if (a.storedBytes !== b.storedBytes) return a.storedBytes === undefined ? 1 : -1;
		} else if (a.storedBytes !== b.storedBytes) {
			return (a.storedBytes - b.storedBytes) * (sort === 'largest' ? -1 : 1);
		}
	}
	return order.compare(a.file, b.file);
}

export function searchKey(value: string) {
	if (/^[a-z0-9./ _-]+$/u.test(value)) return value;
	// Accept pasted Windows paths while preserving the visible escapes used for control characters.
	return visiblePath(value)
		.normalize()
		.toLowerCase()
		.replace(/\\(?!u\{[0-9a-f]+\})/gu, '/');
}

export function fileSearchKey(file: string, field: Page['searchIn']) {
	if (field === 'filename') return searchKey(filename(file));
	if (field === 'folder') return searchKey(file.slice(0, file.lastIndexOf('/') + 1));
	return searchKey(file);
}

// Keep the spelling of each immediate child. Reuse its place in the sorted
// list when typing narrows the results, but recount matches for every search.
export function indexFolders(folder: string) {
	let ordered: string[] = [];
	return (files: readonly string[]) => {
		const counts = new Map<string, number>();
		for (const file of files) {
			if (!file.startsWith(folder)) continue;
			const slash = file.indexOf('/', folder.length);
			if (slash < 0) continue;
			const child = file.slice(folder.length, slash);
			counts.set(child, (counts.get(child) ?? 0) + 1);
		}
		let names = counts.size && counts.size <= ordered.length ? ordered.filter(name => counts.has(name)) : [];
		if (names.length !== counts.size) {
			ordered = [...counts.keys()].sort(order.compare);
			names = ordered;
		}
		return {names, counts};
	};
}

export function searchTerms(query: string) {
	return query
		.trim()
		.split(/\s+/u)
		.map(term => searchKey(term).replace(/^(?:\.\/)+/u, ''))
		.filter(Boolean);
}

// Only the file part belongs in the filter after opening a project. Accept both
// "atlas dev.yml" and "tools/atlas/dev.yml" without combining different filenames.
export function fileTerms(project: string, terms: string[]) {
	return terms
		.filter(term => !project.includes(term))
		.map(term => {
			for (let slash = term.lastIndexOf('/'); slash > 0; slash = term.lastIndexOf('/', slash - 1)) {
				const prefix = term.slice(0, slash);
				if (prefix === project || project.endsWith('/' + prefix)) return term.slice(slash + 1);
			}
			return term;
		})
		.filter(Boolean);
}

// Index once when results arrive. Both searches drop their index with the
// project check. visiblePath escapes newlines, so each row stays distinct.
export function indexCheck(check: ProjectCheck | null) {
	if (!check) return null;
	const {files} = check;
	const blockSize = 128;
	const blocks: string[] = [];
	for (let i = 0; i < files.length; i += blockSize)
		blocks.push(
			files
				.slice(i, i + blockSize)
				.map(searchKey)
				.join('\n'),
		);
	function* matches(words: string[]): Generator<string, undefined> {
		if (!words.length) {
			yield* files;
			return;
		}
		const terms = words.map(searchKey);
		const longest = terms.reduce((a, b) => (a.length >= b.length ? a : b));
		for (const [index, block] of blocks.entries()) {
			if (!block.includes(longest)) continue;
			const keys = block.split('\n');
			for (let row = 0; row < keys.length; row++) {
				const key = keys[row]!;
				if (terms.length === 1 ? key.includes(longest) : terms.every(term => key.includes(term)))
					yield files[index * blockSize + row]!;
			}
		}
	}
	return {...check, matches};
}

export function listView({
	files,
	state,
	hint,
	items,
	filter,
	projectLabel,
	matchedFile,
	onResults,
	render,
	save,
	clearFilters,
	sortPinned,
	sortFiles,
}: ListOptions) {
	const fields: [Page['searchIn'], string, string][] = files
		? [
				['all', 'Path', 'Find a file'],
				['filename', 'Filename', 'Find a filename'],
				['folder', 'Folder', 'Find a folder'],
			]
		: matchedFile
			? [
					['all', 'All', 'Project or file'],
					['projects', 'Projects', 'Find a project'],
					['files', 'Files', 'Find a saved file'],
				]
			: [['all', 'Projects', 'Find a project']];
	const selected = fields.find(([value]) => value === state.searchIn) ?? fields[0]!;
	state.searchIn = selected[0];
	const input = searchInput(selected[2]);
	input.value = state.query;
	const search = group('search', icon('search'), input, node('kbd', '', hint));
	if (fields.length > 1) {
		const field = node('select', 'catalog-field');
		field.setAttribute('aria-label', 'Search in');
		for (const [value, title] of fields) {
			const option = node('option', '', title);
			option.value = value;
			field.append(option);
		}
		field.value = state.searchIn;
		field.onchange = () => {
			const next = fields[field.selectedIndex];
			if (!next) return;
			state.searchIn = next[0];
			input.placeholder = next[2];
			input.setAttribute('aria-label', input.placeholder);
			normalized = undefined;
			describeSearch();
			reset();
		};
		search.prepend(field);
	}
	function describeSearch() {
		const help =
			state.searchIn === 'files'
				? 'Match words in one saved path in a checked project.'
				: matchedFile && state.searchIn === 'all'
					? 'Combine a project name and words from one saved path.'
					: 'Match words in any order.';
		input.title = help + ' Down focuses results. Enter opens the first match. Esc clears the search, then filters.';
		input.setAttribute('aria-description', input.title);
	}
	describeSearch();
	const sort = button(
		'',
		() => {
			state.descending = !state.descending;
			arrange();
		},
		'small name-order',
		'sort',
	);
	const controls = group('tools catalog-tools', search, sort);
	const list = group('row-list ' + (files ? 'file-list' : 'project-list'));
	const pager = group('pager catalog-pager');
	const count = node('span', 'count');
	count.setAttribute('role', 'status');
	const summary = node('span', 'catalog-summary');
	const clear = button('Clear filters', clearFilters, 'small link catalog-clear');
	const previousPage = iconButton('Previous page', 'back', () => focusAt((state.page - 1) * pageSize));
	const nextPage = iconButton('Next page', 'right', () => focusAt((state.page + 1) * pageSize));
	const currentPage = node('span', 'catalog-current-page');
	summary.append(count, previousPage, currentPage, nextPage, clear);
	const ordered = [...items];
	const pageSize = files ? 60 : 36;
	let normalized: string[] | undefined;
	let visible = new Map<string, ReturnType<ListOptions['render']>>();
	let matches: string[] = [];
	const fileMatches = new Map<string, {file: string; query: string}>();
	const primary = files ? '.file-name' : '.project';
	function draw() {
		const pages = Math.ceil(matches.length / pageSize);
		state.page = Math.max(0, Math.min(state.page, pages - 1));
		save();
		clear.hidden = !matches.length || !hasListFilters(state);
		previousPage.hidden = currentPage.hidden = nextPage.hidden = pages < 2;
		previousPage.disabled = !state.page;
		nextPage.disabled = state.page + 1 >= pages;
		currentPage.textContent = pages > 1 ? state.page + 1 + ' / ' + pages : '';
		count.textContent = matches.length === items.length ? String(items.length) : matches.length + ' / ' + items.length;
		count.setAttribute(
			'aria-label',
			matches.length +
				' of ' +
				items.length +
				(files ? ' files' : ' projects') +
				(pages > 1 ? ', page ' + (state.page + 1) + ' of ' + pages : ''),
		);
		const start = state.page * pageSize;
		// Reuse only rows that stay on screen, never a prior inspection.
		const previous = visible;
		visible = new Map();
		const rows = matches.slice(start, start + pageSize).map(id => {
			const item = previous.get(id) ?? render(id);
			const match = fileMatches.get(id);
			item.showMatch?.(match?.file, match?.query ?? '');
			visible.set(id, item);
			return item.row;
		});
		if (rows.length !== list.childElementCount || rows.some((row, i) => list.children[i] !== row))
			list.replaceChildren(...rows);
		if (!matches.length)
			list.append(
				group(
					'no-matches',
					icon('search'),
					node('strong', '', 'No matches'),
					node(
						'p',
						'muted',
						!files && !matchedFile && state.query.trim()
							? 'Try another project name or use Check projects to search saved filenames.'
							: state.searchIn === 'files'
								? 'Only saved paths in checked projects are searched. Try another path or check more projects.'
								: 'Try another name or change the filters.',
					),
					button('Clear filters', clearFilters, 'small link'),
				),
			);
		paginate(pager, state.page, pages, step => focusAt((state.page + step) * pageSize));
		if (pages > 2) {
			const page = node('input', 'page-number');
			page.type = 'number';
			page.min = '1';
			page.max = String(pages);
			page.required = true;
			page.value = String(state.page + 1);
			page.setAttribute('aria-label', 'Jump to page');
			const jump = () => {
				if (page.reportValidity()) focusAt((page.valueAsNumber - 1) * pageSize);
			};
			page.onkeydown = event => {
				if (event.key === 'Enter' && !event.isComposing) {
					event.preventDefault();
					jump();
				}
			};
			pager.append(page, button('Go', jump, 'small'));
		}
	}
	function focusAt(index: number) {
		if (!matches.length) return;
		const at = Math.max(0, Math.min(index, matches.length - 1));
		const page = Math.floor(at / pageSize);
		if (page !== state.page) {
			state.page = page;
			draw();
		}
		const target = list.children[at % pageSize]?.querySelector<HTMLButtonElement>(primary);
		target?.focus({preventScroll: true});
		target?.scrollIntoView({block: 'nearest'});
		return target;
	}
	function update() {
		const terms = searchTerms(state.query);
		const filesOnly = state.searchIn === 'files';
		if (terms.length && !filesOnly)
			normalized ??= ordered.map(id =>
				files ? fileSearchKey(id, state.searchIn) : searchKey(projectLabel?.(id) ?? id),
			);
		fileMatches.clear();
		matches = ordered.filter((id, i) => {
			if (state.folder && !id.startsWith(state.folder)) return false;
			if (filter && !filter(id)) return false;
			if (!terms.length) return true;
			const key = filesOnly ? undefined : normalized?.[i];
			if (key && terms.every(term => key.includes(term))) return true;
			if (!matchedFile || state.searchIn === 'projects') return false;
			const remaining = key ? fileTerms(key, terms) : terms;
			if (!remaining.length) return true;
			const file = matchedFile(id, remaining);
			if (!file) return false;
			const query =
				remaining.every((term, index) => term === terms[index]) && remaining.length === terms.length
					? state.query
					: remaining.join(' ');
			fileMatches.set(id, {file, query});
			return true;
		});
		// A quick-switcher file choice should land on its full path even when it is
		// also a suffix of many other names. Keep all other matches available.
		if (files && terms.length && state.sort === 'name' && matches.length > 1) {
			const exact = matches.indexOf(state.query);
			if (exact > 0) matches.unshift(...matches.splice(exact, 1));
		}
		onResults?.(matches);
		draw();
	}
	function reset() {
		state.page = 0;
		update();
	}
	function arrange(keepPage = false) {
		const byName = state.sort === 'name';
		sort.hidden = !byName && state.sort !== 'filename';
		sort.title = state.descending ? 'Sort names A–Z' : 'Sort names Z–A';
		sort.lastChild!.textContent = state.descending ? 'Z–A' : 'A–Z';
		list.dataset.sort = state.sort;
		ordered.sort((a, b) => {
			const pinned = sortPinned && Number(sortPinned(b)) - Number(sortPinned(a));
			if (pinned) return pinned;
			if (!byName && sortFiles)
				return state.sort === 'filename' && state.descending ? sortFiles(b, a) : sortFiles(a, b);
			return state.descending ? order.compare(b, a) : order.compare(a, b);
		});
		normalized = undefined;
		if (!keepPage) state.page = 0;
		update();
	}
	input.oninput = () => {
		state.query = input.value;
		reset();
	};
	input.onkeydown = list.onkeydown = event => {
		if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
		if (event.key === 'Escape' && event.target === input && hasListFilters(state)) {
			event.preventDefault();
			if (event.repeat) return;
			if (state.query) {
				state.query = input.value = '';
				reset();
			} else clearFilters();
			return;
		}
		if (!matches.length) return;
		const start = state.page * pageSize;
		const searching = event.target === input;
		const target = event.target;
		if (!(target instanceof HTMLElement) || (!searching && !target.matches(primary))) return;
		const index = searching ? start : start + Array.from(list.children).findIndex(row => row.contains(target));
		switch (event.key) {
			case 'ArrowRight':
			case 'ArrowLeft':
				if (!files || searching) return;
				if (target.getAttribute('aria-expanded') !== String(event.key === 'ArrowRight')) target.click();
				break;
			case 'ArrowDown':
				focusAt(searching ? start : index + 1);
				break;
			case 'ArrowUp':
				if (!index && !searching) input.focus();
				else focusAt(searching ? start + Math.min(list.childElementCount, pageSize) - 1 : index - 1);
				break;
			case 'PageDown':
			case 'PageUp':
				focusAt(index + (event.key === 'PageDown' ? pageSize : -pageSize));
				break;
			case 'Home':
			case 'End':
				if (searching) return;
				focusAt(event.key === 'Home' ? 0 : matches.length - 1);
				break;
			case 'Escape':
				if (searching) return;
				input.focus();
				break;
			case 'Enter':
				if (!searching || !state.query.trim()) return;
				if (!event.repeat) focusAt(start)?.click();
				break;
			default:
				return;
		}
		event.preventDefault();
	};
	arrange(true);
	return {controls, list, pager, count: summary, reset, arrange};
}

function folderNavigation(files: readonly string[], state: Page, reset: () => void) {
	// A reload can remove the last saved file in the previous folder.
	if (state.folder && !files.some(file => file.startsWith(state.folder))) {
		state.folder = '';
		state.page = 0;
	}
	if (!files.some(file => file.includes('/'))) return;
	const panel = group('catalog-folders');
	panel.setAttribute('role', 'navigation');
	panel.setAttribute('aria-label', 'Saved folders');
	const trail = group('folder-trail');
	const children = group('folder-children');
	const pager = group('pager folder-pager');
	let matches = files;
	let expanded = !!state.folder;
	let folders = indexFolders(state.folder);
	const toggle = iconButton(
		'Browse folders',
		'folder',
		() => {
			expanded = !expanded;
			draw();
			if (expanded) focusFolder(children.querySelector('button'));
		},
		'browse-folders',
	);
	panel.onkeydown = event => {
		if (event.key !== 'Escape' || event.isComposing || event.repeat) return;
		event.preventDefault();
		if (expanded) toggle.click();
		toggle.focus();
	};
	function focusFolder(item?: HTMLButtonElement | null) {
		(item ?? trail.querySelector<HTMLElement>('[aria-current]'))?.focus({preventScroll: true});
		panel.scrollIntoView({block: 'nearest'});
	}
	function choose(folder: string) {
		state.folder = folder;
		folders = indexFolders(folder);
		expanded = true;
		reset();
		focusFolder();
	}
	function draw() {
		if (panel.hidden && !expanded && !state.folder) return;
		panel.hidden = !expanded && !state.folder;
		toggle.setAttribute('aria-expanded', String(expanded));
		trail.replaceChildren();
		children.replaceChildren();
		pager.replaceChildren();
		if (panel.hidden) return;
		const crumb = (folder: string, label: string) => {
			if (folder) trail.append(icon('right'));
			if (folder === state.folder) {
				const current = node('span', 'path', label);
				current.setAttribute('aria-current', 'location');
				current.tabIndex = -1;
				trail.append(current);
			} else trail.append(button(label, () => choose(folder), 'small link path'));
		};
		crumb('', 'All folders');
		let prefix = '';
		for (const part of state.folder.split('/')) {
			if (!part) continue;
			prefix += part + '/';
			crumb(prefix, visiblePath(part));
		}
		if (!expanded) return;
		const {names, counts} = folders(matches);
		const pageSize = 6;
		const show = (page: number) => {
			children.replaceChildren();
			for (const name of names.slice(page * pageSize, (page + 1) * pageSize)) {
				const folder = state.folder + name + '/';
				const total = counts.get(name)!;
				const item = button('', () => choose(folder), 'small folder-choice', 'folder');
				item.title = visiblePath(folder) + ' · ' + total + (total === 1 ? ' matching file' : ' matching files');
				item.setAttribute('aria-label', item.title);
				item.append(node('span', 'path', visiblePath(name)), node('span', 'count', String(total)));
				children.append(item);
			}
			if (!names.length) children.append(node('span', 'muted', 'No matching subfolders'));
			paginate(pager, page, Math.ceil(names.length / pageSize), step => {
				show(page + step);
				children.querySelector('button')?.focus();
			});
		};
		show(0);
	}
	panel.append(group('folder-heading', trail, pager), children);
	function onResults(results: readonly string[]) {
		matches = results;
		draw();
	}
	return {toggle, panel, choose, onResults};
}

export function fileBrowser(
	rows: StoredFile[],
	profile: ProfileView,
	state: Page,
	hint: string,
	save: () => void,
	actions: {
		compare: (file: string, scope: string, linked: boolean) => void;
		change: (action: 'customize' | 'share' | 'reset', file: string) => void;
		link?: (action: 'share' | 'detach' | 'sync', file: string) => void;
		full: () => void;
		clearFilters: () => void;
	},
) {
	const overrides = new Set(profile.overrides);
	const shared = new Set(profile.shared);
	const active = profile.profiles.some(p => p.active);
	const map = new Map(rows.map(row => [row.file, row]));
	const counts = new Map<FileCondition, number>();
	for (const row of rows) counts.set(row.condition, 1 + (counts.get(row.condition) ?? 0));
	const filters: FilterOption[] = [['all', 'All files', rows.length]];
	const attention = rows.length - (counts.get('same') ?? 0);
	if (attention) filters.push(['attention', 'Needs review', attention]);
	const links = rows.filter(row => row.linked).length;
	const conflicts = rows.filter(needsChoice).length;
	if (links) filters.push(['linked', 'Linked', links]);
	if (conflicts) filters.push(['conflicts', 'Needs a choice', conflicts]);
	for (const condition of Object.keys(conditions) as FileCondition[]) {
		const n = counts.get(condition);
		if (n) filters.push([condition, conditions[condition].label, n]);
	}
	if (!filters.some(([id]) => id === state.filter)) state.filter = 'all';
	if (!active) state.scope = 'all';
	const items = rows.map(row => row.file);
	const folders = folderNavigation(items, state, () => browser.reset());
	const browser = listView({
		files: true,
		state,
		hint,
		items,
		clearFilters: actions.clearFilters,
		...(folders && {onResults: folders.onResults}),
		save,
		sortFiles: (a, b) => compareFiles(map.get(a)!, map.get(b)!, state.sort),
		filter: file => {
			const row = map.get(file)!;
			const matches =
				state.filter === 'all' ||
				(state.filter === 'attention'
					? row.condition !== 'same'
					: state.filter === 'linked'
						? row.linked === true
						: state.filter === 'conflicts'
							? needsChoice(row)
							: row.condition === state.filter);
			return matches && (state.scope === 'all' || overrides.has(file) === (state.scope === 'profile'));
		},
		render: file => {
			const info = map.get(file)!;
			const override = overrides.has(file);
			const original = override ? profile.current : actions.link ? (info.linked ? 'Linked' : 'Private') : 'Shared';
			const label = visiblePath(file);
			const {condition, localBytes, storedBytes} = info;
			const details =
				info.linkChange && condition !== 'missing' ? linkedChanges[info.linkChange] : conditions[condition];
			const status = group(
				'file-condition ' + (needsChoice(info) ? 'conflict' : condition),
				icon(details.glyph),
				node('span', '', details.label),
			);
			status.title = details.description;
			const scope = node('span', override || info.linked ? 'scope personal' : 'scope', original);
			scope.title = override
				? 'Only in ' + original
				: actions.link
					? info.linked
						? 'Linked to worktrees that join this file'
						: 'Only in this worktree'
					: 'Shared unless a profile has its own version';
			const row = group('row file-row');
			const extra = group('file-details');
			extra.hidden = true;
			const toggle = () => {
				extra.hidden = !extra.hidden;
				more.setAttribute('aria-expanded', String(!extra.hidden));
				name.setAttribute('aria-expanded', String(!extra.hidden));
			};
			const more = iconButton('File options for ' + label, 'right', toggle, 'file-more');
			const name = button('', toggle, 'file-name');
			name.title = label;
			name.setAttribute('aria-label', 'Details for ' + label);
			name.setAttribute('aria-expanded', 'false');
			more.setAttribute('aria-expanded', 'false');
			name.append(fileIcon(file), node('span', 'path', label));
			const preview = group('file-preview');
			if (condition === 'different' || condition === 'missing') {
				const compare = button(
					condition === 'missing' ? 'View saved' : 'Compare',
					() => actions.compare(file, original, !!info.linked),
					'small link compare-file',
				);
				compare.setAttribute('aria-label', compare.textContent + ' ' + label);
				compare.title = 'Display private contents in a read-only comparison';
				preview.append(compare);
			}
			const bytes = node(
				'span',
				'library-size',
				storedBytes === undefined ? 'Size unavailable' : 'Library · ' + size(storedBytes),
			);
			const content = group('file-summary', group('file-identity', name, bytes), scope, status, preview, more);
			const caption = group('details-text', node('p', '', details.description));
			if (storedBytes !== undefined)
				caption.append(
					node('span', 'muted', 'Worktree · ' + size(localBytes ?? null) + '    /    Library · ' + size(storedBytes)),
				);
			extra.append(caption);
			const folder = file.slice(0, file.lastIndexOf('/') + 1);
			if (folders && folder) {
				const browse = button('Browse folder', () => folders.choose(folder), 'small', 'folder');
				browse.setAttribute('aria-label', 'Browse folder ' + visiblePath(folder));
				browse.title = 'Show files under ' + visiblePath(folder) + ' with the current filters';
				extra.append(browse);
			}
			if ((active || actions.link) && condition !== 'blocked' && condition !== 'tracked') {
				const controls = group('tool-actions');
				const add = (action: 'share' | 'customize' | 'reset', title: string, help: string) => {
					const el = button(title, () => actions.change(action, file), 'small scope-action');
					el.setAttribute('aria-label', title + ' ' + label);
					el.title = help;
					controls.append(el);
				};
				if (override) {
					if (shared.has(file))
						add(
							'reset',
							actions.link ? 'Use base' : 'Use shared',
							'Review removing this override and using the shared version.',
						);
					add(
						'share',
						actions.link ? 'Share across profiles' : shared.has(file) ? 'Replace shared' : 'Make shared',
						'Review sharing the saved version with other profiles.',
					);
				} else if (active)
					add(
						'customize',
						'Customize',
						condition === 'missing'
							? 'Review saving a profile copy from Shared. The worktree stays empty.'
							: 'Review saving the worktree version for this profile.',
					);
				const link = actions.link;
				if (link && !override) {
					if (info.linked) {
						const labelText = needsChoice(info) ? 'Resolve' : 'Sync file';
						const sync = button(labelText, () => link('sync', file), 'small scope-action', 'sync');
						sync.setAttribute('aria-label', labelText + ' ' + label);
						sync.title = 'Review this linked file only. Other files and Git stay unchanged.';
						controls.append(sync);
					}
					const title = info.linked ? 'Detach' : 'Share with worktrees';
					const detail = info.linked
						? 'Keep an independent saved copy here. Other worktrees keep their links.'
						: 'Let other worktrees with this project join the saved file. No checkout files are changed.';
					const action = button(title, () => link(info.linked ? 'detach' : 'share', file), 'small scope-action');
					action.setAttribute('aria-label', title + ' ' + label);
					action.title = detail;
					caption.append(node('span', 'muted', detail));
					controls.append(action);
				}
				extra.append(controls);
			}
			row.append(content, extra);
			return {row};
		},
	});
	if (folders) browser.controls.insertBefore(folders.toggle, browser.controls.lastChild);
	if (active) {
		const scope = node('select', 'scope-filter');
		scope.setAttribute('aria-label', 'Filter by profile scope');
		for (const [value, label] of [
			['all', 'All scopes'],
			['profile', profile.current],
			['shared', actions.link ? 'Base files' : 'Shared'],
		] as const) {
			const option = node('option', '', label);
			option.value = value;
			scope.append(option);
		}
		scope.value = state.scope;
		scope.onchange = () => {
			state.scope = scope.value;
			browser.reset();
		};
		browser.controls.insertBefore(scope, browser.controls.lastChild);
	}
	const sort = node('select', 'file-sort');
	sort.setAttribute('aria-label', 'Sort files by');
	for (const [value, label] of [
		['name', 'By path'],
		['filename', 'By filename'],
		['status', 'By status'],
		['largest', 'Largest first'],
		['smallest', 'Smallest first'],
	] as const) {
		const option = node('option', '', label);
		option.value = value;
		sort.append(option);
	}
	sort.value = state.sort;
	sort.title = 'Sort by full path, filename, status or size in the library';
	sort.onchange = () => {
		const value = sort.value;
		if (value === 'name' || value === 'filename' || value === 'status' || value === 'largest' || value === 'smallest') {
			state.sort = value;
			browser.arrange();
		}
	};
	browser.controls.insertBefore(sort, browser.controls.lastChild);
	const head = group(
		'section-head files-head',
		group('section-title', node('h2', '', 'Stored files'), browser.count),
		browser.controls,
	);
	const result = [head, filterTabs(state, 'Filter by local file status', filters, browser.reset)];
	if (folders) result.push(folders.panel);
	if (counts.has('unchecked'))
		result.push(
			group(
				'limited-check',
				icon('clock'),
				node('span', '', 'Automatic comparison stops at 32 MiB per side.'),
				button('Check all sizes', actions.full, 'small'),
			),
		);
	const columns = group(
		'file-summary file-columns',
		node('span', '', 'File'),
		node('span', '', 'Scope'),
		node('span', '', 'Status'),
	);
	result.push(group('files-table', columns, browser.list), browser.pager);
	return result;
}
