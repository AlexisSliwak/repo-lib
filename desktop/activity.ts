import {filterTabs, initialPage, searchKey, searchTerms} from './catalog.js';
import type {Outcome, Progress} from './contracts.js';
import {button, group, icon, node, searchInput, transientDialog, visiblePath} from './elements.js';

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

export function counts(outcome: Outcome) {
	const result = group('summary-counts');
	for (const [label, paths] of categories(outcome)) {
		if (!paths) continue;
		if (!paths.length) {
			result.append(node('span', '', '0 ' + label));
			continue;
		}
		const detail = node('details');
		detail.append(node('summary', '', paths.length + ' ' + label));
		detail.ontoggle = () => {
			if (detail.open && detail.childElementCount === 1)
				detail.append(node('pre', 'message', paths.map(visiblePath).join('\n')));
		};
		result.append(detail);
	}
	return result;
}

function activityRow(entry: Receipt, time: string, open?: (id: string) => void) {
	const {outcome, project, title} = entry;
	const row = node('details', 'row-list activity-item');
	const summary = node('summary');
	const caption = node('span', 'activity-caption');
	caption.append(node('strong', '', title), node('span', 'muted', visiblePath(project || 'Workspace')));
	summary.append(icon('right'), node('span', 'pill ' + outcome.status, outcome.status), caption);
	const groups = categories(outcome);
	if (outcome.summary) {
		const totals = groups.flatMap(([label, paths]) => (paths?.length ? [paths.length + ' ' + label] : []));
		summary.append(node('span', 'muted activity-totals', totals.join(' · ') || 'No file changes'));
	}
	summary.append(node('time', 'path', time));
	row.append(summary);
	row.ontoggle = () => {
		if (!row.open || row.childElementCount > 1) return;
		const detail = group('inner');
		if (open) detail.append(button('Open project', () => open(project), 'small link', 'arrow'));
		detail.append(counts(outcome));
		for (const message of entry.messages) detail.append(messageLine(message));
		if (outcome.message) detail.append(node('p', 'muted', outcome.message));
		row.append(detail);
	};

	const heading = searchKey(title + ' ' + (project || 'Workspace'));
	let files: string[] | undefined;
	function matches(terms: string[]) {
		const remaining = terms.filter(term => !heading.includes(term));
		if (!remaining.length) return true;
		// Never index messages or errors. All path terms must match the same file.
		files ??= groups.flatMap(([, paths]) => paths?.map(path => searchKey(project + '/' + path)) ?? []);
		return files.some(path => remaining.every(term => path.includes(term)));
	}
	return {row, matches, status: outcome.status};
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
	const numberOf = (status: Outcome['status']) => records.filter(record => record.status === status).length;
	const tabs = filterTabs(
		state,
		'Filter activity by status',
		[
			['all', 'All', total],
			['completed', 'Completed', numberOf('completed')],
			['cancelled', 'Cancelled', numberOf('cancelled')],
			['failed', 'Failed', numberOf('failed')],
		],
		draw,
	);
	const reset = button(
		'Clear filters',
		() => {
			search.value = '';
			tabs.querySelector<HTMLButtonElement>('.all')?.click();
			search.focus();
		},
		'small link',
	);
	const empty = group(
		'row-list no-matches',
		icon('search'),
		node('strong', '', 'No matching activity'),
		node('p', '', 'Try a different operation, project, path or status.'),
	);
	function draw() {
		const terms = searchTerms(search.value);
		const matches = records.filter(
			record => (state.filter === 'all' || state.filter === record.status) && record.matches(terms),
		);
		reset.hidden = !search.value && state.filter === 'all';
		count.textContent = matches.length + ' of ' + total + (total === 1 ? ' operation' : ' operations');
		list.replaceChildren(...(matches.length ? matches.map(record => record.row) : [empty]));
	}
	search.oninput = draw;
	search.onkeydown = event => {
		if (event.isComposing) return;
		if (event.key === 'Escape' && !reset.hidden) {
			event.preventDefault();
			reset.click();
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			list.querySelector('summary')?.focus();
		}
	};
	panel.append(
		group(
			'tools activity-tools',
			group('search', icon('search'), search),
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
