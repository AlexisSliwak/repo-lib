import type {DiffLine} from '../src/core/diff.js';

// Nearby edits share a hunk when their context overlaps. A replacement is one stop in either layout.
export function changeStarts(lines: DiffLine[]) {
	return lines.filter((line, index) => line.kind !== 'context' && (!index || lines[index - 1]!.kind === 'context'));
}

// Index only displayed text, once per logical line. A long line can have thousands
// of hits, so store offsets and let the viewer mark just the current one.
export function findDiffMatches(lines: readonly string[], query: string) {
	const rows: {line: number; first: number; offsets: number[]}[] = [];
	let count = 0;
	if (query) {
		// Escaped literal matching keeps offsets in the original text even when lowercasing would change its length.
		const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu');
		for (const [line, text] of lines.entries()) {
			const offsets: number[] = [];
			while (pattern.test(text)) offsets.push(pattern.lastIndex - query.length);
			if (offsets.length) rows.push({line, first: count, offsets});
			count += offsets.length;
		}
	}
	return {
		count,
		at(index: number) {
			if (!Number.isInteger(index) || index < 0 || index >= count) return;
			const row = rows.findLast(item => item.first <= index)!;
			return {line: row.line, offset: row.offsets[index - row.first]!};
		},
	};
}

export function splitRows(lines: DiffLine[]): {left?: DiffLine; right?: DiffLine}[] {
	const result: {left?: DiffLine; right?: DiffLine}[] = [];
	for (let i = 0; i < lines.length;) {
		const line = lines[i]!;
		if (line.kind === 'context') {
			result.push({left: line, right: line});
			i++;
			continue;
		}
		const left: DiffLine[] = [];
		const right: DiffLine[] = [];
		while (i < lines.length && lines[i]!.kind !== 'context') {
			const edit = lines[i++]!;
			(edit.kind === 'remove' ? left : right).push(edit);
		}
		for (let j = 0; j < Math.max(left.length, right.length); j++) {
			const row: {left?: DiffLine; right?: DiffLine} = {};
			if (j < left.length) row.left = left[j]!;
			if (j < right.length) row.right = right[j]!;
			result.push(row);
		}
	}
	return result;
}
