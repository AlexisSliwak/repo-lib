import {expect, it, vi} from 'vitest';
import {compareFiles, fileTerms, indexCheck, searchKey, searchTerms} from '../desktop/catalog.ts';
import {quickResults} from '../desktop/switcher.ts';

const checked = files => indexCheck({files, profile: 'Shared', profileKey: '', attention: 0, checkedAt: new Date()});
const project = 'Tools/Atlas';
function source() {
	return {
		projects: [project, 'unavailable', 'another', '.'],
		projectLabel: id => (id === '.' ? 'Root name' : id),
		checks: new Map([
			[project, checked(['dev/Local Config.yaml', 'env/test.toml', 'config.yaml', 'sandbox\nname'])],
			['unavailable', null],
			['another', checked(['other/Local Config.yaml'])],
		]),
		pinned: new Set([project]),
		workspaces: [
			{name: 'Personal', active: true, archived: false},
			{name: 'Client work', active: false, archived: false},
			{name: 'Old work', active: false, archived: true},
		],
		actions: [
			{label: 'Project library', glyph: 'library', run: vi.fn()},
			{label: 'Workspace details', hint: 'Preferences and appearance', glyph: 'settings', run: vi.fn()},
		],
		open: vi.fn(),
		switchWorkspace: vi.fn(),
		settings: vi.fn(query =>
			!query || query === 'appearance' ? [{label: 'Theme', glyph: 'settings', run: vi.fn()}] : [],
		),
	};
}

it('combines project and file terms and forwards only the relative file query', () => {
	const input = source();
	for (const [query, expected] of [
		['  CONFIG   atlas   local ', ['config', 'local']],
		['Tools\\ATLAS\\dev\\local', ['dev/local']],
		['.\\Tools\\Atlas\\Dev\\Local', ['dev/local']],
		['atlas/dev/ local', ['dev/', 'local']],
	]) {
		expect(fileTerms(searchKey(project), searchTerms(query))).toEqual(expected);
		const {total, groups} = quickResults(input, query);
		expect(total).toBe(1);
		expect(groups[0].choices[0]).toMatchObject({label: 'dev/Local Config.yaml', hint: project});
		groups[0].choices[0].run();
		expect(input.open).toHaveBeenLastCalledWith(project, 'dev/Local Config.yaml');
	}
	expect(quickResults(input, 'atlas dev test').total).toBe(0);
	expect(quickResults(input, 'atlas other').total).toBe(0);
	expect(quickResults(input, 'sandbox\\u{a}name').groups[0].choices[0].label).toBe('sandbox\\u{a}name');
});

it('scopes commands, settings and workspaces without touching file indexes or invoking hidden actions', () => {
	const input = source();
	const lookup = vi.spyOn(input.checks, 'get');
	const commands = quickResults(input, 'appearance workspace', 'Commands');
	expect(commands.groups[0].choices).toEqual([input.actions[1]]);
	expect(input.settings).not.toHaveBeenCalled();
	expect(input.actions[1].run).not.toHaveBeenCalled();
	const workspaces = quickResults(input, '', 'Workspaces');
	expect(workspaces.groups[0].choices.map(item => item.label)).toEqual(['Switch to Client work']);
	expect(input.switchWorkspace).not.toHaveBeenCalled();
	workspaces.groups[0].choices[0].run();
	expect(input.switchWorkspace).toHaveBeenCalledWith('Client work');
	expect(quickResults(input, 'Old work', 'Workspaces').total).toBe(0);
	expect(input.settings).not.toHaveBeenCalled();
	expect(quickResults(input, '  ', 'Settings').total).toBe(1);
	expect(input.settings).toHaveBeenCalledWith('');
	const settings = quickResults(input, '  APPEARANCE ', 'Settings');
	expect(input.settings).toHaveBeenCalledWith('appearance');
	expect(settings.groups.map(group => group.title)).toEqual(['Settings']);
	expect(settings.groups[0].choices[0].label).toBe('Theme');
	expect(lookup).not.toHaveBeenCalled();
	expect(quickResults(input, 'appearance').groups.map(group => group.title)).toEqual(['Commands', 'Settings']);
});

