const paths = {
	keys: 'M3 5h18v14H3z M6 9h.1 M10 9h.1 M14 9h.1 M18 9h.1 M6 12h.1 M10 12h.1 M14 12h.1 M18 12h.1 M8 15h8',
	help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M9 9a3 3 0 1 1 4 2.8c-1 .4-1 1-1 2 M12 17h.1',
	external: 'M14 4h6v6 M20 4l-9 9 M10 5H4v15h15v-6',
	library: 'M3 7h6l2 2h10v10H3z M4 7V5h6l2 2h7v2',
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
	el.className = cls;
	el.textContent = text;
	return el;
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
