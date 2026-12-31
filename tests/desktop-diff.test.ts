import {expect, it} from 'vitest';
import {diffText} from '../src/core/diff.js';
import {changeStarts, findDiffMatches, splitRows} from '../desktop/diff.js';

it('aligns replacements, insertions, deletions and repeated lines with their destination line numbers', () => {
	const diff = diffText('start\nrepeat\nold\nrepeat\n', 'start\nrepeat\nnew\nextra\nrepeat\n')!;
	expect([diff.added, diff.removed]).toEqual([2, 1]);
	const hunk = diff.hunks[0]!;
	expect(hunk.header).toBe('@@ -1,4 +1,5 @@');
	expect(splitRows(hunk.lines).map(({left, right}) => [left?.oldNumber, right?.newNumber])).toEqual([
		[1, 1],
		[2, 2],
		[3, 3],
		[undefined, 4],
		[4, 5],
	]);
	for (const [before, after] of [
		['', 'a\n'],
		['a\n', ''],
		['x', 'x\n'],
		['x\r', 'x\n'],
		['\uFEFFx', 'x'],
		['', ''],
	]) {
		const result = diffText(before!, after!)!;
		const lines = result.hunks.flatMap(h => h.lines);
		expect(
			lines
				.filter(l => l.kind !== 'add')
				.map(l => l.text)
				.join(''),
		).toBe(before);
		expect(
			lines
				.filter(l => l.kind !== 'remove')
				.map(l => l.text)
				.join(''),
		).toBe(after);
	}
	expect(diffText('a\r\n', 'a\n')?.showEndings).toBe(true);
});

it('includes three lines of context, preserving offsets across distant hunks', () => {
	const before = Array.from({length: 24}, (_, i) => `line ${i + 1}\n`);
	const after = [...before];
	after[4] = 'change A\n';
	after[19] = 'change B\n';
	const result = diffText(before.join(''), after.join(''))!;
	expect(result.hunks.map(h => h.header)).toEqual(['@@ -2,7 +2,7 @@', '@@ -17,7 +17,7 @@']);
	expect(result.hunks.flatMap(h => h.lines).some(l => l.text === 'line 12\n')).toBe(false);
});

it('limits expensive comparisons and still shows small changes after a large common prefix', () => {
	expect(diffText('a\n'.repeat(1900), 'b\n'.repeat(1900))).toBeNull();
	expect(diffText('', 'a\n'.repeat(4500))).toBeNull();
	const prefix = 'a\n'.repeat(8000);
	expect(diffText(prefix + 'old', prefix + 'new')?.hunks[0]?.header).toBe('@@ -7998,4 +7998,4 @@');
});

it('shows distant edits in a long settings file without including the unchanged middle', () => {
	const before = Array.from({length: 8000}, (_, i) => `setting-${i}=original\n`);
	const after = [...before];
	after[1] = 'setting-1=other\n';
	after[7990] = 'setting-7990=other\r\n';
	const result = diffText(before.join(''), after.join(''));
	expect(result).toMatchObject({added: 2, removed: 2, showEndings: true});
	expect(result?.hunks.map(hunk => hunk.header)).toEqual(['@@ -1,5 +1,5 @@', '@@ -7988,7 +7988,7 @@']);
	expect(result?.hunks.flatMap(hunk => hunk.lines.filter(line => line.kind === 'add').map(line => line.text))).toEqual([
		after[1],
		after[7990],
	]);
});

it('keeps exact line numbers when insertions and removals straddle thousands of repeated lines', () => {
	const middle = 'same\n'.repeat(8192);
	const before = 'drop\n' + middle + 'after\n';
	const after = middle + 'extra\n' + 'after\n';
	const diff = diffText(before, after);
	expect(diff?.hunks.map(hunk => hunk.header)).toEqual(['@@ -1,4 +1,3 @@', '@@ -8191,4 +8190,5 @@']);
	expect(diff?.hunks.flatMap(hunk => hunk.lines.filter(line => line.kind !== 'context'))).toEqual([
		{oldNumber: 1, text: 'drop\n', kind: 'remove'},
		{newNumber: 8193, text: 'extra\n', kind: 'add'},
	]);
	expect(diffText(after, before)?.hunks.map(hunk => hunk.header)).toEqual(['@@ -1,3 +1,4 @@', '@@ -8190,5 +8191,4 @@']);
});

