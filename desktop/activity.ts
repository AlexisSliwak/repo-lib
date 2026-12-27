import {filterTabs, initialPage, searchKey, searchTerms} from './catalog.js';
import type {Outcome, Progress} from './contracts.js';
import {button, group, icon, node, paginate, searchInput, transientDialog, visiblePath} from './elements.js';

type Message = Extract<Progress, {kind: 'message'}>;
export type Receipt = {title: string; project: string; time: Date; outcome: Outcome; messages: Message[]};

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

type Match = {label: string; file: string} | {label?: never; file?: never};

// Search only the heading and a single path in the selected result. Raw
// messages, errors and file contents must never become activity search keys.
export function indexReceipt({title, project, outcome, messages}: Receipt) {
	const heading = searchKey(title + ' ' + (project || 'Workspace'));
	const groups = categories(outcome);
	const warnings = messages.some(message => message.level === 'warn');
	const indexes = new Map<string, string[]>();
	return (terms: readonly string[], result: string): Match | undefined => {
		if (result === 'warnings' && !warnings) return;
		const category = result === 'warnings' ? '' : result;
		const remaining = terms.filter(term => !heading.includes(term));
		if (!category && !remaining.length) return {};
		for (const [label, paths] of groups) {
			if (!paths?.length || (category && category !== label)) continue;
			if (!remaining.length) return {};
			let keys = indexes.get(label);
			if (!keys) {
				keys = paths.map(path => searchKey(project + '/' + path));
				indexes.set(label, keys);
			}
			const index = keys.findIndex(key => remaining.every(term => key.includes(term)));
			if (index >= 0) return {label, file: paths[index]!};
		}
		return;
	};
}

const pageSize = 50;

function fileList(paths: string[], label: string, match?: string) {
	const files = node('pre', 'message');
	if (paths.length <= 10) {
		files.textContent = paths.map(visiblePath).join('\n');
		return {element: files};
	}
	const filter = searchInput('Find a path', 'Find a path in ' + label + ' files');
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
	const list = group(
		'result-paths',
		group('tools', group('search', icon('search'), filter), tally, clear),
		files,
		pager,
	);
	let filtered = paths;
	let keys: string[] | undefined;
	let page = 0;
	let hiddenMatch = false;
	function reveal() {
		const index = match ? filtered.indexOf(match) : -1;
		hiddenMatch = !!match && index < 0;
		page = index < 0 ? 0 : Math.floor(index / pageSize);
		draw();
	}
	function draw() {
		const start = page * pageSize;
		const shown = filtered.slice(start, start + pageSize);
		clear.hidden = !filter.value;
		tally.textContent = filtered.length + ' of ' + paths.length + (hiddenMatch ? ' · Match hidden by path filter' : '');
		files.textContent = shown.length ? shown.map(visiblePath).join('\n') : 'No matching paths';
		files.scrollTop = 0;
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
		filtered = paths;
		if (terms.length) {
			const index = (keys ??= paths.map(searchKey));
			filtered = paths.filter((_, i) => terms.every(term => index[i]!.includes(term)));
		}
		reveal();
	}
	filter.oninput = filterPaths;
	filter.onkeydown = event => {
		if (!event.isComposing && event.key === 'Escape' && filter.value) {
			event.preventDefault();
			clear.click();
		}
	};
	reveal();
	return {
		element: list,
		showMatch(next?: string) {
			if (match === next) return;
			match = next;
			reveal();
		},
	};
}

export function counts(outcome: Outcome) {
	return resultGroups(outcome).element;
}

function resultGroups(outcome: Outcome, match?: Match) {
	const result = group('summary-counts');
	const updates: Array<() => void> = [];
	for (const [label, paths] of categories(outcome)) {
		if (!paths) continue;
		if (!paths.length) {
			result.append(node('span', '', '0 ' + label));
			continue;
		}
		const detail = node('details');
		const heading = node('summary', '', paths.length + ' ' + label);
		detail.append(heading);
		let list: ReturnType<typeof fileList> | undefined;
		const update = () => {
			if (!detail.open) return;
			const target = match?.label === label ? match.file : undefined;
			if (list) list.showMatch?.(target);
			else {
				list = fileList(paths, label, target);
				detail.append(list.element);
			}
		};
		detail.ontoggle = update;
		updates.push(update);
		result.append(detail);
	}
	return {
		element: result,
		showMatch(next?: Match) {
			if (match?.file === next?.file && match?.label === next?.label) return;
			match = next;
			for (const update of updates) update();
		},
	};
}

