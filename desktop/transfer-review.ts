import type {TransferReview} from '../src/core/workflows.js';
import {searchKey, searchTerms} from './catalog.js';
import {button, group, node, paginate, searchInput, visiblePath} from './elements.js';

const pageSize = 50;
const projectLabel = (project: string) => (project === '.' ? 'Worktree root (.)' : project);

function searchKeys(files: TransferReview['files']) {
	// Large transfers repeat the same project and profile labels across many paths.
	const labels = new Map<string, string>();
	const label = (value: string) => {
		if (!labels.has(value)) labels.set(value, searchKey(value));
		return labels.get(value)!;
	};
	return files.map(({project, file, scope}) => `${label(projectLabel(project))}/${searchKey(file)} ${label(scope)}`);
}

export function transferReview({files}: TransferReview): HTMLElement {
	if (!files.length) return node('p', 'transfer-review muted', 'No saved files are included.');
	const details = node('details', 'transfer-review');
	details.append(node('summary', '', `Included files (${files.length})`));
	// Keep the confirmation light until the user asks to inspect individual paths.
	details.ontoggle = () => {
		if (!details.open) return;
		if (!details.querySelector('input')) details.append(...fileList(files));
		details.scrollIntoView({block: 'nearest'});
	};
	return details;
}

function fileList(files: TransferReview['files']) {
	const hint = node('p', 'transfer-hint muted', 'Filtering only changes this view. All files stay in the transfer.');
	const filter = searchInput(
		'Filter by file, project or profile',
		'Filter included files by file, project or profile',
		'transfer-filter text-input',
	);
	filter.dataset.dialogFind = '';
	filter.title = 'Match words in any order. Press Down to browse files or Escape to clear the filter.';
	filter.setAttribute('aria-description', hint.textContent + ' ' + filter.title);
	const count = node('p', 'transfer-count muted');
	count.setAttribute('role', 'status');
	const list = node('ul', 'transfer-files');
	list.setAttribute('aria-label', 'Included files');
	list.setAttribute(
		'aria-description',
		'Use Ctrl+Page Up or Ctrl+Page Down to change pages. Escape returns to search.',
	);
	list.tabIndex = 0;
	const pager = group('pager');
	let keys: string[] | undefined;
	let matches = files;
	let currentPage = 0;
	const exact: {project?: string; scope?: string} = {};
	const multiple = {
		project: files.some(row => row.project !== files[0]!.project),
		scope: files.some(row => row.scope !== files[0]!.scope),
	};
	const label = (key: keyof typeof exact, value: string) =>
		visiblePath(key === 'project' ? projectLabel(value) : value);
	const active = group('transfer-active');
	const reset = button('Clear filters', clear, 'link small');
	const stats = group('transfer-stats', count, reset);
	function clear() {
		filter.value = '';
		delete exact.project;
		delete exact.scope;
		search();
		filter.focus();
	}
	function narrow(key: keyof typeof exact, value?: string) {
		if (value === undefined) delete exact[key];
		else exact[key] = value;
		search();
		filter.focus();
	}
	const show = (page: number) => {
		currentPage = page;
		const start = page * pageSize;
		const seen = {project: new Set<string>(), scope: new Set<string>()};
		const ownerPart = (key: keyof typeof exact, value: string) => {
			const text = label(key, value);
			if (!multiple[key] || exact[key] !== undefined) return text;
			const item = button(text, () => narrow(key, value), 'link transfer-' + key);
			item.title = 'Filter by ' + key + ' · ' + text;
			item.setAttribute('aria-label', item.title);
			// Each distinct filter needs only one tab stop per page.
			if (seen[key].has(value)) item.tabIndex = -1;
			seen[key].add(value);
			return item;
		};
		const rows = matches.slice(start, start + pageSize).map(({file, project, scope, size}) => {
			const row = node('li');
			const owner = node('span', 'transfer-owner muted');
			owner.append(ownerPart('project', project), ' · ', ownerPart('scope', scope));
			row.append(group('', node('code', '', visiblePath(file)), owner), node('span', 'transfer-size', size));
			return row;
		});
		const range = rows.length > 1 ? `${start + 1}–${start + rows.length}` : String(start + 1);
		count.textContent = rows.length ? `Showing ${range} of ${matches.length}` : 'No matching files.';
		list.hidden = !rows.length;
		list.replaceChildren(...rows);
		list.scrollTop = 0;
		paginate(pager, page, Math.ceil(matches.length / pageSize), step => {
			show(page + step);
			list.focus();
		});
	};
	function search() {
		const terms = searchTerms(filter.value);
		const index = terms.length && (keys ??= searchKeys(files));
		active.replaceChildren();
		for (const key of ['project', 'scope'] as const) {
			const value = exact[key];
			if (value === undefined) continue;
			const remove = button('', () => narrow(key), 'small', 'close');
			const text = label(key, value);
			remove.append(node('span', '', (key === 'project' ? 'Project · ' : 'Scope · ') + text));
			remove.title = 'Clear ' + key + ' filter · ' + text;
			remove.setAttribute('aria-label', remove.title);
			active.append(remove);
		}
		reset.hidden = !index && !active.childElementCount;
		matches = reset.hidden
			? files
			: files.filter(
					({project, scope}, i) =>
						(exact.project === undefined || project === exact.project) &&
						(exact.scope === undefined || scope === exact.scope) &&
						(!index || terms.every(term => index[i]!.includes(term))),
				);
		show(0);
	}
	filter.oninput = search;
	filter.onkeydown = event => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === 'Escape' && filter.value) {
			event.preventDefault();
			filter.value = '';
			search();
		} else if (event.key === 'Escape' && !reset.hidden) {
			event.preventDefault();
			clear();
		} else if (event.key === 'ArrowDown' && !list.hidden) {
			event.preventDefault();
			list.focus();
		}
	};
	list.onkeydown = event => {
		if (event.isComposing || event.altKey || event.shiftKey || event.defaultPrevented) return;
		if (event.ctrlKey || event.metaKey) {
			if (event.key !== 'PageUp' && event.key !== 'PageDown') return;
			event.preventDefault();
			const page = currentPage + (event.key === 'PageUp' ? -1 : 1);
			if (page < 0 || page * pageSize >= matches.length) return;
			show(page);
			list.focus();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			filter.focus();
		}
	};
	search();
	return [hint, filter, active, stats, list, pager];
}
