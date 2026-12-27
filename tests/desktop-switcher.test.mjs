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
	expect(quickResults(source, 'library\\personal', 'Workspaces').total).toBe(1);
	expect(quickResults(source, 'work/old', 'Workspaces').total).toBe(0);
	expect(quickResults(source, 'work/home', 'Workspaces').total).toBe(0);
	expect(source.switchWorkspace).not.toHaveBeenCalled();
	groups[0].choices[0].run();
	expect(source.switchWorkspace).toHaveBeenCalledWith('Team');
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
