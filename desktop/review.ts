import type {StoredFile, SyncReview} from '../src/core/workflows.js';
import type {ProfileView} from '../src/core/profiles.js';
import type {Preview} from './contracts.js';
import {searchKey, searchTerms} from './catalog.js';
import {diffText, type DiffLine, type TextDiff} from '../src/core/diff.js';
import {changeStarts, findDiffMatches, splitRows} from './diff.js';
import {
	button,
	group,
	icon,
	node,
	escapeControl,
	visiblePath,
	paginate,
	searchInput,
	size,
	iconButton,
	syncButton,
	transientDialog,
} from './elements.js';

import type {ReviewPreferences} from './preferences.js';
type Layout = ReviewPreferences['layout'];
type Action = 'create' | 'replace' | 'remove' | 'publish' | 'remember';
export interface ReviewTarget {
	file: string;
	profileId: string | undefined;
	linked?: boolean;
	action: 'create' | 'replace' | 'linked';
}

interface BrowserFilter {
	files: readonly string[];
	rows: StoredFile[];
	profile: ProfileView;
}

function copyOwner(plan: SyncReview, file: string) {
	return plan.copyProfiles && Object.hasOwn(plan.copyProfiles, file) ? plan.copyProfiles[file] : undefined;
}

// Match only the same copies and operation. A tracked cleanup can involve
// inactive profiles, including copies that weren't visible in the browser.
function browserCopies(plan: SyncReview, linked: ReadonlySet<string>, {files, rows, profile}: BrowserFilter) {
	const matches = new Set<string>();
	if (plan.direction === 'linked' || plan.profileChange || !files.length) return matches;
	const shown = new Set(files);
	const overrides = new Set(profile.overrides);
	const active = profile.profiles.find(item => item.active)?.id;
	const create = new Set(plan.create);
	const replace = new Set(plan.replace);
	for (const {file, condition, linked: wasLinked} of rows) {
		if (!shown.has(file) || linked.has(file) !== !!wasLinked) continue;
		const owner = copyOwner(plan, file);
		if (overrides.has(file) ? !active || active !== owner : owner !== undefined) continue;
		if (condition === 'different' && replace.has(file)) matches.add(file);
		if (condition === 'missing' && plan.direction === 'restore' && create.has(file)) matches.add(file);
	}
	return matches;
}

const statuses = {
	create: 'Added',
	replace: 'Modified',
	remove: 'Deleted',
	publish: 'Update library',
	remember: 'Remember match',
};
interface DisplayLine {
	text: string;
	endOfText: number;
	ending: string;
	copies: HTMLElement[];
}

function displayLine(line: DiffLine, showEndings: boolean): DisplayLine {
	const end = line.text.match(/(?:\r\n|\r|\n)$/u)?.[0] ?? '';
	const text = line.text.slice(0, line.text.length - end.length).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, escapeControl);
	let endOfText = text.length;
	while (line.kind !== 'context' && (text[endOfText - 1] === ' ' || text[endOfText - 1] === '\t')) endOfText--;
	const ending = !end ? 'No final newline' : !showEndings ? '' : end === '\r\n' ? 'CRLF' : end === '\n' ? 'LF' : 'CR';
	return {text, endOfText, ending, copies: []};
}

function writeLine(line: DisplayLine, offset = 0, length = 0) {
	const {text, endOfText, ending} = line;
	const append = (parent: HTMLElement, start: number, end: number) => {
		if (start < endOfText) parent.append(text.slice(start, Math.min(end, endOfText)));
		if (end > Math.max(endOfText, start)) {
			const space = node('span', 'trailing-space', text.slice(Math.max(start, endOfText), end));
			space.title = 'Trailing whitespace';
			parent.append(space);
		}
	};
	for (const code of line.copies) {
		code.replaceChildren();
		if (length) {
			append(code, 0, offset);
			const current = node('mark');
			append(current, offset, offset + length);
			code.append(current);
		}
		append(code, offset + length, text.length);
		if (ending) code.append(node('span', 'line-ending', ending));
	}
}

function lineCell(line: DiffLine | undefined, side: 'old' | 'new' | 'both', lines: Map<DiffLine, DisplayLine>) {
	const cell = group('diff-line ' + (line?.kind ?? 'blank'));
	if (!line) return cell;
	if (side !== 'new') cell.append(node('span', 'line-no', String(line.oldNumber ?? '')));
	if (side !== 'old') cell.append(node('span', 'line-no', String(line.newNumber ?? '')));
	const mark = line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' ';
	const code = node('code');
	lines.get(line)!.copies.push(code);
	cell.append(node('span', 'line-mark', mark), code);
	return cell;
}

