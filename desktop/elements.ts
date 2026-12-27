const paths = {
	sync: 'M3 8h18l-5-5M21 16H3l5 5',
	sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16',
	grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
	list: 'M4 5h.1M4 12h.1M4 19h.1M9 5h12M9 12h12M9 19h12',
	arrow: 'M3 12h18m-6-6 6 6-6 6',
	hide: 'M3 3l18 18M10 5.3a11 11 0 0 1 12 6.7 15 15 0 0 1-3 4M6 6.8A16 16 0 0 0 2 12c3 6 9 8 15 5M9 9a4 4 0 0 0 6 6',
	remove: 'M5 12h14',
	pin: 'm12 3 2.78 5.66 6.22.9-4.5 4.39 1.06 6.2L12 17.23 6.44 20.15 7.5 13.95 3 9.56l6.22-.9Z',
	compare: 'M9 6h10m-4-4 4 4-4 4M15 18H5m4 4-4-4 4-4',
	different: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M8 10h8m-8 4h8m-2-7-4 10',
	alert: 'm12 3 10 17H2L12 3z M12 9v4m0 3h.1',
	clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
	git: 'M7 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6zm10-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6zm0 0c0 6-10 3-10 6',
	close: 'm6 6 12 12M18 6 6 18',
	scan: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M3 12h18',
	env: 'M8 4H6v5l-3 3 3 3v5h2m8-16h2v5l3 3-3 3v5h-2M12 11v2',
	text: 'M5 3h10l4 4v14H5z M9 11h6m-6 4h5',
	terminal: 'M3 4h18v16H3z M7 9l3 3-3 3m6 0h4',
	checkCircle: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M8 12l3 3 5-6',
	keys: 'M3 5h18v14H3z M6 9h.1 M10 9h.1 M14 9h.1 M18 9h.1 M6 12h.1 M10 12h.1 M14 12h.1 M18 12h.1 M8 15h8',
	help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M9 9a3 3 0 1 1 4 2.8c-1 .4-1 1-1 2 M12 17h.1',
	external: 'M14 4h6v6 M20 4l-9 9 M10 5H4v15h15v-6',
	library: 'M4 4v16M8 4v16M12 7v13M16 4l5 15',
	layers: 'm3 8 9-4 9 4-9 4z M3 12l9 4 9-4 M3 16l9 4 9-4',
	activity: 'M3 12h4l3-7 4 14 3-7h4',
	settings: 'M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1 M13 4v4m-6 2v4m8 2v4',
	refresh: 'M20 11a8 8 0 1 0-2 7 M20 4v7h-7',
	plus: 'M12 5v14M5 12h14',
	right: 'm9 5 7 7-7 7',
	back: 'm14 5-7 7 7 7',
	search: 'M16 16l5 5 M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0',
	folder: 'M3 6h6l2 3h10v11H3z',
	store: 'M4 15v5h16v-5 M12 16V4m-5 5 5-5 5 5',
	restore: 'M4 15v5h16v-5 M12 3v13m-5-5 5 5 5-5',
	file: 'M6 3h8l4 4v14H6z M14 3v5h4',
	archive: 'M3 5h18v4H3z M5 9v11h14V9 M9 13h6',
	sort: 'M4 6h16M4 12h11M4 18h6',
	check: 'm4 12 5 5L20 6',
	drive: 'M5 5h14l3 11v3H2v-3z M3 15h18 M6 17h1',
} as const;
export type Icon = keyof typeof paths;
export function icon(name: Icon) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('class', 'icon');
	svg.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', paths[name]);
	svg.append(path);
	return svg;
}
export function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
	const el = document.createElement(tag);
	if (cls) el.className = cls;
	if (text) el.textContent = text;
	return el;
}
export function searchInput(placeholder: string, label = placeholder, cls = '') {
	const field = node('input', cls);
	field.type = 'search';
	field.autocomplete = 'off';
	field.spellcheck = false;
	field.placeholder = placeholder;
	field.setAttribute('aria-label', label);
	return field;
}
export function group(cls: string, ...children: (Node | string)[]) {
	const el = node('div', cls);
	el.append(...children);
	return el;
}
export function button(label: string, click: () => void, cls = '', glyph?: Icon) {
	const el = node('button', 'button ' + cls);
	if (glyph) el.append(icon(glyph));
	el.append(label);
	el.type = 'button';
	el.onclick = click;
	return el;
}

