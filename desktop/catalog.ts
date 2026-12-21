import type {FileCondition, StoredFile} from '../src/core/workflows.js';
import type {ProfileView} from '../src/core/profiles.js';
import type {ProjectCheck} from './contracts.js';
import {button, group, icon, iconButton, node, visiblePath, type Icon} from './elements.js';
import {size} from './review.js';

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
	query: string;
	filter: string;
	scope: string;
}
export const initialPage = (): Page => ({page: 0, descending: false, query: '', filter: 'all', scope: 'all'});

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
	matchedFile?: (item: string, query: string) => string | undefined;
	render: (id: string, match?: string) => HTMLElement;
	save: () => void;
	clearFilters: () => void;
	sortPinned?: (id: string) => boolean;
}
const order = new Intl.Collator(undefined, {numeric: true});
export function listView({
	files,
	state,
	hint,
	items,
	filter,
	matchedFile,
	render,
	save,
	clearFilters,
	sortPinned,
}: ListOptions) {
	const input = node('input');
	input.type = 'search';
	input.spellcheck = false;
	input.autocomplete = 'off';
	input.placeholder = files ? 'Find a file' : matchedFile ? 'Project or file' : 'Find a project';
	input.setAttribute('aria-label', input.placeholder);
	input.value = state.query;
	const search = group('search', icon('search'), input, node('kbd', '', hint));
	const sort = button(
		'',
		() => {
			state.descending = !state.descending;
			reset();
		},
		'small',
		'sort',
	);
	sort.title = 'Reverse sort order';
	const controls = group('tools', search, sort);
	const list = group('row-list ' + (files ? 'file-list' : 'project-list'));
	const pager = group('pager');
	const count = node('span', 'count');
	count.setAttribute('role', 'status');
	const ordered = [...items].sort(order.compare);
	const pageSize = files ? 60 : 36;
	const update = () => {
		const query = state.query.toLocaleLowerCase().trim();
		sort.lastChild!.textContent = state.descending ? 'Z–A' : 'A–Z';
		const candidates = ordered.filter(id => !filter || filter(id));
		const fileMatches = new Map<string, string>();
		const matches = !query
			? candidates
			: candidates.filter(id => {
					if (visiblePath(id).toLocaleLowerCase().includes(query)) return true;
					const file = matchedFile?.(id, query);
					if (!file) return false;
					fileMatches.set(id, file);
					return true;
				});
		if (state.descending) matches.reverse();
		if (sortPinned) matches.sort((a, b) => Number(sortPinned(b)) - Number(sortPinned(a)));
		state.page = Math.max(0, Math.min(state.page, Math.ceil(matches.length / pageSize) - 1));
		save();
		count.textContent = matches.length === items.length ? String(items.length) : matches.length + ' / ' + items.length;
		const start = state.page * pageSize;
		list.replaceChildren(...matches.slice(start, start + pageSize).map(id => render(id, fileMatches.get(id))));
		if (!matches.length)
			list.append(
				group(
					'no-matches',
					icon('search'),
					node('strong', '', 'No matches'),
					node('p', 'muted', 'Try another name or change the filters.'),
					button('Clear filters', clearFilters, 'small link'),
				),
			);
		pager.replaceChildren();
		if (matches.length > pageSize) {
			const move = (step: number) => {
				state.page += step;
				update();
				list.scrollIntoView({block: 'start'});
				list.querySelector<HTMLElement>('button')?.focus({preventScroll: true});
			};
			const prev = button('Previous', () => move(-1), 'small');
			const next = button('Next', () => move(1), 'small');
			prev.disabled = state.page === 0;
			next.disabled = start + pageSize >= matches.length;
			pager.append(prev, node('span', '', state.page + 1 + ' / ' + Math.ceil(matches.length / pageSize)), next);
		}
	};
	function reset() {
		state.page = 0;
		update();
	}
	input.oninput = () => {
		state.query = input.value;
		reset();
	};
	update();
	return {controls, list, pager, count, reset};
}

export function fileBrowser(
	rows: StoredFile[],
	profile: ProfileView,
	state: Page,
	hint: string,
	save: () => void,
	actions: {
		compare: (file: string, scope: string) => void;
		change: (action: 'customize' | 'share' | 'reset', file: string) => void;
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
	for (const condition of Object.keys(conditions) as FileCondition[]) {
		const n = counts.get(condition);
		if (n) filters.push([condition, conditions[condition].label, n]);
	}
	if (!filters.some(([id]) => id === state.filter)) state.filter = 'all';
	if (!active) state.scope = 'all';
	const browser = listView({
		files: true,
		state,
		hint,
		items: rows.map(row => row.file),
		clearFilters: actions.clearFilters,
		save,
		filter: file => {
			const {condition} = map.get(file)!;
			const matches =
				state.filter === 'all' || (state.filter === 'attention' ? condition !== 'same' : condition === state.filter);
			return matches && (state.scope === 'all' || overrides.has(file) === (state.scope === 'profile'));
		},
		render: file => {
			const info = map.get(file)!;
			const original = overrides.has(file) ? profile.current : 'Shared';
			const label = visiblePath(file);
			const {condition, localBytes, storedBytes} = info;
			const details = conditions[condition];
			const status = group('file-condition ' + condition, icon(details.glyph), node('span', '', details.label));
			status.title = details.description;
			const scope = node('span', overrides.has(file) ? 'scope personal' : 'scope', original);
			scope.title = overrides.has(file) ? 'Only in ' + original : 'Shared unless a profile has its own version';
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
					() => actions.compare(file, original),
					'small link compare-file',
				);
				compare.setAttribute('aria-label', compare.textContent + ' ' + label);
				compare.title = 'Display private contents in a read-only comparison';
				preview.append(compare);
			}
			const content = group('file-summary', name, scope, status, preview, more);
			const caption = group('details-text', node('p', '', details.description));
			if (storedBytes !== undefined)
				caption.append(
					node('span', 'muted', 'Worktree · ' + size(localBytes ?? null) + '    /    Library · ' + size(storedBytes)),
				);
			extra.append(caption);
			if (active && condition !== 'blocked' && condition !== 'tracked') {
				const controls = group('tool-actions');
				const add = (action: 'share' | 'customize' | 'reset', title: string, help: string) => {
					const el = button(title, () => actions.change(action, file), 'small scope-action');
					el.setAttribute('aria-label', title + ' ' + label);
					el.title = help;
					controls.append(el);
				};
				if (overrides.has(file)) {
					if (shared.has(file))
						add('reset', 'Use shared', 'Review removing this override and using the shared version.');
					add(
						'share',
						shared.has(file) ? 'Replace shared' : 'Make shared',
						'Review sharing the saved version with other profiles.',
					);
				} else
					add(
						'customize',
						'Customize',
						condition === 'missing'
							? 'Review saving a profile copy from Shared. The worktree stays empty.'
							: 'Review saving the worktree version for this profile.',
					);
				extra.append(controls);
			}
			row.append(content, extra);
			return row;
		},
	});
	if (active) {
		const scope = node('select', 'scope-filter');
		scope.setAttribute('aria-label', 'Filter by profile scope');
		for (const [value, label] of [
			['all', 'All scopes'],
			['profile', profile.current],
			['shared', 'Shared'],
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
	const head = group(
		'section-head files-head',
		group('section-title', node('h2', '', 'Stored files'), browser.count),
		browser.controls,
	);
	const result = [head, filterTabs(state, 'Filter by local file status', filters, browser.reset)];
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
