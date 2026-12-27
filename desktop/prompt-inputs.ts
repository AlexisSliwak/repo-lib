import type {Prompt} from './contracts.js';
import {searchKey, searchTerms} from './catalog.js';
import {node, searchInput} from './elements.js';

function status(field: HTMLElement, id: string, cls: string) {
	const hint = node('p', 'question-status ' + cls);
	hint.id = id;
	hint.setAttribute('role', 'status');
	field.append(hint);
	return hint;
}

export function passphraseFeedback(field: HTMLElement, input: HTMLInputElement, minimum = 1) {
	const warning = status(field, 'phrase-warning', 'secret-warning');
	const caps = status(field, 'caps-warning', 'secret-warning');
	input.setAttribute('aria-describedby', 'question-hint phrase-warning caps-warning');
	const capsLock = (event: KeyboardEvent) => {
		caps.textContent = event.getModifierState('CapsLock') ? 'Caps Lock is on.' : '';
	};
	input.addEventListener('keydown', capsLock);
	input.addEventListener('keyup', capsLock);
	input.onblur = () => {
		caps.textContent = '';
	};
	return () => {
		const text = input.value;
		let hint = '';
		if (text.length > 4096 || (text.length > 1365 && exceedsLimit(text))) hint = 'Use up to 4096 UTF-8 bytes.';
		else if (text && !text.trim()) hint = 'Include a character other than whitespace.';
		else if (text && minimum > 1 && [...text].length < minimum) hint = `Use at least ${minimum} characters.`;
		warning.textContent = hint;
		return !!text && !hint;
	};
}

function exceedsLimit(value: string) {
	const bytes = new Uint8Array(4096);
	const {read} = new TextEncoder().encodeInto(value, bytes);
	bytes.fill(0);
	return read < value.length;
}

export function choiceField(
	field: HTMLElement,
	help: HTMLElement,
	options: Extract<Prompt, {kind: 'select'}>['options'],
) {
	const select = node('select');
	select.id = 'question-value';
	let visible = options;
	const detail = () => {
		const option = visible[select.selectedIndex];
		help.textContent = option?.detail ?? (option && select.scrollWidth > select.clientWidth ? option.label : '');
	};
	const show = () => {
		select.replaceChildren(...visible.map(({label, value}) => new Option(label, value)));
	};
	select.onchange = detail;
	if (options.length >= 8) {
		const filter = searchInput('Filter choices', 'Filter choices', 'text-input');
		filter.id = 'question-filter';
		filter.dataset.dialogFind = '';
		filter.setAttribute('aria-controls', select.id);
		field.append(filter);
		const summary = status(field, 'choice-status', 'muted');
		filter.setAttribute('aria-describedby', 'question-title ' + summary.id);
		const count = () => {
			summary.textContent = !visible.length
				? 'No matching choices.'
				: visible.length +
					' of ' +
					options.length +
					' choices' +
					(select.selectedIndex < 0 ? ' · Choose an option to continue.' : '');
		};
		const keys = options.map(option => searchKey(option.label + ' ' + (option.detail ?? '')));
		const refresh = () => {
			const previous = visible[select.selectedIndex];
			const terms = searchTerms(filter.value);
			visible = terms.length ? options.filter((_, index) => terms.every(term => keys[index]!.includes(term))) : options;
			show();
			// Narrowing a list must never silently substitute a different file.
			select.selectedIndex = previous ? visible.indexOf(previous) : -1;
			select.disabled = !visible.length;
			count();
			detail();
			select.dispatchEvent(new Event('input'));
		};
		select.addEventListener('change', count);
		summary.textContent = options.length + ' choices';
		filter.oninput = refresh;
		filter.onkeydown = event => {
			if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
			if (event.key === 'Escape' && filter.value) {
				event.preventDefault();
				filter.value = '';
				refresh();
			} else if (event.key === 'Enter' || event.key === 'ArrowDown') {
				event.preventDefault();
				if (!select.disabled && !event.repeat) select.focus();
			}
		};
	}
	field.append(select);
	show();
	detail();
	return select;
}
