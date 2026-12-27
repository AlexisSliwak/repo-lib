import {filterTabs, initialPage, searchKey, searchTerms} from './catalog.js';
import type {Outcome, Progress} from './contracts.js';
import {button, group, icon, node, paginate, searchInput, transientDialog, visiblePath} from './elements.js';

type Message = Extract<Progress, {kind: 'message'}>;
export type Receipt = {title: string; project: string; time: Date; outcome: Outcome; messages: Message[]};

export interface ActivityState {
	query: string;
	project: string | null;
	operation: string;
	result: string;
	filter: string;
	order: 'newest' | 'oldest';
	expanded: readonly number[];
}

export function initialActivity(): ActivityState {
	return {query: '', project: null, operation: '', result: '', filter: 'all', order: 'newest', expanded: []};
}

// Navigation can outlive any of the last 30 results. Never retain a receipt in a saved position.
const receiptIds = new WeakMap<Receipt, number>();
let nextId = 0;
function receiptId(receipt: Receipt) {
	const previous = receiptIds.get(receipt);
	if (previous !== undefined) return previous;
	const id = ++nextId;
	receiptIds.set(receipt, id);
	return id;
}

export function messageLine(message: Message) {
	return node('div', 'message ' + message.level, message.message);
}

function categories({summary}: Outcome) {
	if (!summary) return [];
	return [
		['copied', summary.copied],
		['pruned', summary.removed],
		['skipped', summary.skipped],
		['left out', summary.notSelected],
	] as const;
}

type Category = ReturnType<typeof categories>[number][0];
type Match = {groups: Map<Category, string[]>; first?: {label: Category; file: string}};

// Search only the heading and a single path in the selected result. Raw
// messages, errors and file contents must never become activity search keys.
export function indexReceipt({title, project, outcome, messages}: Receipt) {
	const heading = searchKey(title + ' ' + (project || 'Workspace'));
	const prefix = searchKey(project) + '/';
	const groups = categories(outcome);
	const warnings = messages.some(message => message.level === 'warn');
	const indexes = new Map<Category, string[]>();
	return (terms: readonly string[], result: string): Match | undefined => {
		if (result === 'warnings' && !warnings) return;
		if (
			result === 'review' &&
			outcome.status !== 'failed' &&
			!warnings &&
			!outcome.summary?.notSelected?.length &&
			!outcome.summary?.skipped.some(file => !file.endsWith(' (reserved)'))
		)
			return;
		const category = result === 'warnings' || result === 'review' ? '' : result;
		const remaining = terms.filter(term => !heading.includes(term));
		const match: Match = {groups: new Map()};
		for (const [label, paths] of groups) {
			if (!paths?.length) continue;
			if (category === 'changed') {
				if (label !== 'copied' && label !== 'pruned') continue;
			} else if (category && category !== label) continue;
			// A heading match can count whole groups without indexing a single path.
			if (!remaining.length) {
				match.groups.set(label, paths);
				continue;
			}
			let keys = indexes.get(label);
			if (!keys) {
				keys = paths.map(path => prefix + searchKey(path));
				indexes.set(label, keys);
			}
			const hits: string[] = [];
			for (let i = 0; i < keys.length; i++) {
				const key = keys[i]!;
				if (remaining.length === 1 ? key.includes(remaining[0]!) : remaining.every(term => key.includes(term)))
					hits.push(paths[i]!);
			}
			if (hits.length) {
				match.first ??= {label, file: hits[0]!};
				match.groups.set(label, hits);
			}
		}
		return match.groups.size || (!category && !remaining.length) ? match : undefined;
	};
}

const pageSize = 50;

