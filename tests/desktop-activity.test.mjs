import {expect, it} from 'vitest';
import {indexReceipt, initialActivity} from '../desktop/activity.ts';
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
	expect(find(searchTerms('REFRESH tools\\ATLAS\\nested\\a.env'), 'copied')?.first).toEqual({
		label: 'copied',
		file: 'nested/a.env',
	});
	expect(find(searchTerms('atlas archived.env'), 'pruned')?.first).toEqual({
		label: 'pruned',
		file: 'retired/archived.env',
	});
	expect(find(searchTerms('notes'), 'skipped')?.first).toEqual({label: 'skipped', file: 'notes.md (tracked)'});
	expect(find(searchTerms('sandbox\\note\\u{a}2.txt'), 'left out')?.first).toEqual({
		label: 'left out',
		file: 'sandbox/Note\n2.txt',
	});
	expect(find(searchTerms('CAFÉ'), 'left out')?.first).toEqual({label: 'left out', file: 'configs/Cafe\u0301.yaml'});
	expect(find(searchTerms('a.env'), 'left out')).toBeUndefined();
	expect(find(searchTerms('a.env archived.env'), '')).toBeUndefined();
	expect(find(searchTerms('nested toml'), 'copied')).toBeUndefined();
});

it('filters warnings by severity without using private messages or raw errors as search keys', () => {
	const find = indexReceipt(receipt);
	expect(find([], 'warnings')).toBeDefined();
	expect(find(['late'], 'warnings')?.first).toEqual({label: 'copied', file: 'late/file.toml'});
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
	expect(find(['249'], '')?.first).toEqual({label: 'copied', file: 'item/249'});
	const previous = reads;
	expect(find(['245'], 'copied')?.first).toEqual({label: 'copied', file: 'item/245'});
	expect(reads - previous).toBeLessThanOrEqual(1);
});

it('counts just the paths that meet every term and the chosen result, even across groups', () => {
	const find = indexReceipt(receipt);
	const files = (query, result = '') => Object.fromEntries(find(searchTerms(query), result).groups);
	expect(files('Atlas .env')).toEqual({copied: ['nested/a.env'], pruned: ['retired/archived.env']});
	expect(files('.env', 'pruned')).toEqual({pruned: ['retired/archived.env']});
	expect(files('Refresh', 'changed')).toEqual({
		copied: ['nested/a.env', 'late/file.toml'],
		pruned: ['retired/archived.env'],
	});
	expect(find(searchTerms('notes.md'), 'changed')).toBeUndefined();
	expect(find([], 'changed').first).toBeUndefined();
	expect(files('atlas', 'skipped')).toEqual({skipped: ['notes.md (tracked)']});
	expect(files('refresh', 'left out')).toEqual({'left out': ['sandbox/Note\n2.txt', 'configs/Cafe\u0301.yaml']});
});

it('finds failed, warning and omitted results without treating ordinary cancellation or reserved metadata as issues', () => {
	const empty = {copied: [], removed: [], skipped: []};
	const review = (outcome, messages = []) => indexReceipt({...receipt, outcome, messages})([], 'review');
	expect(review({status: 'failed', message: 'private error'})).toBeDefined();
	expect(review({status: 'cancelled'})).toBeUndefined();
	expect(review({status: 'cancelled'}, receipt.messages)).toBeDefined();
	expect(review({status: 'completed', summary: {...empty, copied: ['file']}})).toBeUndefined();
	expect(review({status: 'completed', summary: {...empty, notSelected: ['file']}})).toBeDefined();
	expect(review({status: 'completed', summary: {...empty, skipped: ['file (tracked)']}})).toBeDefined();
	expect(review({status: 'completed', summary: {...empty, skipped: ['remote-repo.txt (reserved)']}})).toBeUndefined();
	expect(indexReceipt(receipt)(searchTerms('unindexed error'), 'review')).toBeUndefined();
	expect(indexReceipt(receipt)(searchTerms('private warning'), 'review')).toBeUndefined();
});

it('creates independent, empty session filters for a fresh visit', () => {
	const previous = initialActivity();
	previous.query = 'private path';
	previous.expanded = [1];
	expect(initialActivity()).toEqual({
		query: '',
		project: null,
		operation: '',
		result: '',
		filter: 'all',
		order: 'newest',
		expanded: [],
	});
});