function activityRow(entry: Receipt, time: string, open?: (id: string) => void) {
	const {outcome, project, title} = entry;
	const row = node('details', 'row-list activity-item');
	const summary = node('summary');
	const caption = node('span', 'activity-caption');
	const hint = node('span', 'activity-match');
	caption.append(node('strong', '', title), node('span', 'muted', visiblePath(project || 'Workspace')), hint);
	summary.append(icon('right'), node('span', 'pill ' + outcome.status, outcome.status), caption);
	const totals = categories(outcome).flatMap(([label, paths]) => (paths?.length ? [paths.length + ' ' + label] : []));
	if (outcome.summary && !totals.length) totals.push('No file changes');
	if (entry.messages.some(message => message.level === 'warn')) totals.push('Warnings');
	if (totals.length) summary.append(node('span', 'muted activity-totals', totals.join(' · ')));
	const stamp = node('time', 'path', time);
	stamp.dateTime = entry.time.toISOString();
	stamp.title = entry.time.toLocaleString();
	summary.append(stamp);
	row.append(summary);
	const find = indexReceipt(entry);
	let match: Match | undefined;
	let groups: ReturnType<typeof resultGroups> | undefined;
	row.ontoggle = () => {
		if (!row.open) return;
		if (groups) return groups.showMatch(match);
		groups = resultGroups(outcome, match);
		const detail = group('inner');
		if (open) detail.append(button('Open project', () => open(project), 'small link', 'arrow'));
		detail.append(groups.element);
		for (const message of entry.messages) detail.append(messageLine(message));
		if (outcome.message) detail.append(node('p', 'muted', outcome.message));
		row.append(detail);
	};

	function matches(terms: string[], result: string) {
		match = find(terms, result);
		if (!match) return false;
		if (row.open) groups?.showMatch(match);
		hint.hidden = !match.file;
		hint.textContent = match.file ? match.label + ' · ' + visiblePath(match.file) : '';
		return true;
	}
	return {row, matches, project, status: outcome.status};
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

function filterMenu(label: string, choices: ReadonlyArray<readonly [string, string]>, draw: () => void) {
	const menu = node('select');
	menu.setAttribute('aria-label', label);
	for (const [value, title] of choices) {
		const option = node('option', '', title);
		option.value = value;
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
) {
	const panel = group('activity-panel');
	const registered = new Set(projects);
	const clock = new Intl.DateTimeFormat([], {hour: '2-digit', minute: '2-digit'});
	const records = history.map(entry =>
		activityRow(entry, clock.format(entry.time), entry.project && registered.has(entry.project) ? open : undefined),
	);
	const state = initialPage();
	const search = searchInput('Operation, project or path', 'Search activity by operation, project or path');
	const count = node('span', 'muted activity-count');
	count.setAttribute('role', 'status');
	const list = group('activity-list');
	const total = records.length;
	const names = [...new Set(records.map(record => record.project))].sort((a, b) => a.localeCompare(b));
	const project = filterMenu(
		'Filter activity by project',
		[
			['', 'All projects'],
			...names.map((name, index) => [String(index), name ? visiblePath(name) : 'Workspace only'] as const),
		],
		draw,
	);
	const result = filterMenu(
		'Filter activity by result',
		[
			['', 'Any result'],
			['copied', 'Files copied'],
			['pruned', 'Files pruned'],
			['skipped', 'Files skipped'],
			['left out', 'Files left out'],
			['warnings', 'With warnings'],
		],
		draw,
	);
	const tabs = filterTabs(
		state,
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
			result.selectedIndex = 0;
			tabs.querySelector<HTMLButtonElement>('.all')?.click();
			search.focus();
		},
		'small link',
	);
	const empty = group(
		'row-list no-matches',
		icon('search'),
		node('strong', '', 'No matching activity'),
		node('p', '', 'Try a different operation, project, path, result or status.'),
	);
	function draw() {
		const terms = searchTerms(search.value);
		const name = project.value ? names[Number(project.value)] : undefined;
		const kind = result.value;
		const totals = {all: 0, completed: 0, cancelled: 0, failed: 0};
		const matches = records.filter(record => {
			if ((name !== undefined && record.project !== name) || !record.matches(terms, kind)) return false;
			totals.all++;
			totals[record.status]++;
			return state.filter === 'all' || state.filter === record.status;
		});
		for (const [status, value] of Object.entries(totals)) {
			const badge = tabs.querySelector('.' + status + ' span');
			if (badge) badge.textContent = String(value);
		}
		reset.hidden = !search.value && state.filter === 'all' && name === undefined && !kind;
		count.textContent = matches.length + ' of ' + total + (total === 1 ? ' operation' : ' operations');
		list.replaceChildren(...(matches.length ? matches.map(record => record.row) : [empty]));
	}
	search.oninput = draw;
	panel.onkeydown = event => {
		if (event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight', 'ArrowLeft', 'Escape'].includes(event.key)) return;
		const input = event.target === search;
		const headings = Array.from(list.querySelectorAll<HTMLElement>('.activity-item > summary'));
		const index = headings.findIndex(item => item === event.target);
		if (!input && index < 0) return;
		if (event.key === 'Escape') {
			event.preventDefault();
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
			if (item) item.open = event.key === 'ArrowRight';
		}
	};
	panel.append(
		group(
			'tools activity-tools',
			group('search', icon('search'), search),
			project,
			result,
			count,
			reset,
			button('Clear activity', () => confirmClear(panel, total, clear), 'small'),
		),
		tabs,
		list,
	);
	draw();
	return panel;
}
