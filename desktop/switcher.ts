import {button, group, icon, node, transientDialog, type Icon} from './elements.js';

export interface Choice {
	label: string;
	hint?: string;
	glyph: Icon;
	run: () => void;
}
export interface ChoiceGroup {
	title: string;
	choices: Choice[];
}

// Native dialog focus containment keeps global key bindings and underlying actions out of reach.
export function quickSwitcher(getGroups: (query: string) => ChoiceGroup[]) {
	const {dialog, dismiss} = transientDialog('switcher', 'Quick switcher');
	const input = node('input');
	input.type = 'search';
	input.autocomplete = 'off';
	input.spellcheck = false;
	input.placeholder = 'Search projects, files and commands';
	input.setAttribute('aria-label', input.placeholder);
	input.setAttribute('role', 'combobox');
	input.setAttribute('aria-expanded', 'true');
	input.setAttribute('aria-autocomplete', 'list');
	const results = group('quick-results');
	results.id = 'quick-results';
	results.setAttribute('role', 'listbox');
	results.setAttribute('aria-label', 'Results');
	input.setAttribute('aria-controls', results.id);
	const close = button('Esc', dismiss, 'small');
	close.setAttribute('aria-label', 'Close quick switcher');
	const footer = group('quick-footer', node('kbd', '', '↑ ↓'), 'Navigate', node('kbd', '', 'Enter'), 'Open');
	dialog.append(group('quick-input', icon('search'), input, close), results, footer);
	const options: HTMLButtonElement[] = [];
	let index = 0;
	const select = (i: number, scroll = true) => {
		options[index]?.setAttribute('aria-selected', 'false');
		if (!options.length) {
			input.removeAttribute('aria-activedescendant');
			return;
		}
		index = (i + options.length) % options.length;
		const current = options[index]!;
		current.setAttribute('aria-selected', 'true');
		input.setAttribute('aria-activedescendant', current.id);
		if (scroll) current.scrollIntoView({block: 'nearest'});
	};
	const draw = () => {
		results.replaceChildren();
		options.length = 0;
		for (const {title, choices} of getGroups(input.value.trim().toLocaleLowerCase())) {
			if (!choices.length) continue;
			const section = group('quick-section', node('div', 'side-label', title));
			section.setAttribute('role', 'group');
			section.setAttribute('aria-label', title);
			for (const choice of choices) {
				const slot = options.length;
				const el = button(
					'',
					() => {
						dismiss();
						choice.run();
					},
					'quick-option',
					choice.glyph,
				);
				el.append(node('span', 'option-title', choice.label));
				if (choice.hint) el.append(node('span', 'option-hint', choice.hint));
				el.setAttribute('role', 'option');
				el.id = 'choice-' + slot;
				el.tabIndex = -1;
				el.onpointermove = event => {
					if (event.movementX || event.movementY) select(slot, false);
				};
				options.push(el);
				section.append(el);
			}
			results.append(section);
		}
		if (!options.length) results.append(node('p', 'diff-empty', 'No matching projects, checked files or commands.'));
		results.scrollTop = 0;
		select(0, false);
	};
	input.oninput = draw;
	input.onkeydown = e => {
		if (e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			select(index + (e.key === 'ArrowDown' ? 1 : -1));
		} else if (e.key === 'Enter') {
			e.preventDefault();
			if (!e.repeat) options[index]?.click();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			dismiss();
		}
	};
	document.body.append(dialog);
	draw();
	dialog.showModal();
	input.focus();
}
