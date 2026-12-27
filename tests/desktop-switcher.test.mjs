import {expect, it, vi} from 'vitest';
import {indexCheck} from '../desktop/catalog.ts';
import {quickResults, workspaceIndex} from '../desktop/switcher.ts';

function shortcuts() {
	return {
		projects: [],
		projectLabel: id => id,
		pinned: new Set(),
		checks: new Map(),
		actions: [],
		workspaces: [],
		open: vi.fn(),
		reviewProject: vi.fn(),
		switchWorkspace: vi.fn(),
		settings: vi.fn(() => []),
	};
}

function resultsAcrossPages(source, query, scope) {
	const first = quickResults(source, query, scope);
	const choices = Array.from({length: first.pages}, (_, i) =>
		(i ? quickResults(source, query, scope, i) : first).groups.flatMap(group => group.choices),
	).flat();
	expect(choices).toHaveLength(first.total);
	return choices;
}

it('puts an exact project path before final folder names and partial hits while preserving ties across pages', () => {
	const source = shortcuts();
	const partial = Array.from({length: 29}, (_, i) => 'atlas-' + i);
	source.projects = [...partial, 'pinned/Atlas', 'tools/atlas', '.'];
	source.projectLabel = id => (id === '.' ? 'Atlas' : id);
	source.pinned.add(partial[0]);
	source.pinned.add('pinned/Atlas');
	for (const id of source.projects) source.checks.set(id, null);
	expect(quickResults(source, '', 'Projects').groups[0].choices[0]).toMatchObject({label: partial[0], glyph: 'pin'});
	for (const scope of ['All', 'Projects', 'Needs review']) {
		const choices = resultsAcrossPages(source, ' .\\ATLAS  ', scope);
		expect(choices.map(item => item.label)).toEqual(['Atlas', 'pinned/Atlas', 'tools/atlas', ...partial]);
		expect(choices[1].glyph).toBe('pin');
		choices[0].run();
		if (scope === 'Needs review') expect(source.reviewProject).toHaveBeenCalledWith('.');
		else expect(source.open).toHaveBeenCalledWith('.', '');
	}
});

it('promotes exact filenames and relative paths across projects without losing matches or changing the chosen spelling', () => {
	const source = shortcuts();
	const partial = Array.from({length: 35}, (_, i) => 'cache/config.yaml.' + i);
	const nested = Array.from({length: 15}, (_, i) => 'dir-' + i + '/config.yaml');
	source.projects = ['early', 'tools/Atlas', 'unavailable'];
	source.checks.set('early', indexCheck({files: [...partial, ...nested, 'other/dev/config.yaml']}));
	source.checks.set(
		'tools/Atlas',
		indexCheck({files: ['dev/config.yaml', 'Config.yaml', 'dev/Cafe\u0301 Report.env']}),
	);
	source.checks.set('unavailable', null);
	source.checks.set('stale', indexCheck({files: ['config.yaml']}));
	const ranked = resultsAcrossPages(source, 'CONFIG.YAML', 'Files');
	expect(ranked.map(item => item.label)).toEqual([
		'Config.yaml',
		...nested,
		'other/dev/config.yaml',
		'dev/config.yaml',
		...partial,
	]);
	expect(source.open).not.toHaveBeenCalled();
	ranked[0].run();
	expect(source.open).toHaveBeenCalledWith('tools/Atlas', 'Config.yaml');
	const path = quickResults(source, '.\\dev\\config.yaml').groups[0].choices;
	expect(path.map(item => item.label)).toEqual(['dev/config.yaml', 'other/dev/config.yaml']);
	expect(quickResults(source, 'atlas config.yaml').groups[0].choices[0].label).toBe('Config.yaml');
	quickResults(source, 'ATLAS\\dev\\CAFÉ report.env').groups[0].choices[0].run();
	expect(source.open).toHaveBeenCalledWith('tools/Atlas', 'dev/Cafe\u0301 Report.env');
});

