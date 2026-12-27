import {expect, it} from 'vitest';
import {indexReceipt} from '../desktop/activity.ts';
import {searchTerms} from '../desktop/catalog.ts';

const receipt = {
	title: 'Refresh stored',
	project: 'Tools/Atlas',
	outcome: {
		status: 'completed',
		message: 'unindexed error',
		summary: {
			copied: ['nested/a.env', 'late/file.toml'],
			removed: ['retired/archived.env'],
			skipped: ['notes.md (tracked)'],
			notSelected: ['sandbox/Note\n2.txt', 'configs/Cafe\u0301.yaml'],
		},
	},
	messages: [{kind: 'message', level: 'warn', message: 'private warning'}],
};

it('combines heading and file terms within one result category, including a pasted checkout path', () => {
	const find = indexReceipt(receipt);
	expect(find(searchTerms('REFRESH tools\\ATLAS\\nested\\a.env'), 'copied')).toEqual({
		label: 'copied',
		file: 'nested/a.env',
	});
	expect(find(searchTerms('atlas archived.env'), 'pruned')).toEqual({label: 'pruned', file: 'retired/archived.env'});
	expect(find(searchTerms('notes'), 'skipped')).toEqual({label: 'skipped', file: 'notes.md (tracked)'});
	expect(find(searchTerms('sandbox\\note\\u{a}2.txt'), 'left out')).toEqual({
		label: 'left out',
		file: 'sandbox/Note\n2.txt',
	});
	expect(find(searchTerms('CAFÉ'), 'left out')).toEqual({label: 'left out', file: 'configs/Cafe\u0301.yaml'});
	expect(find(searchTerms('a.env'), 'left out')).toBeUndefined();
	expect(find(searchTerms('a.env archived.env'), '')).toBeUndefined();
	expect(find(searchTerms('nested toml'), 'copied')).toBeUndefined();
});

it('filters warnings by severity without using private messages or raw errors as search keys', () => {
	const find = indexReceipt(receipt);
	expect(find([], 'warnings')).toBeDefined();
	expect(find(['late'], 'warnings')).toEqual({label: 'copied', file: 'late/file.toml'});
	expect(find(searchTerms('private warning'), 'warnings')).toBeUndefined();
	expect(find(searchTerms('unindexed error'), '')).toBeUndefined();
	const setup = indexReceipt({title: 'Set up library', project: '', outcome: {status: 'completed'}, messages: []});
	expect(setup(searchTerms('set workspace'), '')).toBeDefined();
	expect(setup([], 'warnings')).toBeUndefined();
	expect(setup([], 'pruned')).toBeUndefined();
});

it('keeps large search indexes lazy and finds paths beyond the first visible page', () => {
	let reads = 0;
	const paths = Array.from({length: 250}, (_, i) => 'item/' + i);
	const watched = new Proxy(paths, {
		get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/u.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		},
	});
	const find = indexReceipt({...receipt, outcome: {summary: {copied: watched, skipped: [], removed: []}}});
	expect(find(['atlas'], 'copied')).toBeDefined();
	expect(find(['item'], 'skipped')).toBeUndefined();
	expect(reads).toBe(0);
	expect(find(['249'], '')).toEqual({label: 'copied', file: 'item/249'});
	const previous = reads;
	expect(find(['245'], 'copied')).toEqual({label: 'copied', file: 'item/245'});
	expect(reads - previous).toBeLessThanOrEqual(1);
});
