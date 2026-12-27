import type {TransferReview} from '../src/core/workflows.js';
import {searchKey, searchTerms} from './catalog.js';
import {group, node, paginate, searchInput, visiblePath} from './elements.js';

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
	filter.title = 'Match words in any order. Press Down to browse files or Escape to clear the filter.';
	filter.setAttribute('aria-description', hint.textContent + ' ' + filter.title);
	const count = node('p', 'transfer-count muted');
	count.setAttribute('role', 'status');
	const list = node('ul', 'transfer-files');
	list.setAttribute('aria-label', 'Included files');
	list.tabIndex = 0;
	const pager = group('pager');
	let keys: string[] | undefined;
	let matches = files;
	const show = (page: number) => {
		const start = page * pageSize;
		const rows = matches.slice(start, start + pageSize).map(({file, project, scope, size}) => {
			const row = node('li');
			const owner = node('span', 'transfer-owner muted', visiblePath(`${projectLabel(project)} · ${scope}`));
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
	const search = () => {
		const terms = searchTerms(filter.value);
		const index = terms.length && (keys ??= searchKeys(files));
		matches = index ? files.filter((_, i) => terms.every(term => index[i]!.includes(term))) : files;
		show(0);
	};
	filter.oninput = search;
	filter.onkeydown = event => {
		if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === 'Escape' && filter.value) {
			event.preventDefault();
			filter.value = '';
			search();
		} else if (event.key === 'ArrowDown' && !list.hidden) {
			event.preventDefault();
			list.focus();
		}
	};
	show(0);
	return [hint, filter, count, list, pager];
}
