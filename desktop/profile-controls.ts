import type {ProfileRequest} from '../src/core/requests.js';
import type {ProfileView} from '../src/core/profiles.js';
import {button, group, icon, node} from './elements.js';
import {managerRows, managerSearch, preferName} from './switcher.js';
import {searchKey, searchTerms} from './catalog.js';

export function profileBar(
	state: ProfileView,
	total: number,
	run: (request: ProfileRequest) => void,
	encrypted = false,
) {
	const manages = state.profiles.length > 0;
	const current = state.profiles.find(item => item.active);
	const lead = group(
		'environment-name',
		icon('layers'),
		node('strong', '', manages ? 'Active profile' : 'Environment profiles'),
	);
	const select = node('select', 'profile-select');
	select.setAttribute('aria-label', 'Active profile');
	for (const name of ['Shared', ...state.profiles.filter(item => !item.archived).map(item => item.name)]) {
		const option = node('option', '', encrypted && name === 'Shared' ? 'Shared across profiles' : name);
		option.value = name;
		select.append(option);
	}
	select.value = state.current;
	select.title = state.current;
	select.onchange = () => {
		const target = select.value;
		select.value = state.current;
		if (target !== state.current) run({action: 'switch', target});
	};
	const controls = group('profile-controls', lead);
	if (manages) controls.append(select);
	const panel = group('profile-manager');
	panel.hidden = true;
	const manage = button(
		'Manage',
		() => {
			panel.hidden = !panel.hidden;
			manage.setAttribute('aria-expanded', String(!panel.hidden));
			if (panel.hidden) {
				panel.replaceChildren();
				manage.focus();
			} else {
				renderManager();
				panel.querySelector<HTMLElement>('input, button')?.focus();
			}
		},
		'small',
		'settings',
	);
	panel.id = 'profile-manager';
	panel.onkeydown = event => {
		if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !event.repeat) {
			event.preventDefault();
			manage.click();
		}
	};
	manage.setAttribute('aria-controls', panel.id);
	manage.setAttribute('aria-expanded', 'false');
	const actions = group(
		'profile-controls',
		button('New profile', () => run({action: 'create'}), 'small', 'plus'),
	);
	if (manages) actions.append(manage);
	const hint = encrypted
		? 'Shared is the base for this worktree’s profiles. Only linked files sync across worktrees.'
		: current
			? 'New files go to ' + state.current + '. Shared files keep updating for every profile until you customize them.'
			: manages
				? 'Updates to Shared affect every profile without its own copy.'
				: 'Use separate versions of .env and keep other files shared.';
	const caption = encrypted
		? current
			? fileCount(state.overrides.length, 'override') + ' · ' + fileCount(total - state.overrides.length, 'base file')
			: 'Base files for all profiles'
		: current
			? state.overrides.length + ' private · ' + (total - state.overrides.length) + ' shared'
			: 'Shared by default';
	const summary = node('span', 'profile-caption', manages ? caption : 'Keep a separate .env for each environment.');
	summary.title = hint;
	const bar = group('profile-bar', group('profile-top', controls, summary, actions), panel);
	function row(item: ProfileView['profiles'][number]) {
		const target = item.name;
		const tools = group('profile-actions');
		if (item.archived) tools.append(button('Unarchive', () => run({action: 'unarchive', target}), 'small'));
		else {
			if (!item.active) tools.append(button('Switch', () => run({action: 'switch', target}), 'small switch-target'));
			tools.append(button('Rename', () => run({action: 'rename', target}), 'small'));
			if (item.active) tools.append(button('Duplicate', () => run({action: 'duplicate'}), 'small'));
			else tools.append(button('Archive', () => run({action: 'archive', target}), 'small'));
		}
		const title = group('profile-identity', node('strong', '', target));
		if (item.active || item.archived)
			title.append(node('span', item.active ? 'scope personal' : 'scope', item.active ? 'Active' : 'Archived'));
		for (const action of tools.querySelectorAll('button'))
			action.setAttribute('aria-label', action.textContent + ' ' + target);
		if (item.active) {
			const shared = button('Switch to Shared', () => run({action: 'switch', target: 'Shared'}), 'small');
			shared.title = fileCount(state.shared.length, 'saved file') + ' in the shared base for this project.';
			shared.setAttribute('aria-description', shared.title);
			tools.append(shared);
		}
		return group('profile-entry', title, tools);
	}
	function renderManager() {
		const sorted = [...state.profiles].sort(
			(a, b) => Number(b.active) - Number(a.active) || Number(a.archived) - Number(b.archived),
		);
		const limit = 5;
		const rows = group('');
		panel.append(node('p', 'muted', hint));
		const count = node('p', 'profile-count muted');
		count.setAttribute('role', 'status');
		const large = sorted.length > limit;
		const keys = large
			? sorted.map(item =>
					searchKey(item.name + ' ' + (item.archived ? 'archived' : item.active ? 'active available' : 'available')),
				)
			: [];
		const {input, filter} = managerSearch(
			'Find a profile',
			'Show profiles',
			[
				['all', 'All profiles'],
				['available', 'Available'],
				['archived', 'Archived'],
			],
			'Find a profile by name or status',
		);
		const update = () => {
			const terms = searchTerms(input.value);
			const items = sorted.filter(
				(item, i) =>
					(filter.value === 'all' || item.archived === (filter.value === 'archived')) &&
					terms.every(term => keys[i]!.includes(term)),
			);
			count.textContent =
				items.length === 0 ? 'No matching profiles' : items.length + ' of ' + sorted.length + ' profiles';
			const {list, pager, navigate} = managerRows(
				preferName(items, input.value),
				limit,
				row,
				large ? input : undefined,
			);
			list.className = 'profile-list';
			rows.replaceChildren(list, pager);
			input.onkeydown = event => {
				if (event.isComposing) return;
				if (event.key === 'Escape' && (input.value || filter.value !== 'all')) {
					event.preventDefault();
					input.value = '';
					filter.value = 'all';
					update();
				} else navigate(event);
			};
		};
		if (large) {
			input.oninput = update;
			panel.append(input);
			if (sorted.some(item => item.archived)) {
				filter.onchange = update;
				panel.append(filter);
			}
			panel.append(count);
		}
		panel.append(rows);
		update();
	}
	return bar;
}

function fileCount(count: number, label: string) {
	return count + ' ' + label + (count === 1 ? '' : 's');
}