function renderLines(diff: TextDiff, layout: Layout) {
	const body = group('diff-code ' + layout.toLowerCase());
	if (diff.hunks.some(hunk => hunk.lines.some(line => (line.oldNumber ?? 0) > 9999 || (line.newNumber ?? 0) > 9999)))
		body.classList.add('wide-line-numbers');
	const changes = document.createDocumentFragment();
	const stops: HTMLElement[] = [];
	const lines = new Map<DiffLine, DisplayLine>();
	for (const hunk of diff.hunks) {
		// The search order is independent of the layout. Split context appears twice, but counts once.
		for (const line of hunk.lines) lines.set(line, displayLine(line, diff.showEndings));
		// Keep the header and leading context in view for the first edit in each hunk.
		const heading = node('div', 'diff-hunk', hunk.header);
		changes.append(heading);
		stops.push(heading);
		const later = new Set(changeStarts(hunk.lines).slice(1));
		if (layout === 'Split') {
			for (const row of splitRows(hunk.lines)) {
				const pair = group('diff-pair', lineCell(row.left, 'old', lines), lineCell(row.right, 'new', lines));
				if ((row.left && later.has(row.left)) || (row.right && later.has(row.right))) stops.push(pair);
				changes.append(pair);
			}
		} else {
			for (const line of hunk.lines) {
				const cell = lineCell(line, 'both', lines);
				if (later.has(line)) stops.push(cell);
				changes.append(cell);
			}
		}
	}
	for (const line of lines.values()) writeLine(line);
	body.append(changes);
	return {body, stops, lines: [...lines.values()]};
}

function jumpControls(unit: 'file' | 'change', step: (by: number) => void) {
	const key = unit === 'file' ? 'F8' : 'F7';
	const previous = iconButton('Previous ' + unit, 'back', () => step(-1));
	const next = iconButton('Next ' + unit, 'right', () => step(1));
	previous.title += ` (Shift+${key})`;
	next.title += ` (${key})`;
	previous.setAttribute('aria-keyshortcuts', 'Shift+' + key);
	next.setAttribute('aria-keyshortcuts', key);
	const position = node('span', unit === 'file' ? 'review-file-position' : 'diff-position');
	position.setAttribute('role', 'status');
	const navigation = group('diff-jump', previous, position, next);
	navigation.setAttribute('role', 'group');
	navigation.setAttribute('aria-label', unit === 'file' ? 'Preview matching files' : 'Changes in this file');
	return {navigation, position};
}

function diffSearch(body: HTMLElement) {
	const input = searchInput('Find in displayed lines', 'Find in displayed lines', 'text-input');
	input.maxLength = 1024;
	input.title = 'Search the displayed lines only. Enter goes forward, Shift+Enter goes back and Escape closes Find.';
	input.setAttribute('aria-description', input.title);
	const position = node('span', 'diff-match-count');
	position.setAttribute('role', 'status');
	const previous = iconButton('Previous match', 'back', () => jump(-1));
	const next = iconButton('Next match', 'right', () => jump(1));
	previous.title += ' (Shift+Enter)';
	next.title += ' (Enter)';
	const close = iconButton('Close Find', 'close', dismiss);
	const bar = group('diff-search', input, position, previous, next, close);
	const open = iconButton('Find in displayed lines', 'search', () => {
		bar.hidden = false;
		open.setAttribute('aria-expanded', 'true');
		input.focus();
		input.select();
	});
	open.dataset.dialogFind = '';
	let lines: DisplayLine[] = [];
	let matches = findDiffMatches([], '');
	let current = 0;
	let marked: DisplayLine | undefined;
	function jump(by: number) {
		const {count} = matches;
		current = count ? (current + by + count) % count : 0;
		const hit = matches.at(current);
		const line = hit && lines[hit.line];
		if (marked && marked !== line) writeLine(marked);
		marked = line;
		previous.disabled = next.disabled = count < 2;
		position.textContent = count ? `${current + 1} / ${count}` : input.value ? 'No matches' : '';
		position.setAttribute('aria-label', count ? `Match ${current + 1} of ${count}` : position.textContent);
		if (!hit || !marked) return;
		writeLine(marked, hit.offset, input.value.length);
		const bounds = marked.copies[0]!.querySelector('mark')!.getBoundingClientRect();
		const view = body.getBoundingClientRect();
		if (bounds.top < view.top || bounds.bottom > view.bottom)
			body.scrollTop += bounds.top - view.top - Math.max(0, (view.height - bounds.height) / 2);
	}
	function reset() {
		bar.hidden = true;
		open.setAttribute('aria-expanded', 'false');
		input.value = '';
		matches = findDiffMatches([], '');
		jump(0);
	}
	function dismiss() {
		reset();
		open.focus();
	}
	input.oninput = () => {
		matches = findDiffMatches(
			lines.map(line => line.text),
			input.value,
		);
		current = 0;
		jump(0);
	};
	bar.onkeydown = event => {
		if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			dismiss();
		} else if (event.key === 'Enter' && event.target === input) {
			event.preventDefault();
			jump(event.shiftKey ? -1 : 1);
		}
	};
	reset();
	return {
		open,
		bar,
		replace(rendered?: DisplayLine[]) {
			// Forget private text and the query whenever we load or hide a file.
			marked = undefined;
			lines = rendered ?? [];
			if (rendered) jump(0);
			else reset();
		},
	};
}