function fileList(paths: string[], label: string, matches?: string[]) {
	const files = node('pre', 'message');
	let matched = new Set(matches);
	function show(shown: string[]) {
		files.scrollTop = 0;
		if (!shown.length || !matched.size) {
			files.textContent = shown.length ? shown.map(visiblePath).join('\n') : 'No matching paths';
			return;
		}
		files.replaceChildren();
		for (const file of shown) {
			if (files.childNodes.length) files.append('\n');
			const text = visiblePath(file);
			files.append(matched.has(file) ? node('mark', '', text) : text);
		}
		const first = files.querySelector('mark');
		// Scroll just the path list. Typing in the activity search must not move the whole page.
		if (first)
			requestAnimationFrame(() => {
				if (first.isConnected) files.scrollTop = first.offsetTop - files.clientHeight / 2;
			});
	}
	if (paths.length <= 10) {
		show(paths);
		return {
			element: files,
			showMatch(next?: string[]) {
				matched = new Set(next);
				show(paths);
			},
		};
	}
	const filter = searchInput('Find a path', 'Find a path in ' + label + ' files');
	if (paths.length > pageSize) {
		filter.title = 'Page Up and Page Down move between path pages. Escape clears the path filter.';
		filter.setAttribute('aria-description', filter.title);
	}
	const tally = node('span', 'muted');
	tally.setAttribute('role', 'status');
	const pager = group('pager');
	const clear = button(
		'Clear',
		() => {
			filter.value = '';
			filter.focus();
			filterPaths();
		},
		'small link',
	);
	clear.setAttribute('aria-label', 'Clear path filter');
	let only = false;
	const narrow = button(
		'Matches only',
		() => {
			only = !only;
			filterPaths();
		},
		'small',
	);
	narrow.title = 'Show only paths that match the activity search and this path filter.';
	const list = group(
		'result-paths',
		group('tools', group('search', icon('search'), filter), tally, narrow, clear),
		files,
		pager,
	);
	let filtered = paths;
	let keys: string[] | undefined;
	let page = 0;
	let hiddenMatch = false;
	function draw() {
		const start = page * pageSize;
		const shown = filtered.slice(start, start + pageSize);
		clear.hidden = !filter.value;
		narrow.hidden = !matches?.length || matches.length === paths.length;
		narrow.setAttribute('aria-pressed', String(only));
		tally.textContent = filtered.length + ' of ' + paths.length + (hiddenMatch ? ' · Match hidden by path filter' : '');
		show(shown);
		paginate(pager, page, Math.ceil(filtered.length / pageSize), step => {
			page += step;
			draw();
			const buttons = pager.querySelectorAll('button');
			const target = buttons[step > 0 ? 1 : 0];
			(target?.disabled ? pager.querySelector<HTMLButtonElement>('button:enabled') : target)?.focus();
		});
	}
	function filterPaths() {
		const terms = searchTerms(filter.value);
		filtered = only && matches ? matches : paths;
		if (terms.length) {
			const index = (keys ??= paths.map(searchKey));
			filtered = paths.filter(
				(file, i) => (!only || matched.has(file)) && terms.every(term => index[i]!.includes(term)),
			);
		}
		const index = matched.size ? filtered.findIndex(file => matched.has(file)) : -1;
		hiddenMatch = !!matched.size && index < 0;
		page = index < 0 ? 0 : Math.floor(index / pageSize);
		draw();
	}
	filter.oninput = filterPaths;
	filter.onkeydown = event => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === 'Escape' && filter.value) {
			event.preventDefault();
			clear.click();
		} else if (event.key === 'PageDown' || event.key === 'PageUp') {
			const next = page + (event.key === 'PageDown' ? 1 : -1);
			if (next < 0 || next * pageSize >= filtered.length) return;
			event.preventDefault();
			page = next;
			draw();
		}
	};
	filterPaths();
	return {
		element: list,
		showMatch(next?: string[], reveal = false) {
			if (matches !== next) {
				matches = next;
				matched = new Set(next);
				if (!matches?.length || matches.length === paths.length) only = false;
			} else if (!reveal) return;
			filterPaths();
		},
	};
}

export function counts(outcome: Outcome) {
	return resultGroups(outcome).element;
}

