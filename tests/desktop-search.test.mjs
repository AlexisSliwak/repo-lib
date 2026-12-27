import {expect, it} from 'vitest';
import {
	compareFiles,
	fileSearchKey,
	hasListFilters,
	indexCheck,
	indexFolders,
	initialPage,
	searchTerms,
} from '../desktop/catalog.ts';

it('keeps each filename intact across search blocks, escapes control characters and matches all terms on one file', () => {
	const files = Array.from({length: 127}, (_, i) => 'nested/file-' + i);
	files.push('one/alpha', 'two/bravo', 'three/Ünicode\nname', 'four/alpha-bravo');
	const build = names => indexCheck({files: names, profile: 'Shared', attention: 0, checkedAt: new Date()});
	const index = build(files);
	expect([...index.matches(['alpha'])]).toEqual(['one/alpha', 'four/alpha-bravo']);
	expect([...index.matches(['alpha', 'bravo'])]).toEqual(['four/alpha-bravo']);
	expect([...index.matches(['ünicode', '\\u{a}name'])]).toEqual(['three/Ünicode\nname']);
	expect([...build(['elsewhere/bravo']).matches(['alpha'])]).toEqual([]);
	expect([...build([]).matches(['alpha'])]).toEqual([]);
	expect(indexCheck(null)).toBeNull();
});

it('accepts pasted Windows paths and equivalent Unicode while preserving the original filename', () => {
	const files = ['folder/Dev 2/Cafe\u0301.toml', 'Config/A.env', 'Config/B.env'];
	const index = indexCheck({files, profile: 'Shared', attention: 0, checkedAt: new Date()});
	expect([...index.matches(['CAFÉ', 'Folder\\Dev'])]).toEqual([files[0]]);
	expect([...index.matches(['config/', 'B.env'])]).toEqual([files[2]]);
	expect([...index.matches(['a.env', 'b.env'])]).toEqual([]);
	expect([...index.matches([])]).toEqual(files);
	expect([...index.matches(['config'])]).toEqual(files.slice(1));
});

it('separates filename and folder words without changing full-path search or interpreting literal punctuation', () => {
	const path = 'archive/dev 2/Cafe\u0301.env';
	const matches = (mode, text) => searchTerms(text).every(term => fileSearchKey(path, mode).includes(term));
	expect(matches('all', '.\\ARCHIVE\\DEV  CAFÉ')).toBe(true);
	expect(matches('filename', 'ENV café')).toBe(true);
	expect(matches('filename', 'dev')).toBe(false);
	expect(matches('folder', '2 ARCHIVE\\dev\\')).toBe(false);
	expect(matches('folder', 'ARCHIVE\\dev 2/')).toBe(true);
	expect(matches('folder', 'env')).toBe(false);
	expect(fileSearchKey('.env', 'folder')).toBe('');
	expect(fileSearchKey('data/name:report\n.txt', 'filename')).toBe('name:report\\u{a}.txt');
});

it('counts only immediate folder branches, preserving exact spelling, path boundaries and natural order', () => {
	const files = [
		'readme',
		'other/root/data',
		'root/file',
		'root/Config/one',
		'root/config/two/sub',
		'root/config/three',
		'root/team10/one.txt',
		'root/team2/one.txt',
		'root/team2/child/two.txt',
		'root-extra/hidden',
		'root/zero\u200bwidth/three',
	];
	const top = indexFolders('')(files);
	expect(top.names).toEqual(['other', 'root', 'root-extra']);
	expect(top.counts).toEqual(
		new Map([
			['other', 1],
			['root', 8],
			['root-extra', 1],
		]),
	);
	const children = indexFolders('root/');
	const branches = children(files);
	expect(branches.counts).toEqual(
		new Map([
			['Config', 1],
			['config', 2],
			['team2', 2],
			['team10', 1],
			['zero\u200bwidth', 1],
		]),
	);
	expect(branches.names.filter(name => name.includes('team'))).toEqual(['team2', 'team10']);
	expect(children(['root/team2/one.txt'])).toEqual({names: ['team2'], counts: new Map([['team2', 1]])});
	expect(children([]).names).toEqual([]);
	expect(children(files)).toEqual(branches);
	expect(children(['root/a/file', 'root/team2/new']).names).toEqual(['a', 'team2']);
	expect(indexFolders('root/team2/')(files).counts).toEqual(new Map([['child', 1]]));
	expect(indexFolders('root/team10/')(files).names).toEqual([]);
	expect(indexFolders('missing/')(files).names).toEqual([]);
});

it('sorts repeated filenames together with natural full paths as ties and keeps the original paths intact', () => {
	const rows = ['folder-11/alpha', 'folder-1/file-10', 'folder-2/alpha', 'file-2'].map(file => ({file}));
	const sorted = rows.toSorted((a, b) => compareFiles(a, b, 'filename'));
	expect(sorted.map(row => row.file)).toEqual(['folder-2/alpha', 'folder-11/alpha', 'file-2', 'folder-1/file-10']);
	expect(rows[0].file).toBe('folder-11/alpha');
});

it('distinguishes window-only filters from pagination and sort order', () => {
	const page = {...initialPage(), page: 3, descending: true, sort: 'filename'};
	expect(hasListFilters(page)).toBe(false);
	for (const filter of [{query: 'dev'}, {scope: 'profile'}, {filter: 'linked'}, {folder: 'dev/'}, {searchIn: 'files'}])
		expect(hasListFilters({...page, ...filter})).toBe(true);
});