function diffViewer(scope: HTMLElement, body: HTMLElement, layout: Layout) {
	const find = diffSearch(body);
	const layouts = group('diff-layout');
	layouts.setAttribute('role', 'group');
	layouts.setAttribute('aria-label', 'Diff layout');
	const {position, navigation} = jumpControls('change', by => jump(current + by));
	let diff: TextDiff | null = null;
	let stops: HTMLElement[] = [];
	let current = 0;
	let lastScroll = 0;
	const highlight = (index: number) => {
		stops[current]?.removeAttribute('aria-current');
		current = (index + stops.length) % stops.length;
		stops[current]!.setAttribute('aria-current', 'true');
		position.textContent = `${current + 1} / ${stops.length}`;
	};
	const jump = (index: number) => {
		if (stops.length < 2) return;
		highlight(index);
		// Scroll only the diff. The file list and the outer approval dialog have their own scroll positions.
		body.scrollTop += stops[current]!.getBoundingClientRect().top - body.getBoundingClientRect().top;
		lastScroll = body.scrollTop;
	};
	body.addEventListener('scroll', () => {
		if (stops.length < 2 || body.scrollTop === lastScroll) return;
		lastScroll = body.scrollTop;
		const top = body.getBoundingClientRect().top + 1;
		let index = current;
		if (lastScroll + body.clientHeight >= body.scrollHeight - 1) index = stops.length - 1;
		else {
			while (index > 0 && stops[index]!.getBoundingClientRect().top > top) index--;
			while (index + 1 < stops.length && stops[index + 1]!.getBoundingClientRect().top <= top) index++;
		}
		if (index !== current) highlight(index);
	});
	const tools = group('diff-tools', find.open, navigation, layouts);
	tools.hidden = true;
	scope.addEventListener('keydown', event => {
		if (
			event.key !== 'F7' ||
			event.defaultPrevented ||
			event.isComposing ||
			event.altKey ||
			event.metaKey ||
			event.ctrlKey ||
			stops.length < 2 ||
			(event.target instanceof HTMLInputElement && event.target.type === 'search')
		)
			return;
		event.preventDefault();
		jump(current + (event.shiftKey ? -1 : 1));
	});
	const draw = () => {
		stops = [];
		tools.hidden = !diff?.hunks.length;
		body.scrollTop = 0;
		if (!diff?.hunks.length) return;
		for (const item of layouts.querySelectorAll('button'))
			item.setAttribute('aria-pressed', String(item.textContent === layout));
		const rendered = renderLines(diff, layout);
		body.replaceChildren(rendered.body);
		stops = rendered.stops;
		navigation.hidden = stops.length < 2;
		if (!navigation.hidden) jump(current);
		find.replace(rendered.lines);
	};
	for (const mode of ['Unified', 'Split'] as const)
		layouts.append(
			button(mode, () => {
				if (layout === mode) return;
				layout = mode;
				draw();
			}),
		);
	return {
		tools,
		search: find.bar,
		show(value: TextDiff | null) {
			find.replace();
			diff = value;
			current = 0;
			position.textContent = '';
			draw();
		},
	};
}