function resultGroups(outcome: Outcome, match?: Match) {
	const result = group('summary-counts');
	const groups = new Map<Category, {detail: HTMLDetailsElement; update: (reveal?: boolean) => void}>();
	for (const [label, paths] of categories(outcome)) {
		if (!paths) continue;
		if (!paths.length) {
			result.append(node('span', '', '0 ' + label));
			continue;
		}
		const detail = node('details');
		const heading = node('summary');
		detail.append(heading);
		let list: ReturnType<typeof fileList> | undefined;
		const update = (reveal = false) => {
			const hits = match?.first ? match.groups.get(label) : undefined;
			heading.textContent =
				paths.length + ' ' + label + (hits && hits.length < paths.length ? ' · ' + hits.length + ' matching' : '');
			if (!detail.open) return;
			if (list) list.showMatch(hits, reveal);
			else {
				list = fileList(paths, label, hits);
				detail.append(list.element);
			}
		};
		detail.ontoggle = () => update();
		groups.set(label, {detail, update});
		update();
		result.append(detail);
	}
	return {
		element: result,
		showMatch(next?: Match) {
			if (match === next) return;
			match = next;
			for (const {update} of groups.values()) update();
		},
		reveal() {
			const label = match?.first?.label ?? match?.groups.keys().next().value;
			const target = label && groups.get(label);
			if (!target) return result.querySelector('summary')?.focus();
			if (match?.first) {
				target.detail.open = true;
				target.update(true);
			}
			target.detail.querySelector('summary')?.focus();
		},
	};
}

function activityRow(entry: Receipt, time: string, toggled: () => void, open?: (id: string) => void) {
	const {outcome, project, title} = entry;
	const warnings = entry.messages.some(message => message.level === 'warn');
	const row = node('details', 'row-list activity-item');
	const summary = node('summary');
	const caption = node('span', 'activity-caption');
	const hint = node('span', 'activity-match');
	caption.append(node('strong', '', title), node('span', 'muted', visiblePath(project || 'Workspace')), hint);
	summary.append(icon('right'), node('span', 'pill ' + outcome.status, outcome.status), caption);
	const totals = categories(outcome).flatMap(([label, paths]) => (paths?.length ? [paths.length + ' ' + label] : []));
	if (outcome.summary && !totals.length) totals.push('No file changes');
	if (warnings) totals.push('Warnings');
	if (totals.length) summary.append(node('span', 'muted activity-totals', totals.join(' · ')));
	const stamp = node('time', 'path', time);
	stamp.dateTime = entry.time.toISOString();
	stamp.title = entry.time.toLocaleString();
	summary.append(stamp);
	row.append(summary);
	const find = indexReceipt(entry);
	let match: Match | undefined;
	let groups: ReturnType<typeof resultGroups> | undefined;
	function render() {
		if (!row.open) return;
		if (groups) return groups.showMatch(match);
		groups = resultGroups(outcome, match);
		const detail = group('inner');
		if (open) detail.append(button('Open project', () => open(project), 'small link', 'arrow'));
		detail.append(groups.element);
		for (const message of entry.messages) detail.append(messageLine(message));
		if (outcome.message) detail.append(node('p', 'muted', outcome.message));
		row.append(detail);
	}
	row.ontoggle = () => {
		render();
		toggled();
	};

	function matches(terms: string[], result: string) {
		match = find(terms, result);
		if (!match) return;
		if (row.open) groups?.showMatch(match);
		hint.hidden = !match.first;
		hint.textContent = match.first ? match.first.label + ' · ' + visiblePath(match.first.file) : '';
		return match;
	}
	function expand(reveal = false) {
		row.open = true;
		render();
		if (reveal) {
			summary.focus();
			groups?.reveal();
		}
	}
	return {row, matches, expand, project, title, warnings, status: outcome.status, id: receiptId(entry)};
}

function confirmClear(panel: HTMLElement, total: number, clear: () => void) {
	const {dialog, dismiss} = transientDialog('activity-confirm', 'Clear activity');
	const cancel = button('Cancel', dismiss);
	const target = total === 1 ? 'this operation' : `all ${total} operations`;
	const confirm = button(
		'Clear activity',
		() => {
			if (!dialog.open || !panel.isConnected) return;
			dismiss();
			clear();
		},
		'primary',
	);
	dialog.append(
		group('dialog-head', node('h2', '', 'Clear activity?')),
		group(
			'dialog-body',
			node(
				'p',
				'',
				`Remove ${target} from this window’s history, including any hidden by filters? Files, drafts, preferences and diagnostics stay unchanged.`,
			),
		),
		group('dialog-actions', cancel, confirm),
	);
	panel.append(dialog);
	dialog.showModal();
	cancel.focus();
}

function filterMenu(
	label: string,
	choices: ReadonlyArray<readonly [string, string]>,
	draw: () => void,
	selected: string,
) {
	const menu = node('select');
	menu.setAttribute('aria-label', label);
	for (const [value, title] of choices) {
		const option = node('option', '', title);
		option.value = value;
		option.selected = value === selected;
		menu.append(option);
	}
	menu.onchange = draw;
	return menu;
}

