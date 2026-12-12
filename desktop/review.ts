import type {SyncReview} from '../src/core/workflows.js';
import type {Preview} from './contracts.js';
import {diffText, splitRows, type DiffLine, type TextDiff} from './diff.js';
import {button, group, icon, node} from './elements.js';

type Layout = 'Unified' | 'Split';
export interface ReviewPreferences {
	layout: Layout;
	selectAll: boolean;
}
type Action = 'create' | 'replace' | 'remove';
const statuses = {create: 'Added', replace: 'Modified', remove: 'Deleted'};
const escapeControl = (char: string) => '\\u{' + char.codePointAt(0)!.toString(16) + '}';
const visiblePath = (file: string) => file.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, escapeControl);

function lineCell(line: DiffLine | undefined, side: 'old' | 'new' | 'both', showEndings: boolean) {
	const cell = group('diff-line ' + (line?.kind ?? 'blank'));
	if (!line) return cell;
	if (side !== 'new') cell.append(node('span', 'line-no', String(line.oldNumber ?? '')));
	if (side !== 'old') cell.append(node('span', 'line-no', String(line.newNumber ?? '')));
	const mark = line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' ';
	const end = line.text.match(/(?:\r\n|\r|\n)$/u)?.[0] ?? '';
	const raw = line.text.slice(0, line.text.length - end.length);
	let endOfText = raw.length;
	while (line.kind !== 'context' && (raw[endOfText - 1] === ' ' || raw[endOfText - 1] === '\t')) endOfText--;
	const code = node('code', '', raw.slice(0, endOfText).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, escapeControl));
	if (endOfText < raw.length) {
		const whitespace = node('span', 'trailing-space', raw.slice(endOfText));
		whitespace.title = 'Trailing whitespace';
		code.append(whitespace);
	}
	if (!end) code.append(node('span', 'line-ending', 'No final newline'));
	else if (showEndings) code.append(node('span', 'line-ending', end === '\r\n' ? 'CRLF' : end === '\n' ? 'LF' : 'CR'));
	cell.append(node('span', 'line-mark', mark), code);
	return cell;
}

function renderLines(diff: TextDiff, layout: Layout) {
	const body = group('diff-code ' + layout.toLowerCase());
	const changes = document.createDocumentFragment();
	for (const hunk of diff.hunks) {
		changes.append(node('div', 'diff-hunk', hunk.header));
		if (layout === 'Split') {
			for (const row of splitRows(hunk.lines)) {
				changes.append(
					group('diff-pair', lineCell(row.left, 'old', diff.showEndings), lineCell(row.right, 'new', diff.showEndings)),
				);
			}
		} else {
			for (const line of hunk.lines) changes.append(lineCell(line, 'both', diff.showEndings));
		}
	}
	body.append(changes);
	return body;
}