it('keeps direct command names ahead of incidental matches and never runs a search result while ranking', () => {
	const source = shortcuts();
	const action = (label, hint = '') => ({label, hint, glyph: 'settings', run: vi.fn()});
	const hints = Array.from({length: 14}, (_, i) => action('Help ' + i, 'How to lock library'));
	const exact = action('Lock library');
	const suffix = action('About Lock library');
	const other = action('Unlock library');
	const profile = action('Switch profile to Build 1');
	source.actions = [...hints, other, suffix, exact, action('Switch profile to Build 10'), profile];
	expect(resultsAcrossPages(source, ' LOCK  library ', 'Commands')).toEqual([exact, suffix, other, ...hints]);
	expect(quickResults(source, 'build 1').groups[0].choices[0]).toBe(profile);
	expect(quickResults(source, '', 'Commands').groups[0].choices).toEqual(hints.slice(0, 12));
	for (const item of source.actions) expect(item.run).not.toHaveBeenCalled();
});

it('pages mixed matches in one index pass after the first search and discards stale offsets and absent rows', () => {
	const source = shortcuts();
	source.projects = ['tools'];
	const partial = Array.from({length: 27}, (_, i) => 'config.yml.' + i);
	const names = Array.from({length: 16}, (_, i) => 'folder-' + i + '/config.yml');
	const check = indexCheck({files: [...partial, ...names, 'config.yml']});
	const scan = vi.spyOn(check, 'matches');
	source.checks.set('tools', check);
	const ranks = {exact: 0, name: 0};
	const page = n =>
		quickResults(source, 'config.yml', 'Files', n, ranks).groups.flatMap(group =>
			group.choices.map(item => item.label),
		);
	expect([...page(0), ...page(1), ...page(2), ...page(3)]).toEqual(['config.yml', ...names, ...partial]);
	expect(scan).toHaveBeenCalledTimes(4);
	source.checks.set('tools', indexCheck({files: partial}));
	expect(page(1)).toEqual(partial.slice(12, 24));
	source.checks.set('tools', check);
	expect(page(1)).toEqual([...names.slice(11), ...partial.slice(0, 7)]);
	source.checks.set('tools', indexCheck({files: ['config.yml.new']}));
	expect(page(1)).toEqual([]);
	source.checks.clear();
	expect(page(0)).toEqual([]);
});

it('ranks escaped and canonically equivalent exact filenames ahead of partial hits without changing the action', () => {
	const source = shortcuts();
	source.projects = ['tools'];
	for (const [name, term, visible] of [
		['Cafe\u0301.env', 'CAFÉ.ENV', 'Cafe\u0301.env'],
		['test\nname', 'test\\u{a}name', 'test\\u{a}name'],
		['data/My Config', 'DATA\\my config', 'data/My Config'],
	]) {
		source.checks.set('tools', indexCheck({files: [name + '.bak', 'nested/' + name, name]}));
		const result = quickResults(source, term, 'Files');
		expect(result.groups[0].choices.map(item => item.label)).toEqual([visible, 'nested/' + visible, visible + '.bak']);
		result.groups[0].choices[0].run();
		expect(source.open).toHaveBeenLastCalledWith('tools', visible);
	}
});

it('limits Needs review to active project checks and opens a fresh review filter on request', () => {
	const source = shortcuts();
	const pending = indexCheck({files: ['.env', 'other'], profile: 'Active', attention: 2});
	const scan = vi.spyOn(pending, 'matches');
	source.projects = ['a/checked', 'b/checked', 'unavailable', 'unknown', 'current'];
	source.pinned.add('a/checked');
	source.checks.set('a/checked', pending);
	source.checks.set('b/checked', pending);
	source.checks.set('unavailable', null);
	source.checks.set('current', indexCheck({files: ['.env'], attention: 0}));
	source.checks.set('old', pending);
	const result = quickResults(source, '', 'Needs review');
	expect(result.total).toBe(3);
	expect(result.groups[0].choices.map(item => item.label)).toEqual(['a/checked', 'b/checked', 'unavailable']);
	expect(result.groups[0].choices[0]).toMatchObject({glyph: 'pin', hint: '2 to review'});
	expect(result.groups[0].choices[2].hint).toBe('Unavailable');
	expect(quickResults(source, 'env', 'Needs review').total).toBe(0);
	const filtered = quickResults(source, 'CHECKED b\\', 'Needs review');
	expect(filtered.total).toBe(1);
	expect(scan).not.toHaveBeenCalled();
	expect(source.settings).not.toHaveBeenCalled();
	expect(source.reviewProject).not.toHaveBeenCalled();
	filtered.groups[0].choices[0].run();
	expect(source.reviewProject).toHaveBeenCalledWith('b/checked');
	expect(source.open).not.toHaveBeenCalled();
	source.checks.clear();
	expect(quickResults(source, '', 'Needs review').total).toBe(0);
});