it('keeps an empty switcher light and shows eligible checked files only on demand', () => {
	const input = source();
	const lookup = vi.spyOn(input.checks, 'get');
	const blank = quickResults(input, '  ');
	expect(blank.groups.map(group => group.title)).toEqual(['Commands', 'Projects', 'Workspaces']);
	expect(blank.groups[1].choices[0]).toMatchObject({label: project, glyph: 'pin'});
	const root = quickResults(input, 'NAME root', 'Projects');
	root.groups[0].choices[0].run();
	expect(input.open).toHaveBeenCalledWith('.', '');
	expect(lookup).not.toHaveBeenCalled();
	expect(input.settings).not.toHaveBeenCalled();
	expect(quickResults(input, '', 'Files').total).toBe(5);
	expect(quickResults(input, 'atlas', 'Files').total).toBe(4);
	expect(quickResults(input, 'atlas').groups.map(group => group.title)).toEqual(['Projects']);
	expect(quickResults(input, 'unavailable', 'Files').total).toBe(0);
	input.checks.clear();
	expect(quickResults(input, 'config').total).toBe(0);
});

it('keeps later hits reachable without overwhelming the first page or dropping command results', () => {
	const input = source();
	input.projects = Array.from({length: 53}, (_, i) => 'lib/project-' + i);
	input.checks = new Map(input.projects.map(id => [id, checked(['lib/config.yaml', 'lib/config.local.yaml'])]));
	const first = quickResults(input, 'lib');
	expect(first.groups.map(group => [group.title, group.total])).toEqual([
		['Projects', 53],
		['Files in checked projects', 106],
		['Commands', 1],
	]);
	expect(first.total).toBe(160);
	expect(first.groups[0].choices.length).toBeLessThan(input.projects.length);
	const pages = Array.from({length: first.pages}, (_, i) => quickResults(input, 'lib', 'All', i));
	const choices = pages.flatMap(page => page.groups.flatMap(group => group.choices));
	expect(choices).toHaveLength(first.total);
	expect(new Set(choices.map(choice => [choice.label, choice.hint].join('\n'))).size).toBe(first.total);
	choices.at(-1).run();
	expect(input.open).toHaveBeenCalledWith('lib/project-52', 'lib/config.local.yaml');
});

it('pages the unfiltered file scope across empty and unavailable projects without scanning names', () => {
	const input = source();
	const first = checked(Array.from({length: 15}, (_, i) => 'first-' + i));
	const last = checked(Array.from({length: 12}, (_, i) => 'last-' + i));
	input.checks = new Map([
		[project, first],
		['unavailable', null],
		['another', checked([])],
		['.', last],
	]);
	const scan = vi.spyOn(first, 'matches');
	const page = quickResults(input, '', 'Files', 1);
	expect(page.total).toBe(27);
	expect(page.groups[0].choices.slice(0, 4).map(item => item.label)).toEqual([
		'first-12',
		'first-13',
		'first-14',
		'last-0',
	]);
	expect(quickResults(input, '', 'Files', 2).groups[0].choices.map(item => item.label)).toEqual([
		'last-9',
		'last-10',
		'last-11',
	]);
	expect(scan).not.toHaveBeenCalled();
});

it('sorts actual library bytes with zero before nonzero, unavailable last, and natural path ties', () => {
	const rows = [
		{file: 'file-11', condition: 'same', storedBytes: 15},
		{file: 'blocked', condition: 'blocked'},
		{file: 'file-2', condition: 'different', storedBytes: 15, localBytes: 300},
		{file: 'empty', condition: 'missing', storedBytes: 0},
		{file: 'tracked', condition: 'tracked'},
		{file: 'large', condition: 'unchecked', storedBytes: 2 ** 34},
	];
	const order = sort => rows.toSorted((a, b) => compareFiles(a, b, sort)).map(row => row.file);
	expect(order('largest')).toEqual(['large', 'file-2', 'file-11', 'empty', 'blocked', 'tracked']);
	expect(order('smallest')).toEqual(['empty', 'file-2', 'file-11', 'large', 'blocked', 'tracked']);
	expect(order('status')).toEqual(['file-2', 'empty', 'tracked', 'blocked', 'large', 'file-11']);
	expect(order('name')).toEqual(['blocked', 'empty', 'file-2', 'file-11', 'large', 'tracked']);
});