it('handles six-digit positions and declines a dense change without returning a partial preview', () => {
	const middle = '\n'.repeat(240_000);
	const diff = diffText('a\n' + middle + 'x', 'b\n' + middle + 'y');
	expect(diff).toMatchObject({added: 2, removed: 2});
	expect(diff?.hunks.map(hunk => hunk.header)).toEqual(['@@ -1,4 +1,4 @@', '@@ -239999,4 +239999,4 @@']);
	expect(diffText('a\n'.repeat(100) + middle + 'x', 'b\n'.repeat(100) + middle + 'y')).toBeNull();
});

it('joins touching context ranges but separates them once a line can be omitted', () => {
	for (const gap of [6, 7]) {
		const middle = 'same\n'.repeat(gap);
		const diff = diffText('first\n' + middle + 'last', 'one\n' + middle + 'two');
		expect(diff?.hunks).toHaveLength(gap === 6 ? 1 : 2);
		expect(diff?.hunks.flatMap(hunk => hunk.lines).filter(line => line.kind === 'context')).toHaveLength(6);
	}
});

it('navigates each contiguous edit once even when several edits share a hunk', () => {
	const before = 'old\nold second\nkeep\ndrop\nunchanged\nend\n';
	const after = 'new\nkeep\nunchanged\nextra\nextra second\nend\n';
	for (const [left, right] of [
		[before, after],
		[after, before],
	] as const) {
		const diff = diffText(left, right)!;
		expect(diff.hunks).toHaveLength(1);
		const lines = diff.hunks[0]!.lines;
		const stops = changeStarts(lines);
		expect(stops.map(line => line.text)).toEqual(
			left === before ? ['old\n', 'drop\n', 'extra\n'] : ['new\n', 'drop\n', 'extra\n'],
		);
		const splitStops = splitRows(lines).flatMap((row, index) =>
			stops.some(line => row.left === line || row.right === line) ? [index] : [],
		);
		expect(splitStops).toEqual([0, 3, 5]);
	}
	expect(changeStarts([])).toEqual([]);
	expect(changeStarts([{kind: 'context', text: 'same'}])).toEqual([]);
});

it('finds literal, case-insensitive occurrences in displayed text without changing character offsets', () => {
	const lines = ['İ🙂[a].*', '[A].*[a].*', 'untouched', '  '];
	const found = findDiffMatches(lines, '[A].*');
	expect(found.count).toBe(3);
	expect(found.at(0)).toEqual({line: 0, offset: 3});
	expect(found.at(1)).toEqual({line: 1, offset: 0});
	expect(found.at(2)).toEqual({line: 1, offset: 5});
	expect(found.at(-1)).toBeUndefined();
	expect(found.at(Number.NaN)).toBeUndefined();
	expect(found.at(1.5)).toBeUndefined();
	expect(found.at(3)).toBeUndefined();
	expect(findDiffMatches(lines, '  ').at(0)).toEqual({line: 3, offset: 0});
	expect(findDiffMatches(lines, '.*[').count).toBe(1);
	expect(findDiffMatches(lines, '.*untouched').count).toBe(0);
	expect(findDiffMatches(lines, '').count).toBe(0);
	expect(findDiffMatches([], 'a').at(0)).toBeUndefined();
});

it('finds the last occurrence in a long wrapped line without producing a partial count', () => {
	const found = findDiffMatches(['a'.repeat(262_143), 'a'], 'aa');
	expect(found.count).toBe(131_071);
	expect(found.at(found.count - 1)).toEqual({line: 0, offset: 262_140});
});