export function reviewPanel(
	plan: SyncReview,
	read: (file: string) => Promise<Preview>,
	onSelection: (count: number) => void,
	preferences: ReviewPreferences,
	focus?: ReviewTarget,
	browser?: BrowserFilter,
) {
	const storing = plan.direction === 'store';
	const fixed = Boolean(plan.profileChange);
	const labelFor = (file: string) =>
		visiblePath(plan.labels && Object.hasOwn(plan.labels, file) ? plan.labels[file]! : file);
	const operation = plan.profileChange?.operation;
	// A profile change can affect both sides. A cleanup-only plan never copies to the worktree.
	const directional = !fixed && plan.direction !== 'linked' && (plan.create.length > 0 || plan.replace.length > 0);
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
		{action: 'publish', paths: plan.publish ?? [], title: 'Update library for all joined worktrees'},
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
		{action: 'remember', paths: plan.remember ?? [], title: 'Remember matches · files stay unchanged'},
		{action: 'remove', paths: plan.removeFromWorktree ?? [], title: 'Remove from worktree · saved in outgoing profile'},
	] as const;
	const all = groups.flatMap(group => group.paths);
	const linked = new Set(plan.linkedFiles);
	const atRisk = new Set(plan.atRisk);
	const focused = focus !== undefined && !fixed;
	const focusFile = focus?.file;
	// A profile or worktree link can change between comparison and review.
	const target =
		focused &&
		focus.action !== 'linked' &&
		plan[focus.action].includes(focus.file) &&
		linked.has(focus.file) === !!focus.linked &&
		copyOwner(plan, focus.file) === focus.profileId;
	const matchesFromBrowser = browser && !focused && !fixed ? browserCopies(plan, linked, browser) : undefined;
	const included = new Set<string>(
		fixed
			? all
			: !preferences.selectAll
				? []
				: focused
					? target && !atRisk.has(focus.file)
						? [focus.file]
						: []
					: all.filter(file => !atRisk.has(file)),
	);
	const count = all.length;
	const pageSize = 50;
	const overview = group('review-overview', node('h3', '', fixed ? 'Changes to apply together' : 'Selected changes'));
	const sections = groups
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
			const check = node('input');
			check.type = 'checkbox';
			const counter = node('span', 'group-count');
			const selectedCount = paths.reduce((sum, path) => sum + Number(included.has(path)), 0);
			let normalized: string[] | undefined;
			const filterPaths = (terms: string[], selectedOnly: boolean, subset?: Set<string>) => {
				const keys = terms.length && (normalized ??= paths.map(file => searchKey(labelFor(file))));
				if (!keys && !selectedOnly && !subset) return paths;
				return paths.filter(
					(file, index) =>
						(!subset || subset.has(file)) &&
						(!selectedOnly || included.has(file)) &&
						(!keys || terms.every(term => keys[index]!.includes(term))),
				);
			};
			return {
				action,
				title,
				paths,
				amount,
				check,
				counter,
				selectedCount,
				filterPaths,
				matches: paths,
				matchingChecked: 0,
				manualCount: 0,
				manualChecked: 0,
				start: 0,
				page: 0,
				rows: node('ul', 'review-paths'),
				pager: group('pager'),
			};
		});
	type Section = (typeof sections)[number];
	overview.append(
		group(
			'preview-hint',
			icon('hide'),
			'Choose a filename to view its private contents.' +
				(count > 1 ? ' Use F8 and Shift+F8 to move between previews.' : ''),
		),
	);
	const manualHint = 'Select linked overwrites marked with a warning individually.';
	if (!fixed && atRisk.size) overview.append(group('preview-hint', icon('alert'), manualHint));
	const updateOverview = () => {
		for (const {paths, amount, selectedCount} of sections)
			amount.textContent = fixed ? String(paths.length) : selectedCount + ' of ' + paths.length;
	};
	const list = group('change-files');
	const matchCount = node('span', 'count');
	matchCount.setAttribute('role', 'status');
	const navTitle = node('h3', '', 'Changed files');
	const fileNavigation = jumpControls('file', stepFile);
	const fileTools = group('diff-tools', fileNavigation.navigation);
	const nav = group('diff-nav', group('diff-toolbar', navTitle, matchCount, fileTools));
	nav.setAttribute('role', 'navigation');
	nav.setAttribute('aria-label', 'Changed files');
	nav.setAttribute('aria-description', 'Use the arrow keys to move between files without opening them.');
	const title = node('h3', 'diff-filename', 'File diff');
	const stats = group('diff-stats');
	const header = group('diff-toolbar', icon('file'), title, stats);
	const clearPreview = () => {
		ticket++;
		selected = undefined;
		paint();
	};
	const hide = iconButton('Hide file contents', 'hide', () => {
		const row = list.querySelector<HTMLButtonElement>('[aria-current]');
		row?.removeAttribute('aria-current');
		clearPreview();
		row?.focus();
	});
	const sides = group('diff-sides');
	const body = group('diff-content');
	body.tabIndex = 0;
	body.setAttribute('role', 'region');
	body.setAttribute('aria-label', 'File differences');
	const detail = group('diff-detail', header, sides, body);
	const panel = group('review-panel', roots, group('diff-workspace', nav, detail));
	const viewer = diffViewer(panel, body, preferences.layout);
	header.append(viewer.tools, hide);
	sides.before(viewer.search);
	if (plan.profileChange)
		panel.prepend(group('profile-review', icon('layers'), node('strong', '', plan.profileChange.explanation)));
	if (plan.notice) panel.prepend(node('p', 'profile-review', plan.notice));
	if (focused)
		panel.prepend(
			node(
				'p',
				'focus-notice',
				focus.action === 'linked' || (target && atRisk.has(focus.file))
					? 'Review the linked changes before selecting this file.'
					: target
						? visiblePath(focus.file) +
							(preferences.selectAll
								? ' is the only file checked to start.'
								: ' is ready to review. Nothing is checked.')
						: 'This file or its scope changed. Nothing is checked. Review the new plan or cancel.',
			),
		);
	let total = 0;
	let selected: {file: string; action: Action; index: number} | undefined;
	let ticket = 0;
	const updateFilePosition = () => {
		fileTools.hidden = !selected || total < 2;
		matchCount.hidden = !fileTools.hidden;
		navTitle.textContent = fileTools.hidden ? 'Changed files' : 'Preview';
		const {position} = fileNavigation;
		position.textContent = selected ? `${selected.index + 1} / ${total}` : '';
		if (selected)
			position.setAttribute('aria-label', `File ${selected.index + 1} of ${total}, ${labelFor(selected.file)}`);
		else position.removeAttribute('aria-label');
	};
	const paint = (preview?: Preview) => {
		const diff = preview?.kind === 'text' ? diffText(preview.before, preview.after) : null;
		if (!preview) updateFilePosition();
		header.hidden = !selected;
		body.setAttribute('aria-label', selected ? 'File differences' : 'Review summary');
		viewer.show(diff);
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
					: storing || selected.action === 'publish' || (selected.action === 'remove' && !fixed)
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
		if (!diff?.hunks.length) {
			let message: string;
			if (!preview) message = 'Loading file differences…';
			else if (preview.kind === 'unavailable') message = 'File unavailable or changed. Cancel and start a new review.';
			else if (selected.action === 'remember')
				message = 'These files match. Only the encrypted record of this match will change.';
			else if (preview.kind === 'binary') message = 'Binary or non-UTF-8 file. A text diff is unavailable.';
			else if (preview.kind === 'large') message = 'This file exceeds the 256 KiB text preview limit.';
			else if (!diff) message = 'This change contains too many lines for an inline diff.';
			else message = selected.action === 'remove' ? 'Empty file will be removed.' : 'Empty file will be created.';
			body.replaceChildren(group('diff-empty', icon('file'), node('p', '', message)));
		}
	};
	paint();
	const select = async (file: string, action: Action, index: number, clicked: HTMLButtonElement) => {
		if (!panel.isConnected || !list.contains(clicked)) return;
		const current = ++ticket;
		list.querySelector('[aria-current]')?.removeAttribute('aria-current');
		clicked.setAttribute('aria-current', 'true');
		selected = {file, action, index};
		paint();
		const loaded = await read(file).catch((): Preview => ({kind: 'unavailable'}));
		if (ticket !== current || !panel.isConnected) return;
		paint(loaded);
	};
	const bulk = node('input');
	bulk.type = 'checkbox';
	const bulkText = node('span');
	const bulkLabel = node('label', 'review-bulk');
	bulkLabel.append(bulk, bulkText);
	let selectedOnly = false;
	let anchor: HTMLInputElement | undefined;
	const filter = searchInput('Filter files…', 'Filter changed files', 'text-input diff-filter');
	filter.dataset.dialogFind = '';
	const kind = node('select', 'review-kind');
	kind.setAttribute('aria-label', 'Filter by change type');
	kind.title = fixed ? 'All changes apply together, even when filtered.' : 'Filtering does not change the selection.';
	const option = (value: string, label: string, count: number) => {
		const item = node('option', '', `${label} (${count})`);
		item.value = value;
		kind.append(item);
	};
	option('', 'All changes', count);
	if (atRisk.size && atRisk.size < count) option('warnings', 'Linked warnings', atRisk.size);
	if (linked.size > atRisk.size && linked.size < count) option('linked', 'Linked files', linked.size);
	if (sections.length > 1)
		for (const {title, paths, action} of sections)
			option(title, action === 'publish' ? 'Update library' : title.split(' · ')[0]!, paths.length);
	kind.onchange = () => renderFiles();
	const focusFilter = () => (filter.isConnected ? filter : kind).focus();
	const hidden = node('span', 'hidden-selection');
	hidden.setAttribute('role', 'status');
	const show = (selected: boolean, category = '') => {
		selectedOnly = selected;
		filter.value = '';
		kind.value = category;
		toggle.setAttribute('aria-pressed', String(selectedOnly));
		toggle.textContent = selectedOnly ? 'Show all' : 'Show selected';
		renderFiles();
	};
	const toggle = button('Show selected', () => show(!selectedOnly), 'small link');
	const keepMatches = () => {
		// Only remove checkmarks outside the filter. A match on another page still belongs to the result.
		anchor = undefined;
		const keep = sections.flatMap(section => section.matches).filter(file => included.has(file));
		included.clear();
		for (const file of keep) included.add(file);
		for (const section of sections) section.selectedCount = section.matchingChecked;
		updateSelection();
		focusFilter();
	};
	const narrow = button('Deselect others', keepMatches, 'small link');
	if (matchesFromBrowser && matchesFromBrowser.size < count) {
		const n = matchesFromBrowser.size;
		const notice = node('p', 'focus-notice browser-notice');
		if (n) {
			option('browser', 'Browser matches', n);
			const limit = button(
				'Limit to matches',
				() => {
					show(false, 'browser');
					keepMatches();
					notice.remove();
				},
				'small',
			);
			limit.title = 'Show matching copies and uncheck everything else. Tracked removals are excluded.';
			limit.setAttribute('aria-description', limit.title);
			notice.append(`Your filters match ${n} of ${count} changes.`, limit);
		} else notice.textContent = 'No file copies match the filtered list. This review includes the whole project.';
		panel.prepend(notice);
	}
	const selectionTools = group('selection-tools', hidden, narrow, toggle);
	const visibleCount = () => {
		if (fixed) return;
		const matching = sections.reduce((sum, section) => sum + section.matchingChecked, 0);
		const outside = included.size - matching;
		const paged = matching - list.querySelectorAll('.review-paths input:checked').length;
		hidden.textContent =
			outside && paged
				? `${outside} selected outside filter · ${paged} on other pages`
				: outside || paged
					? outside + paged + ' selected out of view'
					: '';
		hidden.title = `${outside} selected outside the filter. ${paged} selected on other matching pages.`;
		hidden.setAttribute('aria-label', outside || paged ? hidden.title : '');
		toggle.disabled = !selectedOnly && !included.size;
	};
	// Hide the contents and discard late preview results when a filter or page change hides the row.
	const checkPreview = () => {
		if (selected && !list.querySelector('[aria-current]')) clearPreview();
	};
	const mark = (box: HTMLInputElement, checked: number, length: number) => {
		box.disabled = !length;
		box.checked = length > 0 && checked === length;
		box.indeterminate = checked > 0 && checked < length;
	};
	const updateSelection = () => {
		let checked = 0;
		let manual = 0;
		let manualSelected = 0;
		for (const {matches, matchingChecked, manualCount, manualChecked, check, counter} of sections) {
			checked += matchingChecked;
			manual += manualCount;
			manualSelected += manualChecked;
			mark(check, matchingChecked - manualChecked, matches.length - manualCount);
			counter.textContent = fixed ? String(matches.length) : matchingChecked + ' / ' + matches.length;
		}
		mark(bulk, checked - manualSelected, total - manual);
		matchCount.textContent = total === count ? String(count) : total + ' / ' + count;
		matchCount.setAttribute('aria-label', `${total} of ${count} changed files match`);
		const outside = included.size - checked;
		narrow.hidden = !checked || !outside;
		narrow.title = `Uncheck ${outside} outside this filter. Keep checked matches on every page.`;
		if (!selected) updateOverview();
		visibleCount();
		onSelection(included.size);
	};
	const setMatching = (scope: typeof sections, checked: boolean) => {
		anchor = undefined;
		for (const section of scope) {
			for (const file of section.matches) {
				if (atRisk.has(file)) continue;
				if (checked) included.add(file);
				else included.delete(file);
			}
			const next = section.manualChecked + (checked ? section.matches.length - section.manualCount : 0);
			section.selectedCount += next - section.matchingChecked;
			section.matchingChecked = next;
		}
		if (selectedOnly) {
			renderFiles(false);
			toggle.focus();
			return;
		}
		for (const box of list.querySelectorAll<HTMLInputElement>('.review-paths input'))
			box.checked = included.has(box.value);
		updateSelection();
	};
	bulk.onchange = () => setMatching(sections, bulk.checked);
	const toggleRow = (section: Section, index: number, box: HTMLInputElement, extend: boolean) => {
		if (!list.contains(box)) return;
		let checked = !included.has(box.value);
		let targets = [box];
		// A range never crosses an action, page or filter. Its direction comes from the first checkbox.
		if (extend && anchor && anchor !== box && section.rows.contains(anchor)) {
			const boxes = [...section.rows.querySelectorAll('input')];
			const start = boxes.indexOf(anchor);
			const end = boxes.indexOf(box);
			targets = boxes.slice(Math.min(start, end), Math.max(start, end) + 1);
			checked = anchor.checked;
		} else anchor = box;
		for (const item of targets) {
			const wasChecked = included.has(item.value);
			// A linked overwrite that risks losing edits needs its own checkmark.
			item.checked = targets.length > 1 && atRisk.has(item.value) ? wasChecked : checked;
			if (item.checked === wasChecked) continue;
			if (item.checked) included.add(item.value);
			else included.delete(item.value);
			section.selectedCount += item.checked ? 1 : -1;
			section.matchingChecked += item.checked ? 1 : -1;
			if (atRisk.has(item.value)) section.manualChecked += item.checked ? 1 : -1;
		}
		if (selectedOnly) {
			renderFiles(false);
			if (total) moveTo(index, 'input');
			else toggle.focus();
			return;
		}
		updateSelection();
	};
	const renderPage = (section: Section) => {
		const {action, rows, page, matches, pager} = section;
		anchor = undefined;
		rows.replaceChildren();
		for (let i = page * pageSize; i < Math.min(matches.length, (page + 1) * pageSize); i++) {
			const file = matches[i]!;
			const index = section.start + i;
			const label = labelFor(file);
			const row = button(label, () => void select(file, action, index, row), 'diff-file ' + action, 'file');
			row.setAttribute('aria-label', statuses[action] + ' ' + label);
			row.title = label;
			if (atRisk.has(file)) {
				row.prepend(icon('alert'));
				row.title = 'Linked changes could be lost. Compare the copies before selecting this file.';
			}
			if (target && file === focusFile) row.classList.add('focused-file');
			if (selected?.file === file) {
				row.setAttribute('aria-current', 'true');
				selected.index = index;
			}
			const item = node('li');
			if (linked.has(file)) {
				row.append(node('span', 'scope personal', 'Linked'));
				row.title += ' · Linked across worktrees';
				row.setAttribute('aria-description', atRisk.has(file) ? row.title : 'Linked across worktrees');
			}
			if (!fixed) {
				const box = node('input');
				box.type = 'checkbox';
				box.value = file;
				box.checked = included.has(file);
				box.setAttribute('aria-label', 'Include ' + label);
				if (linked.has(file)) box.setAttribute('aria-description', row.getAttribute('aria-description')!);
				if (!selectedOnly && matches.length > 1) {
					box.title = 'Shift-click or press Shift+Space to extend a selection within this group and page.';
					box.setAttribute('aria-keyshortcuts', 'Shift+Space');
				}
				box.onclick = event => toggleRow(section, index, box, event.shiftKey);
				item.append(box);
			}
			item.onkeydown = event => rowKey(event, section, index);
			item.append(row);
			rows.append(item);
		}
		paginate(pager, page, Math.ceil(matches.length / pageSize), by => {
			section.page += by;
			renderPage(section);
			checkPreview();
			visibleCount();
			rows.previousElementSibling?.scrollIntoView({block: 'start'});
			rows.querySelector<HTMLElement>('input,button')?.focus({preventScroll: true});
		});
	};
	function rowKey(event: KeyboardEvent, section: Section, index: number) {
		if (event.isComposing || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
		const control = event.target;
		if (event.shiftKey) {
			if (event.key === ' ' && control instanceof HTMLInputElement) {
				event.preventDefault();
				if (!event.repeat) toggleRow(section, index, control, true);
			}
			return;
		}
		const column = control instanceof HTMLInputElement ? 'input' : 'button';
		switch (event.key) {
			case 'ArrowLeft':
			case 'ArrowRight':
				if (fixed) return;
				moveTo(index, event.key === 'ArrowLeft' ? 'input' : 'button');
				break;
			case 'ArrowUp':
			case 'ArrowDown':
				if (event.key === 'ArrowUp' && index === 0 && (filter.isConnected || kind.isConnected)) focusFilter();
				else moveTo(index + (event.key === 'ArrowUp' ? -1 : 1), column);
				break;
			case 'PageUp':
			case 'PageDown':
				moveTo(index + (event.key === 'PageUp' ? -pageSize : pageSize), column);
				break;
			case 'Home':
			case 'End':
				moveTo(event.key === 'Home' ? 0 : total - 1, column);
				break;
			default:
				return;
		}
		event.preventDefault();
	}
	// Index the filtered plan, including rows that aren't mounted. Repaint only the page we enter.
	function moveTo(index: number, destination: 'button' | 'input' | 'preview') {
		const preview = destination === 'preview';
		const at = Math.min(total - 1, Math.max(0, index));
		const section = sections.find(group => at >= group.start && at < group.start + group.matches.length);
		if (!section) return;
		const offset = at - section.start;
		const page = Math.floor(offset / pageSize);
		if (page !== section.page) {
			section.page = page;
			renderPage(section);
			if (!preview) checkPreview();
			visibleCount();
		}
		const cell = section.rows.children[offset % pageSize]?.querySelector<HTMLElement>(preview ? 'button' : destination);
		if (!cell) return;
		const keepFocus = preview && (fileTools.contains(document.activeElement) || document.activeElement === body);
		if (preview) cell.click();
		if (!keepFocus) cell.focus({preventScroll: true});
		cell.scrollIntoView({block: 'nearest'});
	}
	function stepFile(by: number) {
		if (!selected || total < 2) return;
		moveTo((selected.index + by + total) % total, 'preview');
	}
	panel.addEventListener('keydown', event => {
		if (
			event.key !== 'F8' ||
			!selected ||
			total < 2 ||
			(event.target instanceof HTMLInputElement && event.target.type === 'search') ||
			event.defaultPrevented ||
			event.isComposing ||
			event.altKey ||
			event.metaKey ||
			event.ctrlKey
		)
			return;
		event.preventDefault();
		if (!event.repeat) stepFile(event.shiftKey ? -1 : 1);
	});
	const renderFiles = (reset = true) => {
		const terms = searchTerms(filter.value);
		const filtering = terms.length > 0 || selectedOnly || !!kind.value;
		const subset =
			kind.value === 'warnings'
				? atRisk
				: kind.value === 'linked'
					? linked
					: kind.value === 'browser'
						? matchesFromBrowser
						: undefined;
		anchor = undefined;
		total = 0;
		list.replaceChildren();
		if (reset) list.scrollTop = 0;
		bulkText.textContent = atRisk.size
			? filtering
				? 'Select other matches'
				: 'Select other files'
			: filtering
				? 'Select matching files'
				: 'Select all files';
		if (atRisk.size) bulkLabel.title = manualHint;
		for (const section of sections) {
			const {paths, title: heading, check, counter, rows, pager} = section;
			const filtered =
				kind.value && !subset && kind.value !== heading ? [] : section.filterPaths(terms, selectedOnly, subset);
			section.start = total;
			total += filtered.length;
			section.matches = filtered;
			section.manualCount = 0;
			section.manualChecked = 0;
			if (atRisk.size) {
				for (const file of filtered) {
					if (!atRisk.has(file)) continue;
					section.manualCount++;
					if (included.has(file)) section.manualChecked++;
				}
			}
			section.matchingChecked =
				filtered === paths
					? section.selectedCount
					: filtered.reduce((sum, file) => sum + Number(included.has(file)), 0);
			if (!filtered.length) continue;
			const header = group('review-heading', node('h3', '', heading), counter);
			if (!fixed && sections.length > 1) {
				check.setAttribute('aria-label', bulkText.textContent + ' · ' + heading);
				check.title =
					'Change the selection for this group across all matching pages.' +
					(section.manualCount ? ' ' + manualHint : '');
				check.onchange = () => setMatching([section], check.checked);
				header.prepend(check);
			}
			const files = group('review-group', header, rows);
			const pages = Math.ceil(filtered.length / pageSize);
			if (reset)
				section.page = target && !terms.length ? Math.max(0, Math.floor(filtered.indexOf(focus.file) / pageSize)) : 0;
			else section.page = Math.min(section.page, pages - 1);
			renderPage(section);
			if (pages > 1) files.append(pager);
			list.append(files);
		}
		if (!list.childElementCount) {
			const message =
				selectedOnly && !included.size ? 'Nothing selected. Choose Show all to include files.' : 'No matching files.';
			list.append(node('p', 'diff-empty', message));
		}
		if (total && sections.every(section => section.matches.length === section.manualCount))
			bulkText.textContent = 'Select individually';
		checkPreview();
		updateFilePosition();
		updateSelection();
	};
	if (kind.options.length > 1) nav.append(kind);
	if (count > 8) {
		filter.title = 'Match words from a path or profile in any order. Press Down or Up for the first or last match.';
		filter.oninput = () => renderFiles();
		filter.onkeydown = event => {
			if (event.isComposing || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
			if (event.key === 'Escape' && (filter.value || kind.value)) {
				event.preventDefault();
				if (filter.value) filter.value = '';
				else kind.value = '';
				renderFiles();
			} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				moveTo(event.key === 'ArrowDown' ? 0 : total - 1, fixed ? 'button' : 'input');
			}
		};
		nav.append(filter);
	}
	renderFiles();
	if (!fixed) nav.append(bulkLabel);
	nav.append(list);
	// The dialog attaches the panel synchronously. Reveal a comparison target without opening it or moving focus.
	if (target)
		queueMicrotask(() => {
			const row = list.querySelector('.focused-file');
			if (!row?.isConnected) return;
			const frame = list.getBoundingClientRect();
			const bounds = row.getBoundingClientRect();
			if (bounds.top < frame.top || bounds.bottom > frame.bottom)
				list.scrollTop += bounds.top - frame.top - Math.max(0, (frame.height - bounds.height) / 2);
		});
	return {
		panel,
		selectionTools: fixed || count < 2 ? undefined : selectionTools,
		selectedFiles: () => all.filter(file => included.has(file)),
	};
}