function size(bytes: number | null) {
	if (bytes === null) return 'No file';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function reviewPanel(
	plan: SyncReview,
	read: (file: string) => Promise<Preview>,
	onSelection: (count: number) => void,
	preferences: ReviewPreferences,
) {
	const storing = plan.direction === 'store';
	const fixed = Boolean(plan.profileChange);
	const labelFor = (file: string) =>
		visiblePath(plan.labels && Object.hasOwn(plan.labels, file) ? plan.labels[file]! : file);
	const operation = plan.profileChange?.operation;
	const roots = group(
		'review-roots',
		group(
			'',
			node('span', '', fixed ? 'Worktree' : storing ? 'From worktree' : 'From library'),
			node('code', '', fixed && !storing ? plan.destinationRoot : plan.sourceRoot),
		),
		group(
			'',
			node('span', '', fixed ? 'Library' : storing ? 'To library' : 'To worktree'),
			node('code', '', fixed && !storing ? plan.sourceRoot : plan.destinationRoot),
		),
	);
	const groups = [
		{
			action: 'create',
			paths: plan.create,
			title: operation === 'share' ? 'New shared copy' : storing ? 'New library copies' : 'New worktree files',
		},
		{
			action: 'replace',
			paths: plan.replace,
			title:
				operation === 'reset'
					? 'Remove override · use shared'
					: operation === 'share'
						? 'Replace shared copy'
						: storing
							? 'Overwrite in library'
							: 'Overwrite in worktree',
		},
		{
			action: 'remove',
			paths: plan.removeFromLibrary,
			title: fixed ? 'Remove profile copy' : 'Remove from library · now tracked by Git',
		},
		{action: 'remove', paths: plan.removeFromWorktree ?? [], title: 'Remove from worktree · saved in outgoing profile'},
	] as const;
	const all = groups.flatMap(group => group.paths);
	const included = new Set<string>(preferences.selectAll || fixed ? all : []);
	const count = all.length;
	const list = group('change-files');
	const nav = group(
		'diff-nav',
		group('diff-toolbar', node('h3', '', 'Changed files'), node('span', 'count', String(count))),
	);
	nav.setAttribute('role', 'navigation');
	nav.setAttribute('aria-label', 'Changed files');
	const title = node('h3', 'diff-filename', 'File diff');
	const stats = group('diff-stats');
	const controls = group('diff-layout');
	controls.setAttribute('role', 'group');
	controls.setAttribute('aria-label', 'Diff layout');
	const header = group('diff-toolbar', icon('file'), title, stats, controls);
	const hide = button(
		'×',
		() => {
			ticket++;
			selected = undefined;
			preview = undefined;
			diff = null;
			const row = list.querySelector<HTMLButtonElement>('[aria-current]');
			row?.removeAttribute('aria-current');
			paint();
			(row ?? list.querySelector('button'))?.focus();
		},
		'icon-button',
	);
	hide.title = 'Hide file contents';
	hide.setAttribute('aria-label', hide.title);
	header.append(hide);
	const sides = group('diff-sides');
	const body = group('diff-content');
	body.tabIndex = 0;
	body.setAttribute('role', 'region');
	body.setAttribute('aria-label', 'File differences');
	const detail = group('diff-detail', header, sides, body);
	const panel = group('review-panel', roots, group('diff-workspace', nav, detail));
	if (plan.profileChange)
		panel.prepend(group('profile-review', icon('layers'), node('strong', '', plan.profileChange.explanation)));
	if (plan.notice) panel.prepend(node('p', 'profile-review', plan.notice));
	const buttons = new Map<Layout, HTMLButtonElement>();
	let layout: Layout = preferences.layout;
	let selected: {file: string; action: Action} | undefined;
	let preview: Preview | undefined;
	let diff: TextDiff | null = null;
	let ticket = 0;
	const paint = () => {
		for (const [key, control] of buttons) {
			control.setAttribute('aria-pressed', String(key === layout));
			control.disabled = !diff?.hunks.length;
		}
		hide.hidden = !selected;
		if (!selected) {
			title.textContent = 'File diff';
			title.removeAttribute('title');
			stats.replaceChildren();
			sides.replaceChildren();
			body.replaceChildren(group('diff-empty', icon('layers'), node('p', '', 'Select a file to view its changes.')));
			return;
		}
		title.textContent = labelFor(selected.file);
		title.title = title.textContent;
		stats.replaceChildren();
		if (diff)
			stats.append(node('span', 'plus-lines', '+' + diff.added), node('span', 'minus-lines', '−' + diff.removed));
		sides.replaceChildren();
		const destination =
			operation === 'reset' || (fixed && storing && selected.action === 'remove')
				? 'Profile'
				: operation === 'share'
					? 'Shared'
					: storing || (selected.action === 'remove' && !fixed)
						? 'Library'
						: 'Worktree';
		if (preview && preview.kind !== 'unavailable') {
			sides.append(
				node('span', '', `${destination} before · ${size(preview.beforeBytes)}`),
				node(
					'span',
					'',
					`${operation === 'reset' && preview.afterBytes !== null ? 'Shared version' : fixed ? 'After change' : 'After sync'} · ${size(preview.afterBytes)}`,
				),
			);
		}
		if (diff?.hunks.length) body.replaceChildren(renderLines(diff, layout));
		else {
			let message: string;
			if (!preview) message = 'Loading file differences…';
			else if (preview.kind === 'unavailable') message = 'File unavailable or changed. Cancel and start a new review.';
			else if (preview.kind === 'binary') message = 'Binary or non-UTF-8 file. A text diff is unavailable.';
			else if (preview.kind === 'large') message = 'This file exceeds the 256 KiB text preview limit.';
			else if (!diff) message = 'This change contains too many lines for an inline diff.';
			else message = selected.action === 'remove' ? 'Empty file will be removed.' : 'Empty file will be created.';
			body.replaceChildren(group('diff-empty', icon('file'), node('p', '', message)));
		}
		body.scrollTop = 0;
	};
	for (const mode of ['Unified', 'Split'] as const) {
		const control = button(mode, () => {
			layout = mode;
			paint();
		});
		buttons.set(mode, control);
		controls.append(control);
	}
	paint();
	const select = async (file: string, action: Action, clicked: HTMLButtonElement) => {
		const current = ++ticket;
		list.querySelector('[aria-current]')?.removeAttribute('aria-current');
		clicked.setAttribute('aria-current', 'true');
		selected = {file, action};
		preview = undefined;
		diff = null;
		paint();
		const loaded = await read(file).catch((): Preview => ({kind: 'unavailable'}));
		if (ticket !== current || !panel.isConnected) return;
		preview = loaded;
		diff = loaded.kind === 'text' ? diffText(loaded.before, loaded.after) : null;
		paint();
	};
	const bulk = node('input');
	bulk.type = 'checkbox';
	const bulkText = node('span');
	const bulkLabel = node('label', 'review-bulk');
	bulkLabel.append(bulk, bulkText);
	let matching: string[] = [];
	let matchingChecked = 0;
	const updateSelection = () => {
		bulk.disabled = matching.length === 0;
		bulk.checked = matching.length > 0 && matchingChecked === matching.length;
		bulk.indeterminate = matchingChecked > 0 && matchingChecked < matching.length;
		onSelection(included.size);
	};
	bulk.onchange = () => {
		for (const file of matching) {
			if (bulk.checked) included.add(file);
			else included.delete(file);
		}
		matchingChecked = bulk.checked ? matching.length : 0;
		for (const box of list.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
			box.checked = included.has(box.value);
		updateSelection();
	};
	const renderFiles = (query: string) => {
		list.replaceChildren();
		matching = [];
		matchingChecked = 0;
		bulkText.textContent = query ? 'Select matching files' : 'Select all files';
		for (const {action, paths, title: heading} of groups) {
			const filtered = query ? paths.filter(file => labelFor(file).toLowerCase().includes(query)) : paths;
			if (!filtered.length) continue;
			for (const file of filtered) {
				matching.push(file);
				if (included.has(file)) matchingChecked++;
			}
			const rows = node('ul', 'review-paths');
			const section = group(
				'review-group',
				group('review-heading', node('h3', '', heading), node('span', 'group-count', String(filtered.length))),
				rows,
			);
			const pager = group('pager');
			let page = 0;
			const pageSize = 50;
			const update = () => {
				rows.replaceChildren();
				for (const file of filtered.slice(page * pageSize, (page + 1) * pageSize)) {
					const label = labelFor(file);
					const row = button(label, () => void select(file, action, row), 'diff-file ' + action, 'file');
					row.setAttribute('aria-label', statuses[action] + ' ' + label);
					row.title = label;
					if (selected?.file === file) row.setAttribute('aria-current', 'true');
					const box = node('input');
					box.type = 'checkbox';
					box.value = file;
					box.checked = included.has(file);
					box.setAttribute('aria-label', 'Include ' + label);
					box.onchange = () => {
						if (box.checked) included.add(file);
						else included.delete(file);
						matchingChecked += box.checked ? 1 : -1;
						updateSelection();
					};
					const item = node('li');
					if (fixed) item.append(row);
					else item.append(box, row);
					rows.append(item);
				}
				pager.replaceChildren();
				if (filtered.length <= pageSize) return;
				const prev = button(
					'Previous',
					() => {
						page--;
						update();
					},
					'small',
				);
				const next = button(
					'Next',
					() => {
						page++;
						update();
					},
					'small',
				);
				prev.disabled = !page;
				next.disabled = (page + 1) * pageSize >= filtered.length;
				pager.append(prev, node('span', '', `${page + 1} / ${Math.ceil(filtered.length / pageSize)}`), next);
			};
			update();
			if (filtered.length > pageSize) section.append(pager);
			list.append(section);
		}
		if (!list.childElementCount) list.append(node('p', 'diff-empty', 'No matching files.'));
		updateSelection();
	};
	if (count > 8) {
		const filter = node('input', 'text-input diff-filter');
		filter.type = 'search';
		filter.placeholder = 'Filter files…';
		filter.setAttribute('aria-label', 'Filter changed files');
		filter.oninput = () => renderFiles(filter.value.toLowerCase());
		nav.append(filter);
	}
	renderFiles('');
	if (!fixed) nav.append(bulkLabel);
	nav.append(list);
	return {panel, selectedFiles: () => [...included]};
}
