import {expect, it} from 'vitest';
import {diffText, splitRows} from '../desktop/diff.js';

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