export function errorText(error: unknown) {
	return error instanceof Error
		? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
		: 'Please try again.';
}

export const escapeControl = (char: string) => '\\u{' + char.codePointAt(0)!.toString(16) + '}';
export const visiblePath = (file: string) => file.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, escapeControl);

export function size(bytes: number | null) {
	if (bytes === null) return 'No file';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

// Paging can focus a live Switch or Unarchive button. Holding Enter on any
// page control must never activate the new target.
function preventHeldEnter(target: HTMLElement) {
	const held = new AbortController();
	const release = () => held.abort();
	const options = {signal: held.signal, capture: true};
	target.addEventListener('blur', release, options);
	target.addEventListener(
		'keyup',
		event => {
			if (event.key === 'Enter') release();
		},
		options,
	);
	target.addEventListener(
		'keydown',
		event => {
			if (event.key !== 'Enter') return;
			if (!event.repeat) return release();
			event.preventDefault();
			event.stopImmediatePropagation();
		},
		options,
	);
}

export function paginate(pager: HTMLElement, page: number, pages: number, move: (step: number) => void) {
	if (pages <= 1) return pager.replaceChildren();
	const changePage = (step: number) => {
		const previous = document.activeElement;
		move(step);
		const target = document.activeElement;
		if (target instanceof HTMLElement && target !== previous && target !== document.body) preventHeldEnter(target);
	};
	const prev = button('Previous', () => changePage(-1), 'small');
	const next = button('Next', () => changePage(1), 'small');
	prev.disabled = !page;
	next.disabled = page + 1 >= pages;
	pager.replaceChildren(prev, node('span', '', `${page + 1} / ${pages}`), next);
	if (pages < 3) return;
	const field = node('input', 'page-number');
	field.type = 'number';
	field.inputMode = 'numeric';
	field.autocomplete = 'off';
	field.min = '1';
	field.max = String(pages);
	field.required = true;
	field.value = String(page + 1);
	field.setAttribute('aria-label', 'Jump to page');
	field.title = 'Enter a page from 1 to ' + pages + '. Escape restores the current page number.';
	field.setAttribute('aria-description', field.title);
	field.onfocus = () => field.select();
	const jump = () => {
		if (!field.reportValidity() || !Number.isInteger(field.valueAsNumber)) return;
		const step = field.valueAsNumber - 1 - page;
		if (step) changePage(step);
		else field.focus();
	};
	const go = button('Go', jump, 'small');
	go.setAttribute('aria-label', 'Go to page');
	const controls = group('page-jump', field, go);
	controls.onkeydown = event => {
		if (event.key !== 'Enter' && event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		if (event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (event.key === 'Escape') {
			field.value = String(page + 1);
			field.focus();
			field.select();
			return;
		}
		jump();
	};
	pager.append(controls);
}

export function iconButton(label: string, glyph: Icon, action: () => void, extra = '') {
	const el = button('', action, 'icon-button ' + extra, glyph);
	el.setAttribute('aria-label', label);
	el.title = label;
	return el;
}

export function syncButton(label: string, command: 'push' | 'pull' | 'linked', click: () => void) {
	const storing = command === 'push';
	const linked = command === 'linked';
	const control = button(label, click, 'sync-direction ' + command, linked ? 'sync' : storing ? 'store' : 'restore');
	const direction = linked ? 'Worktree ↔ Library' : storing ? 'Worktree → Library' : 'Library → Worktree';
	control.append(node('span', '', direction));
	control.setAttribute('aria-label', label);
	control.setAttribute('aria-description', direction);
	control.title = linked
		? 'Review both directions for linked files. Conflicts stay separate. No Git updates.'
		: storing
			? 'Review updating saved copies and cleaning up files Git now tracks.'
			: 'Check Git, then review restoring saved copies.';
	return control;
}

// A native close event is queued. Clear private previews and reused DOM ids
// synchronously so immediate reopening always targets the new dialog.
export function transientDialog(className: string, label: string) {
	const dialog = node('dialog', className);
	dialog.setAttribute('aria-label', label);
	const dismiss = () => {
		dialog.close();
		dialog.remove();
	};
	dialog.oncancel = event => {
		event.preventDefault();
		dismiss();
	};
	return {dialog, dismiss};
}
