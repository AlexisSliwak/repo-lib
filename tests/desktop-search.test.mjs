import {expect, it} from 'vitest';
import {indexCheck} from '../desktop/catalog.ts';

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