it('pages projects that need review without duplicating the ordinary project results', () => {
	const source = shortcuts();
	source.projects = Array.from({length: 31}, (_, i) => 'tools/' + i);
	for (const id of source.projects) source.checks.set(id, null);
	expect(quickResults(source, 'tools', 'All').total).toBe(31);
	const first = quickResults(source, '', 'Needs review');
	const labels = Array.from({length: first.pages}, (_, page) =>
		quickResults(source, '', 'Needs review', page).groups.flatMap(group => group.choices.map(item => item.label)),
	).flat();
	expect(labels).toEqual(source.projects);
});

function libraryPairs() {
	const active = {
		name: 'Home',
		active: true,
		archived: false,
		projectCount: 1,
		worktreeRoot: '/work/home',
		libraryRoot: '/library/personal',
		vault: {id: 'active-id', member: 'home-id'},
	};
	return [
		active,
		{
			...active,
			name: 'Local',
			active: false,
			worktreeRoot: '/work/local',
			vault: {...active.vault, member: 'local-id'},
		},
		{
			...active,
			name: 'Old',
			active: false,
			archived: true,
			worktreeRoot: '/work/old',
			vault: {...active.vault, member: 'old-id'},
		},
		{
			...active,
			name: 'Team',
			active: false,
			worktreeRoot: '/work/client',
			libraryRoot: '/archive/clients',
			vault: undefined,
		},
	];
}

it('finds other workspace folders only in the Workspaces scope and keeps archive and active out of switching', () => {
	const source = shortcuts();
	source.workspaces = libraryPairs();
	const {groups, total} = quickResults(source, 'WORK\\CLIENT archive', 'Workspaces');
	expect(total).toBe(1);
	expect(groups[0].choices[0]).toMatchObject({label: 'Switch to Team', hint: '/work/client'});
	expect(quickResults(source, 'archive', 'All').total).toBe(0);
	expect(quickResults(source, 'archive', 'Workspaces').groups[0].choices[0].hint).toContain('/archive/clients');
	expect(quickResults(source, 'library\\personal', 'Workspaces').total).toBe(1);
	expect(quickResults(source, 'work/old', 'Workspaces').total).toBe(0);
	expect(quickResults(source, 'work/home', 'Workspaces').total).toBe(0);
	expect(source.switchWorkspace).not.toHaveBeenCalled();
	groups[0].choices[0].run();
	expect(source.switchWorkspace).toHaveBeenCalledWith('Team');
});

it('finds exact workspace names before partial names and searches storage and status without exposing identifiers', () => {
	const source = shortcuts();
	const [active, peer, archived, other] = libraryPairs();
	const copy = {...other, name: 'Local copy', worktreeRoot: '/copy', libraryRoot: '/backup'};
	source.workspaces = [active, copy, peer, archived, other];
	const index = workspaceIndex(source.workspaces);
	expect(index.matches('local', 'all')).toEqual([peer, copy]);
	expect(index.matches('encrypted', 'all')).toEqual([active, peer, archived]);
	expect(index.matches('archived encrypted', 'all')).toEqual([archived]);
	expect(index.matches('active', 'all')).toEqual([active]);
	expect(index.matches('clients plaintext', 'available')).toEqual([other]);
	expect(index.matches('', 'encrypted')).toEqual([active, peer, archived]);
	expect(index.matches('', 'plaintext')).toEqual([copy, other]);
	expect(index.matches('active-id', 'all')).toEqual([]);
	expect(index.matches('old-id', 'all')).toEqual([]);
	expect(quickResults(source, 'local', 'Workspaces').groups[0].choices[0].label).toBe('Switch to Local');
	expect(quickResults(source, 'local').groups[0].choices[0]).not.toHaveProperty('hint');
	expect(quickResults(source, 'local-id', 'Workspaces').total).toBe(0);
	expect(source.switchWorkspace).not.toHaveBeenCalled();
});