export function activityPanel(
	history: readonly Receipt[],
	projects: readonly string[],
	open: (id: string) => void,
	clear: () => void,
	state = initialActivity(),
) {
	const panel = group('activity-panel');
	const registered = new Set(projects);
	const today = new Date().toDateString();
	const clock = new Intl.DateTimeFormat([], {timeStyle: 'medium'});
	const date = new Intl.DateTimeFormat([], {dateStyle: 'short', timeStyle: 'short'});
	const records = history
		.toSorted((a, b) => b.time.getTime() - a.time.getTime())
		.map(entry =>
			activityRow(
				entry,
				(entry.time.toDateString() === today ? clock : date).format(entry.time),
				() => {
					if (panel.isConnected) updateExpansion();
				},
				entry.project && registered.has(entry.project) ? open : undefined,
			),
		);
	const page = initialPage();
	page.filter = state.filter;
	const search = searchInput('Operation, project or path', 'Search activity by operation, project or path');
	search.value = state.query;
	search.title = 'Enter to inspect the first result. Use ↑ and ↓ to move between operations.';
	search.setAttribute('aria-description', search.title);
	const count = node('span', 'muted activity-count');
	const totals = node('span', 'muted activity-stats');
	const summary = group('activity-overview', count, ' ', totals);
	summary.setAttribute('role', 'status');
	summary.title = 'File totals count matching path entries. Warnings count operations.';
	const list = group('activity-list');
	const total = records.length;
	const names = [...new Set(records.map(record => record.project))].sort((a, b) => a.localeCompare(b));
	const operations = [...new Set(records.map(record => record.title))].sort((a, b) => a.localeCompare(b));
	const project = filterMenu(
		'Filter activity by project',
		[
			['', 'All projects'],
			...names.map((name, index) => [String(index), name ? visiblePath(name) : 'Workspace only'] as const),
		],
		draw,
		state.project === null ? '' : String(names.indexOf(state.project)),
	);
	const operation = filterMenu(
		'Filter activity by operation',
		[['', 'All operations'], ...operations.map(name => [name, name] as const)],
		draw,
		state.operation,
	);
	const result = filterMenu(
		'Filter activity by result',
		[
			['', 'Any result'],
			['changed', 'Files changed'],
			['review', 'To review'],
			['copied', 'Files copied'],
			['pruned', 'Files pruned'],
			['skipped', 'Files skipped'],
			['left out', 'Files left out'],
			['warnings', 'With warnings'],
		],
		draw,
		state.result,
	);
	const order = filterMenu(
		'Order activity by time',
		[
			['newest', 'Newest first'],
			['oldest', 'Oldest first'],
		],
		() => {
			const next = order.value === 'oldest' ? 'oldest' : 'newest';
			if (next === state.order) return;
			state.order = next;
			visible.reverse();
			showResults();
		},
		state.order,
	);
	const tabs = filterTabs(
		page,
		'Filter activity by status',
		[
			['all', 'All', total],
			['completed', 'Completed', 0],
			['cancelled', 'Cancelled', 0],
			['failed', 'Failed', 0],
		],
		draw,
	);
	const reset = button(
		'Clear filters',
		() => {
			search.value = '';
			project.selectedIndex = 0;
			operation.selectedIndex = 0;
			result.selectedIndex = 0;
			tabs.querySelector<HTMLButtonElement>('.all')?.click();
			search.focus();
		},
		'small link',
	);
	let visible = records;
	const toggle = button(
		'Expand shown',
		() => {
			const collapse = visible.some(record => record.row.open);
			for (const record of visible) {
				if (collapse) record.row.open = false;
				else record.expand();
			}
			updateExpansion();
		},
		'small link',
	);
	function updateExpansion() {
		state.expanded = records.filter(record => record.row.open).map(record => record.id);
		toggle.hidden = !visible.length;
		toggle.textContent = visible.some(record => record.row.open) ? 'Collapse shown' : 'Expand shown';
	}
	const reviewHint = node(
		'p',
		'muted activity-review',
		'Failures, warnings, skipped paths and files left out of a review.',
	);
	const empty = group(
		'row-list no-matches',
		icon('search'),
		node('strong', '', 'No matching activity'),
		node('p', '', 'Try a different operation, project, path, result or status.'),
	);
	function showResults() {
		list.replaceChildren(...(visible.length ? visible.map(record => record.row) : [empty]));
	}
	function draw() {
		state.query = search.value;
		state.project = project.value ? (names[Number(project.value)] ?? null) : null;
		state.operation = operation.value;
		state.result = result.value;
		state.filter = page.filter;
		const terms = searchTerms(state.query);
		const statuses = {all: 0, completed: 0, cancelled: 0, failed: 0};
		const paths = {copied: 0, pruned: 0, skipped: 0, 'left out': 0};
		let warnings = 0;
		visible = records.filter(record => {
			if (state.project !== null && record.project !== state.project) return false;
			if (state.operation && record.title !== state.operation) return false;
			const match = record.matches(terms, state.result);
			if (!match) return false;
			statuses.all++;
			statuses[record.status]++;
			if (state.filter !== 'all' && state.filter !== record.status) return false;
			for (const [label, files] of match.groups) paths[label] += files.length;
			if (record.warnings) warnings++;
			return true;
		});
		if (state.order === 'oldest') visible.reverse();
		for (const [status, value] of Object.entries(statuses)) {
			const badge = tabs.querySelector('.' + status + ' span');
			if (badge) badge.textContent = String(value);
		}
		reset.hidden =
			!state.query && state.filter === 'all' && state.project === null && !state.operation && !state.result;
		reviewHint.hidden = state.result !== 'review';
		count.textContent = visible.length + ' of ' + total + (total === 1 ? ' operation' : ' operations');
		const stats = Object.entries(paths).flatMap(([label, n]) => (n ? [n + ' ' + label] : []));
		if (warnings) stats.push(warnings + ' with warnings');
		totals.textContent = stats.join(' · ');
		showResults();
		updateExpansion();
	}
	search.oninput = draw;
	panel.onkeydown = event => {
		if (event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		const input = event.target === search;
		if (input && event.key === 'Enter' && visible.length) {
			event.preventDefault();
			if (!event.repeat) {
				visible[0]!.expand(true);
				updateExpansion();
			}
			return;
		}
		if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight', 'ArrowLeft', 'Escape'].includes(event.key)) return;
		const target = event.target;
		if (target instanceof HTMLElement && target.closest('.summary-counts')) {
			const parent = target.closest('.activity-item')?.querySelector('summary');
			const detail = target.closest('details');
			if (event.key === 'Escape') {
				event.preventDefault();
				if (!event.repeat) parent?.focus();
			} else if (target.tagName === 'SUMMARY' && detail && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
				event.preventDefault();
				if (event.key === 'ArrowLeft' && !detail.open) parent?.focus();
				else if (event.key === 'ArrowRight' && detail.open) detail.querySelector('input')?.focus();
				else detail.open = event.key === 'ArrowRight';
			}
			return;
		}
		const headings = Array.from(list.querySelectorAll<HTMLElement>('.activity-item > summary'));
		const index = headings.findIndex(item => item === event.target);
		if (!input && index < 0) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			if (event.repeat) return;
			if (input) reset.click();
			else search.focus();
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (event.key === 'ArrowDown') headings[index + 1]?.focus();
			else if (input) headings.at(-1)?.focus();
			else (headings[index - 1] ?? search).focus();
		} else if (!input && (event.key === 'Home' || event.key === 'End')) {
			event.preventDefault();
			headings.at(event.key === 'Home' ? 0 : -1)?.focus();
		} else if (!input && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
			event.preventDefault();
			const item = headings[index]?.closest('details');
			if (item?.open && event.key === 'ArrowRight') {
				if (!event.repeat) visible[index]?.expand(true);
			} else if (item) {
				item.open = event.key === 'ArrowRight';
				updateExpansion();
			}
		}
	};
	panel.append(
		group('tools activity-tools', group('search', icon('search'), search), project, operation, result, order),
		tabs,
		group(
			'tools activity-summary',
			summary,
			toggle,
			reset,
			button(
				'Clear activity',
				() =>
					confirmClear(panel, total, () => {
						Object.assign(state, initialActivity());
						clear();
					}),
				'small',
			),
		),
		reviewHint,
		list,
	);
	for (const record of records) if (state.expanded.includes(record.id)) record.expand();
	draw();
	return panel;
}