// Comparing a displayed file never starts a sync, changes Git or creates an activity entry.
export function openComparison(
	file: string,
	scope: string,
	layout: Layout,
	read: () => Promise<Preview>,
	review: (command: 'push' | 'pull', action: 'create' | 'replace') => void,
	reload: () => void,
	syncLinked?: () => void,
) {
	const {dialog, dismiss} = transientDialog('comparison', 'Compare ' + visiblePath(file));
	const close = iconButton('Close comparison', 'close', dismiss);
	const heading = group(
		'dialog-head',
		group('dialog-icon', icon('compare')),
		group('compare-title', node('span', 'label', 'Read-only comparison · ' + scope), node('h2', '', visiblePath(file))),
		close,
	);
	const info = group('diff-stats');
	const sides = group('diff-sides');
	const body = group('diff-content', node('p', 'diff-empty', 'Comparing the saved and local copies…'));
	const viewer = diffViewer(dialog, body, layout);
	const title = group('diff-toolbar', node('h3', '', 'File differences'), info, viewer.tools);
	body.tabIndex = 0;
	body.setAttribute('role', 'region');
	body.setAttribute('aria-label', 'File differences');
	const hint = node('span', 'muted', 'No files have been changed.');
	const footer = group('dialog-actions', hint);
	const done = button('Close', dismiss);
	footer.append(done);
	dialog.append(heading, group('compare-body', title, viewer.search, sides, body), footer);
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
			hint.textContent = syncLinked
				? 'Review this file alone. Git and other checkouts stay unchanged.'
				: 'Restore checks Git first. You’ll review any changes before applying them.';
			sides.append(
				node('span', '', 'Worktree · ' + size(preview.beforeBytes)),
				node('span', '', 'Library · ' + size(preview.afterBytes)),
			);
			const diff = preview.kind === 'text' ? diffText(preview.before, preview.after) : null;
			if (diff?.hunks.length) {
				info.append(node('span', 'plus-lines', '+' + diff.added), node('span', 'minus-lines', '−' + diff.removed));
				viewer.show(diff);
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
			if (syncLinked) {
				footer.insertBefore(
					syncButton('Review linked sync', 'linked', () => {
						dismiss();
						syncLinked();
					}),
					done,
				);
				return;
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