it('distinguishes exact workspace names with different spacing while keeping partial searches word-based', () => {
	const source = shortcuts();
	const [, peer, , other] = libraryPairs();
	const one = {...peer, name: 'Client A'};
	const two = {...other, name: 'Client  A'};
	const extra = {...other, name: 'A client copy'};
	for (const [target, other] of [
		[two, one],
		[one, two],
	]) {
		source.workspaces = [extra, other, target];
		const query = '  ' + target.name.toUpperCase() + '  ';
		const index = workspaceIndex(source.workspaces);
		expect(index.matches('a  clien', 'available')).toEqual([extra, other, target]);
		expect(index.matches(query, 'all')).toEqual([target, extra, other]);
		for (const scope of ['All', 'Workspaces']) {
			for (const term of [query, 'Switch to ' + target.name]) {
				const match = quickResults(source, term, scope).groups[0].choices[0];
				expect(match.label).toBe('Switch to ' + target.name);
				match.run();
				expect(source.switchWorkspace).toHaveBeenLastCalledWith(target.name);
			}
		}
	}
});

it('prefers the typed spacing when two profile commands differ only by spaces', () => {
	const source = shortcuts();
	const profile = name => ({label: 'Switch profile to ' + name, glyph: 'layers', run: vi.fn()});
	const target = profile('Client  A');
	source.actions = [profile('Client A'), target];
	for (const term of ['Client  A', 'switch profile to client  a'])
		expect(quickResults(source, term, 'Commands').groups[0].choices[0]).toBe(target);
	for (const choice of source.actions) expect(choice.run).not.toHaveBeenCalled();
});

it('keeps distinct spacing in directly entered project and saved file paths', () => {
	const source = shortcuts();
	const names = ['Client A', 'folder/Client  A', 'Client  A'];
	source.projects = [...names, 'tools'];
	source.checks.set('tools', indexCheck({files: names}));
	for (const scope of ['Projects', 'Files']) {
		const matches = quickResults(source, '.\\CLIENT  A', scope);
		expect(matches.groups[0].choices.map(item => item.label)).toEqual(['Client  A', 'folder/Client  A', 'Client A']);
	}
});

it('distinguishes linked worktrees by the exact encrypted library and keeps archive filtering independent of search', () => {
	const workspaces = libraryPairs();
	const index = workspaceIndex(workspaces);
	expect(index.matches('', 'all')).toEqual(workspaces);
	expect(index.matches('', 'available')).toEqual([workspaces[0], workspaces[1], workspaces[3]]);
	expect(index.matches('library/personal home', 'same')).toEqual([workspaces[0]]);
	expect(index.matches('local WORK\\', 'same')).toEqual([workspaces[1]]);
	expect(index.matches('OLD', 'archived')).toEqual([workspaces[2]]);
	expect(index.matches('', 'same')).toEqual(workspaces.slice(0, 3));
	expect(index.matches('client', 'same')).toEqual([]);
	expect(index.matches('client', 'all')).toEqual([workspaces[3]]);
});

it('never groups distinct roots, vaults or duplicate member IDs as linked worktrees', () => {
	const [active, peer] = libraryPairs();
	const others = [
		{...peer, name: 'Other path', libraryRoot: active.libraryRoot + '-copy'},
		{...peer, name: 'Other vault', vault: {...peer.vault, id: 'different'}},
		{...peer, name: 'Same ID', vault: {...active.vault}},
		{...peer, name: 'Plaintext', vault: undefined},
	];
	expect(workspaceIndex([active, ...others]).matches('', 'same')).toEqual([]);
	expect(workspaceIndex([peer, ...others]).matches('', 'same')).toEqual([]);
});
