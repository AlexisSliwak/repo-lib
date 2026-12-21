import type {SyncReview} from '../src/core/workflows.js';
import type {Preview} from './contracts.js';
import {diffText, splitRows, type DiffLine, type TextDiff} from './diff.js';
import {
	button,
	group,
	icon,
	node,
	escapeControl,
	visiblePath,
	iconButton,
	syncButton,
	transientDialog,
} from './elements.js';

import type {ReviewPreferences} from './preferences.js';
type Layout = ReviewPreferences['layout'];
type Action = 'create' | 'replace' | 'remove';
export interface ReviewTarget {
	file: string;
	profileId: string | undefined;
	action: 'create' | 'replace';
}
const statuses = {create: 'Added', replace: 'Modified', remove: 'Deleted'};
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

export function size(bytes: number | null) {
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
	focus?: ReviewTarget,
) {
	const storing = plan.direction === 'store';
	const fixed = Boolean(plan.profileChange);
	const labelFor = (file: string) =>
		visiblePath(plan.labels && Object.hasOwn(plan.labels, file) ? plan.labels[file]! : file);
	const operation = plan.profileChange?.operation;
	// A profile change can affect both sides. A cleanup-only plan never copies to the worktree.
	const directional = !fixed && (plan.create.length > 0 || plan.replace.length > 0);
	const root = (label: string, path: string, glyph: 'folder' | 'archive') =>
		group('review-root', icon(glyph), group('', node('span', '', label), node('code', '', visiblePath(path))));
	const worktree = root(
		directional ? (storing ? 'From worktree' : 'To worktree') : 'Worktree',
		storing ? plan.sourceRoot : plan.destinationRoot,
		'folder',
	);
	const library = root(
		directional ? (storing ? 'To library' : 'From library') : 'Library',
		storing ? plan.destinationRoot : plan.sourceRoot,
		'archive',
	);
	const roots = group('review-roots');
	if (!directional) roots.append(worktree, library);
	else if (storing) roots.append(worktree, icon('arrow'), library);
	else roots.append(library, icon('arrow'), worktree);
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
	const focused = focus !== undefined && !fixed;
	const focusFile = focus?.file;
	// Only preselect the same action on the same stored copy. A new override,
	// a removed override, or a newly created local file needs a fresh choice.
	const target =
		focused &&
		plan[focus.action].includes(focus.file) &&
		(plan.copyProfiles && Object.hasOwn(plan.copyProfiles, focus.file) ? plan.copyProfiles[focus.file] : undefined) ===
			focus.profileId;
	const included = new Set<string>(
		fixed ? all : focused ? (target && preferences.selectAll ? [focus.file] : []) : preferences.selectAll ? all : [],
	);
	const count = all.length;
	const overview = group('review-overview', node('h3', '', fixed ? 'Changes to apply together' : 'Selected changes'));
	const tallies = groups
		.filter(item => item.paths.length)
		.map(({action, title, paths}) => {
			const amount = node('strong');
			overview.append(
				group(
					'review-tally ' + action,
					icon(action === 'create' ? 'plus' : action === 'remove' ? 'remove' : 'compare'),
					node('span', '', title),
					amount,
				),
			);
			return {paths, amount};
		});
	overview.append(group('preview-hint', icon('hide'), 'Choose a filename to view its private contents.'));
	const updateOverview = () => {
		for (const {paths, amount} of tallies) {
			const total = paths.length;
			const n = included.size === count ? total : paths.reduce((sum, path) => sum + Number(included.has(path)), 0);
			amount.textContent = fixed ? String(total) : n + ' of ' + total;
		}
	};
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
	const clearPreview = () => {
		ticket++;
		selected = undefined;
		preview = undefined;
		diff = null;
		paint();
	};
	const hide = iconButton('Hide file contents', 'hide', () => {
		const row = list.querySelector<HTMLButtonElement>('[aria-current]');
		row?.removeAttribute('aria-current');
		clearPreview();
		row?.focus();
	});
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
	if (focused)
		panel.prepend(
			node(
				'p',
				'focus-notice',
				target
					? visiblePath(focus.file) +
							(preferences.selectAll
								? ' is the only file checked to start.'
								: ' is ready to review. Nothing is checked.')
					: 'This file or its scope changed. Nothing is checked. Review the new plan or cancel.',
			),
		);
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
		header.hidden = !selected;
		body.setAttribute('aria-label', selected ? 'File differences' : 'Review summary');
		body.scrollTop = 0;
		if (!selected) {
			title.textContent = '';
			title.removeAttribute('title');
			stats.replaceChildren();
			sides.replaceChildren();
			updateOverview();
			body.replaceChildren(overview);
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
	let selectedOnly = false;
	const filter = node('input', 'text-input diff-filter');
	const hidden = node('span', 'hidden-selection');
	hidden.setAttribute('role', 'status');
	const toggle = button(
		'Show selected',
		() => {
			selectedOnly = !selectedOnly;
			filter.value = '';
			toggle.setAttribute('aria-pressed', String(selectedOnly));
			toggle.textContent = selectedOnly ? 'Show all' : 'Show selected';
			renderFiles('');
		},
		'small link',
	);
	const selectionTools = group('selection-tools', hidden, toggle);
	const visibleCount = () => {
		const outside = included.size - list.querySelectorAll('.review-paths input:checked').length;
		hidden.textContent = outside ? outside + ' selected out of view' : '';
		toggle.disabled = !selectedOnly && !included.size;
	};
	// Hide the contents and discard late preview results when a filter or page change hides the row.
	const checkPreview = () => {
		if (selected && !list.querySelector('[aria-current]')) clearPreview();
	};
	let matching: string[] = [];
	let matchingChecked = 0;
	const updateSelection = () => {
		bulk.disabled = matching.length === 0;
		bulk.checked = matching.length > 0 && matchingChecked === matching.length;
		bulk.indeterminate = matchingChecked > 0 && matchingChecked < matching.length;
		if (!selected) updateOverview();
		visibleCount();
		onSelection(included.size);
	};
	bulk.onchange = () => {
		for (const file of matching) {
			if (bulk.checked) included.add(file);
			else included.delete(file);
		}
		if (selectedOnly) {
			renderFiles(filter.value.toLowerCase());
			return;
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
			const filtered = paths.filter(
				file => (!selectedOnly || included.has(file)) && (!query || labelFor(file).toLowerCase().includes(query)),
			);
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
			const pageSize = 50;
			let page = target && !query ? Math.max(0, Math.floor(filtered.indexOf(focus.file) / pageSize)) : 0;
			const update = () => {
				rows.replaceChildren();
				for (const file of filtered.slice(page * pageSize, (page + 1) * pageSize)) {
					const label = labelFor(file);
					const row = button(label, () => void select(file, action, row), 'diff-file ' + action, 'file');
					row.setAttribute('aria-label', statuses[action] + ' ' + label);
					row.title = label;
					if (target && file === focusFile) row.classList.add('focused-file');
					if (selected?.file === file) row.setAttribute('aria-current', 'true');
					const box = node('input');
					box.type = 'checkbox';
					box.value = file;
					box.checked = included.has(file);
					box.setAttribute('aria-label', 'Include ' + label);
					box.onchange = () => {
						if (box.checked) included.add(file);
						else included.delete(file);
						if (selectedOnly) {
							renderFiles(query);
							toggle.focus();
							return;
						}
						matchingChecked += box.checked ? 1 : -1;
						updateSelection();
					};
					const item = node('li');
					if (fixed) item.append(row);
					else item.append(box, row);
					rows.append(item);
				}
				visibleCount();
				pager.replaceChildren();
				if (filtered.length <= pageSize) return;
				const prev = button(
					'Previous',
					() => {
						page--;
						update();
						checkPreview();
					},
					'small',
				);
				const next = button(
					'Next',
					() => {
						page++;
						update();
						checkPreview();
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
		checkPreview();
		updateSelection();
	};
	if (count > 8) {
		filter.type = 'search';
		filter.placeholder = 'Filter files…';
		filter.setAttribute('aria-label', 'Filter changed files');
		filter.oninput = () => renderFiles(filter.value.toLowerCase());
		nav.append(filter);
	}
	renderFiles('');
	if (!fixed) nav.append(bulkLabel);
	nav.append(list);
	return {panel, selectionTools: fixed || count < 2 ? undefined : selectionTools, selectedFiles: () => [...included]};
}

// Comparing a displayed file never starts a sync, changes Git or creates an activity entry.
export function openComparison(
	file: string,
	scope: string,
	layout: Layout,
	read: () => Promise<Preview>,
	review: (command: 'push' | 'pull', action: ReviewTarget['action']) => void,
	reload: () => void,
) {
	const {dialog, dismiss} = transientDialog('comparison', 'Compare ' + visiblePath(file));
	const close = iconButton('Close comparison', 'close', dismiss);
	const heading = group(
		'dialog-head',
		group('dialog-icon', icon('compare')),
		group('compare-title', node('span', 'label', 'Read-only comparison · ' + scope), node('h2', '', visiblePath(file))),
		close,
	);
	const controls = group('diff-layout');
	const info = group('diff-stats');
	controls.setAttribute('role', 'group');
	controls.setAttribute('aria-label', 'Diff layout');
	const title = group('diff-toolbar', node('h3', '', 'File differences'), info, controls);
	const sides = group('diff-sides');
	const body = group('diff-content', node('p', 'diff-empty', 'Comparing the saved and local copies…'));
	body.tabIndex = 0;
	body.setAttribute('role', 'region');
	body.setAttribute('aria-label', 'File differences');
	const hint = node('span', 'muted', 'No files have been changed.');
	const footer = group('dialog-actions', hint);
	const done = button('Close', dismiss);
	footer.append(done);
	dialog.append(heading, group('compare-body', title, sides, body), footer);
	document.body.append(dialog);
	dialog.showModal();
	done.focus();
	void read()
		.catch((): Preview => ({kind: 'unavailable'}))
		.then(preview => {
			if (!dialog.open) return;
			if (preview.kind === 'unavailable') {
				body.replaceChildren(
					node(
						'p',
						'diff-empty',
						'The files, profile or Git index changed, or a file is unavailable. Reload to check again.',
					),
				);
				footer.insertBefore(
					button(
						'Reload project',
						() => {
							dismiss();
							reload();
						},
						'small',
						'refresh',
					),
					done,
				);
				return;
			}
			const missing = preview.beforeBytes === null;
			hint.textContent = 'Restore checks Git first. You’ll review any changes before applying them.';
			sides.append(
				node('span', '', 'Worktree · ' + size(preview.beforeBytes)),
				node('span', '', 'Library · ' + size(preview.afterBytes)),
			);
			const diff = preview.kind === 'text' ? diffText(preview.before, preview.after) : null;
			if (diff?.hunks.length) {
				info.append(node('span', 'plus-lines', '+' + diff.added), node('span', 'minus-lines', '−' + diff.removed));
				const draw = () => {
					for (const item of controls.querySelectorAll('button'))
						item.setAttribute('aria-pressed', String(item.textContent === layout));
					body.replaceChildren(renderLines(diff, layout));
				};
				for (const mode of ['Unified', 'Split'] as const)
					controls.append(
						button(mode, () => {
							layout = mode;
							draw();
						}),
					);
				draw();
			} else {
				const message =
					preview.kind === 'binary'
						? 'Binary or non-UTF-8 file. Compare the sizes above.'
						: preview.kind === 'large'
							? 'The text preview is limited to 256 KiB.'
							: diff
								? 'The saved file is empty.'
								: 'This file has too many lines to preview.';
				body.replaceChildren(node('p', 'diff-empty', message));
			}
			const start = (cmd: 'push' | 'pull') => {
				dismiss();
				review(cmd, missing ? 'create' : 'replace');
			};
			if (!missing)
				footer.insertBefore(
					syncButton('Review refresh', 'push', () => start('push')),
					done,
				);
			footer.insertBefore(
				syncButton('Review restore', 'pull', () => start('pull')),
				done,
			);
		});
}
