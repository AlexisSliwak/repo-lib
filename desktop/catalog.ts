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

function missingDirection(row: StoredFile) {
	// Unequal sizes prove a difference even when the automatic limit prevented
	// checking which side of a link changed.
	return row.linked === true && row.condition === 'different' && !row.linkChange;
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
	sort: 'name' | 'filename' | 'status' | 'largest' | 'smallest' | 'attention' | 'files';
	query: string;
	searchIn: 'all' | 'projects' | 'files' | 'filename' | 'folder';
	folder: string;
	filter: string;
	scope: 'all' | 'shared' | 'profile' | 'private' | 'linked' | 'local' | 'incoming' | 'match';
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
	filterResults?: (matches: string[]) => string[];
	projectLabel?: (id: string) => string;
	matchedFile?: (item: string, terms: string[]) => string | undefined;
	onResults?: (matches: readonly string[]) => void;
	render: (id: string) => {row: HTMLElement; showMatch?: (file: string | undefined, query: string) => void};
	save: () => void;
	clearFilters: () => void;
	sortPinned?: (id: string) => boolean;
	sortItems?: (a: string, b: string) => number;
}
const order = new Intl.Collator(undefined, {numeric: true});
const statusOrder = Object.keys(conditions);
const filename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function compareProjects(
	a: string,
	b: string,
	checks: ReadonlyMap<string, ProjectCheck | null>,
	sort: Page['sort'],
) {
	const left = checks.get(a);
	const right = checks.get(b);
	if (!left || !right) return Number(!left) - Number(!right) || order.compare(a, b);
	const difference = sort === 'attention' ? right.attention - left.attention : right.files.length - left.files.length;
	return difference || order.compare(a, b);
}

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

export function verticalMove(index: number, down: boolean, width: number, pageSize: number, total: number) {
	const offset = index % pageSize;
	const column = offset % width;
	const start = index - offset;
	if (!down) {
		if (offset >= width) return index - width;
		if (!start) return -1;
		const previousRow = start - (pageSize % width || width);
		return Math.min(previousRow + column, start - 1);
	}
	const end = Math.min(start + pageSize, total);
	if (index - column + width < end) return Math.min(index + width, end - 1);
	return end === total ? index : Math.min(end + column, total - 1);
}

function browseIndex(key: string, index: number, pageSize: number, total: number, grid?: HTMLElement) {
	switch (key) {
		case 'ArrowDown':
		case 'ArrowUp': {
			// Read the live CSS tracks only on vertical moves. The last page may have just one item.
			const width = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 1;
			return verticalMove(index, key === 'ArrowDown', width, pageSize, total);
		}
		case 'ArrowLeft':
		case 'ArrowRight':
			return grid ? Math.max(0, index + (key === 'ArrowRight' ? 1 : -1)) : undefined;
		case 'PageUp':
		case 'PageDown':
			return Math.max(0, index + (key === 'PageDown' ? pageSize : -pageSize));
		case 'Home':
			return 0;
		case 'End':
			return total - 1;
		default:
			return;
	}
}

export function listView({
	files,
	state,
	hint,
	items,
	filter,
	filterResults,
	projectLabel,
	matchedFile,
	onResults,
	render,
	save,
	clearFilters,
	sortPinned,
	sortItems,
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
		input.title =
			help + ' Use arrow keys to browse results. Enter opens the first match. Esc clears the search, then filters.';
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
	const choices: [Page['sort'], string][] = files
		? [
				['name', 'By path'],
				['filename', 'By filename'],
				['status', 'By status'],
				['largest', 'Largest first'],
				['smallest', 'Smallest first'],
			]
		: [
				['name', 'By name'],
				['attention', 'Most to review'],
				['files', 'Most files'],
			];
	const sortBy = node('select', files ? 'file-sort' : 'project-sort');
	sortBy.hidden = !files && !matchedFile;
	sortBy.setAttribute('aria-label', files ? 'Sort files by' : 'Sort projects by');
	sortBy.title = files
		? 'Sort by full path, filename, status or size in the library'
		: 'Use the last check for counts. Pinned projects stay first. Unknown counts come last in each group.';
	for (const [value, label] of choices) {
		const option = node('option', '', label);
		option.value = value;
		sortBy.append(option);
	}
	if (sortBy.hidden || !choices.some(([value]) => value === state.sort)) state.sort = 'name';
	sortBy.value = state.sort;
	sortBy.onchange = () => {
		const choice = choices[sortBy.selectedIndex];
		if (!choice) return;
		state.sort = choice[0];
		arrange();
	};
	const controls = group('tools catalog-tools', search, sortBy, sort);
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
		if (filterResults) matches = filterResults(matches);
		// A quick-switcher file choice should land on its full path even when it is
		// also a suffix of many other names. Keep all other matches available.
		if (files && terms.length && state.sort === 'name' && matches.length > 1) {
			// The switcher puts the escaped label in the search field. Keep raw paths in the result and action callbacks.
			let exact = matches.indexOf(state.query);
			if (exact < 0 && state.query.includes('\\u{'))
				exact = matches.findIndex(file => visiblePath(file) === state.query);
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
			if (!byName && sortItems)
				return state.sort === 'filename' && state.descending ? sortItems(b, a) : sortItems(a, b);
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
		const {key} = event;
		if (searching && key === 'Enter' && state.query.trim()) {
			if (!event.repeat) focusAt(start)?.click();
		} else if (searching && (key === 'ArrowDown' || key === 'ArrowUp')) {
			focusAt(key === 'ArrowDown' ? start : start + list.childElementCount - 1);
		} else if (!searching && key === 'Escape') input.focus();
		else if (!searching && files && (key === 'ArrowLeft' || key === 'ArrowRight')) {
			if (target.getAttribute('aria-expanded') !== String(key === 'ArrowRight')) target.click();
		} else {
			if (searching && key !== 'PageUp' && key !== 'PageDown') return;
			const index = searching ? start : start + Array.from(list.children).findIndex(row => row.contains(target));
			const next = browseIndex(key, index, pageSize, matches.length, list.dataset.layout === 'grid' ? list : undefined);
			if (next === undefined) return;
			if (next < 0) input.focus();
			else focusAt(next);
		}
		event.preventDefault();
	};
	arrange(true);
	return {controls, list, pager, count: summary, sortBy, reset};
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
	toggle.setAttribute('aria-description', 'Use arrow keys to browse folders and Backspace to go up one level.');
	panel.onkeydown = event => {
		if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		if (event.target instanceof HTMLInputElement) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			if (event.repeat) return;
			if (expanded) toggle.click();
			toggle.focus();
		} else if (event.key === 'Backspace' && state.folder) {
			event.preventDefault();
			if (!event.repeat) choose(state.folder.slice(0, state.folder.lastIndexOf('/', state.folder.length - 2) + 1));
		} else if (event.key === 'ArrowDown' && expanded && event.target instanceof Node && trail.contains(event.target)) {
			event.preventDefault();
			focusFolder(children.querySelector('button'));
		}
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
			children.onkeydown = event => {
				if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
				const target = event.target;
				if (!(target instanceof HTMLButtonElement)) return;
				const index = page * pageSize + Array.from(children.children).indexOf(target);
				const requested = browseIndex(event.key, index, pageSize, names.length, children);
				if (requested === undefined) return;
				event.preventDefault();
				if (requested < 0) return focusFolder();
				const next = Math.min(names.length - 1, requested);
				const destination = Math.floor(next / pageSize);
				if (page !== destination) show(destination);
				focusFolder(children.querySelectorAll('button')[next % pageSize]);
			};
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

// Totals on the status buttons describe all search results. The size and
// files below them describe just the active status across every page.
function summarizeFiles(files: readonly string[], byPath: ReadonlyMap<string, StoredFile>, filter = 'all') {
	const counts = new Map<string, number>();
	const selected: string[] | undefined = filter === 'all' ? undefined : [];
	let bytes = 0;
	let unknown = 0;
	counts.set('all', files.length);
	for (const file of files) {
		const row = byPath.get(file)!;
		counts.set(row.condition, 1 + (counts.get(row.condition) ?? 0));
		const conflict = needsChoice(row);
		if (conflict) counts.set('conflicts', 1 + (counts.get('conflicts') ?? 0));
		if (selected) {
			const matches =
				row.condition === filter ||
				(filter === 'attention' && row.condition !== 'same') ||
				(filter === 'conflicts' && conflict);
			if (!matches) continue;
			selected.push(file);
		}
		if (row.storedBytes === undefined) unknown++;
		else bytes += row.storedBytes;
	}
	counts.set('attention', files.length - (counts.get('same') ?? 0));
	const total = selected?.length ?? files.length;
	const volume =
		unknown === total ? 'Size unavailable' : size(bytes) + (unknown ? ' + ' + unknown + ' unknown' : ' saved');
	return {counts, selected, volume};
}

export function matchesScope(row: StoredFile, override: boolean, scope: Page['scope']) {
	switch (scope) {
		case 'all':
			return true;
		case 'profile':
			return override;
		case 'shared':
			return !override;
		case 'private':
			return !override && row.linked === false;
		case 'linked':
			return !override && row.linked === true;
		default:
			return !override && row.linked === true && row.linkChange === scope;
	}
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
		location?: (file: string) => void;
		saved?: (command: 'restore' | 'remove', file: string) => void;
		link?: (action: 'share' | 'detach' | 'sync', file: string) => void;
		full: () => void;
		clearFilters: () => void;
		onFilter?: (files: readonly string[] | undefined) => void;
	},
) {
	const overrides = new Set(profile.overrides);
	const shared = new Set(profile.shared);
	const active = profile.profiles.some(p => p.active);
	const map = new Map<string, StoredFile>();
	const availableScopes = new Set<string>();
	let limited = false;
	for (const row of rows) {
		map.set(row.file, row);
		if (row.linked) {
			availableScopes.add('linked');
			if (row.linkChange) availableScopes.add(row.linkChange);
		} else if (row.linked === false) availableScopes.add('private');
		limited ||= row.condition === 'unchecked' || missingDirection(row);
	}
	const items = [...map.keys()];
	const overview = summarizeFiles(items, map);
	const {counts} = overview;
	const filters: FilterOption[] = [['all', 'All files', rows.length]];
	const attention = counts.get('attention');
	if (attention) filters.push(['attention', 'Needs review', attention]);
	const conflicts = counts.get('conflicts');
	if (conflicts) filters.push(['conflicts', 'Needs a choice', conflicts]);
	for (const condition of Object.keys(conditions) as FileCondition[]) {
		const n = counts.get(condition);
		if (n) filters.push([condition, conditions[condition].label, n]);
	}
	if (!filters.some(([id]) => id === state.filter)) state.filter = 'all';
	const scopes: [Page['scope'], string][] = [['all', 'All scopes']];
	if (active)
		scopes.push(
			['profile', actions.link ? 'Profile · ' + profile.current : profile.current],
			['shared', actions.link ? 'Base files' : 'Shared'],
		);
	if (actions.link) {
		// Keep a selected scope even when empty so a recheck cannot reveal private filenames.
		const linked = availableScopes.has('linked');
		for (const [scope, title] of [
			['linked', 'Linked'],
			['private', 'Private'],
			['local', 'Local edits'],
			['incoming', 'Incoming'],
			['match', 'Match found'],
		] as const) {
			if (state.scope === scope || (linked && availableScopes.has(scope))) scopes.push([scope, title]);
		}
	}
	if (!scopes.some(([value]) => value === state.scope)) state.scope = 'all';
	const folders = folderNavigation(items, state, () => browser.reset());
	const tabs = filterTabs(state, 'Filter by local file status', filters, () => browser.reset());
	const badges = tabs.querySelectorAll('button span');
	const volume = node('span', 'file-volume muted');
	volume.title =
		'Library size of all matching files across pages. Tracked and unavailable files have no reported size.';
	const browser = listView({
		files: true,
		state,
		hint,
		items,
		clearFilters: actions.clearFilters,
		save,
		sortItems: (a, b) => compareFiles(map.get(a)!, map.get(b)!, state.sort),
		filter: file => state.scope === 'all' || matchesScope(map.get(file)!, overrides.has(file), state.scope),
		filterResults: matches => {
			const available =
				matches.length === items.length && state.filter === 'all'
					? overview
					: summarizeFiles(matches, map, state.filter);
			badges.forEach((badge, i) => {
				const value = String(available.counts.get(filters[i]![0]) ?? 0);
				if (badge.textContent !== value) badge.textContent = value;
			});
			const shown = available.selected ?? matches;
			volume.hidden = !shown.length;
			volume.textContent = available.volume;
			return shown;
		},
		onResults: matches => {
			folders?.onResults(matches);
			actions.onFilter?.(hasListFilters(state) ? matches : undefined);
		},
		render: file => {
			const info = map.get(file)!;
			const override = overrides.has(file);
			const original = override ? profile.current : actions.link ? (info.linked ? 'Linked' : 'Private') : 'Shared';
			const label = visiblePath(file);
			const {condition, localBytes, storedBytes} = info;
			const details = missingDirection(info)
				? {...conditions.different, description: 'Sizes differ. Use Check all sizes to see which copy changed.'}
				: info.linkChange && condition !== 'missing'
					? linkedChanges[info.linkChange]
					: conditions[condition];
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
				if (!extra.hasChildNodes()) fillDetails();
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
			const location = condition === 'blocked' || condition === 'tracked' ? undefined : actions.location;
			if (location)
				row.oncontextmenu = event => {
					event.preventDefault();
					location(file);
				};
			// Keep the collapsed page light. Only create controls for rows the user opens.
			const fillDetails = () => {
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
				if ((active || actions.link || actions.saved) && condition !== 'blocked' && condition !== 'tracked') {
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
					if (location) {
						const show = button('Location…', () => location(file), 'small', 'folder');
						show.setAttribute('aria-label', 'Location of ' + label);
						show.setAttribute('aria-haspopup', 'menu');
						show.title = 'Show in folder or copy the checkout path';
						controls.append(show);
					}
					const saved = actions.saved;
					if (saved) {
						if (condition !== 'same') {
							const restore = button('Restore file', () => saved('restore', file), 'small');
							restore.setAttribute('aria-label', 'Restore file ' + label);
							restore.title = 'Review this file only. Git stays unchanged.';
							controls.append(restore);
						}
						const remove = button('Remove saved copy…', () => saved('remove', file), 'small');
						remove.setAttribute('aria-label', 'Remove saved copy of ' + label);
						remove.title = 'Review removing this saved copy. Your worktree file stays in place.';
						controls.append(remove);
					}
					extra.append(controls);
				}
			};
			row.append(content, extra);
			return {row};
		},
	});
	browser.count.firstChild?.after(volume);
	if (folders) browser.sortBy.before(folders.toggle);
	if (scopes.length > 1) {
		const scope = node('select', 'scope-filter');
		scope.setAttribute('aria-label', 'Filter by file scope or linked change');
		for (const [value, label] of scopes) {
			const option = node('option', '', label);
			option.value = value;
			scope.append(option);
		}
		scope.value = state.scope;
		scope.onchange = () => {
			const selected = scopes[scope.selectedIndex];
			if (!selected) return;
			state.scope = selected[0];
			browser.reset();
		};
		browser.sortBy.before(scope);
	}
	const head = group(
		'section-head files-head',
		group('section-title', node('h2', '', 'Stored files'), browser.count),
		browser.controls,
	);
	const result = [head, tabs];
	if (folders) result.push(folders.panel);
	if (limited)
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
