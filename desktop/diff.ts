export interface DiffLine {
	kind: 'context' | 'add' | 'remove';
	text: string;
	oldNumber?: number;
	newNumber?: number;
}
export interface Hunk {
	header: string;
	lines: DiffLine[];
}
export interface TextDiff {
	hunks: Hunk[];
	added: number;
	removed: number;
	showEndings: boolean;
}

function linesOf(text: string) {
	return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
}

type Edit = 'add' | 'remove';
const comparisonBudget = 2_500_000;

// For distant changes, a bounded Myers search avoids allocating a full matrix.
// Keep only the furthest reach on each diagonal. A path records edits, never the equal lines between them.
function sparseEdits(left: string[], right: string[], first: number, endLeft: number, endRight: number) {
	const maxEdits = 128;
	if (Math.abs(endLeft - endRight) > maxEdits) return null;
	type Path = {old: number; edits: Edit[]};
	let paths = new Map<number, Path>([[0, {old: first, edits: []}]]);
	let remaining = comparisonBudget;
	for (let distance = 1; distance <= maxEdits; distance++) {
		const extended = new Map<number, Path>();
		for (const [diagonal, path] of paths) {
			for (const edit of ['remove', 'add'] as const) {
				let old = path.old + Number(edit === 'remove');
				let next = path.old - diagonal + Number(edit === 'add');
				const offset = old - next;
				if (old > endLeft || next > endRight || (extended.get(offset)?.old ?? -1) >= old) continue;
				while (old < endLeft && next < endRight) {
					if (--remaining < 0) return null;
					if (left[old] !== right[next]) break;
					old++;
					next++;
				}
				const edits = [...path.edits, edit];
				if (old === endLeft && next === endRight) return edits;
				extended.set(offset, {old, edits});
			}
		}
		paths = extended;
	}
	return null;
}

function editScript(left: string[], right: string[], first: number, endLeft: number, endRight: number) {
	const height = endLeft - first;
	const width = endRight - first;
	if ((height + 1) * (width + 1) > comparisonBudget || height + width > 4_000)
		return sparseEdits(left, right, first, endLeft, endRight);
	const stride = width + 1;
	const matrix = new Uint16Array((height + 1) * stride);
	for (let i = height - 1; i >= 0; i--) {
		for (let j = width - 1; j >= 0; j--) {
			const at = i * stride + j;
			matrix[at] =
				left[first + i] === right[first + j]
					? 1 + matrix[at + stride + 1]!
					: Math.max(matrix[at + stride]!, matrix[at + 1]!);
		}
	}
	const edits: Edit[] = [];
	let old = first;
	let next = first;
	while (old < endLeft || next < endRight) {
		const at = (old - first) * stride + next - first;
		if (old < endLeft && next < endRight && left[old] === right[next]) {
			old++;
			next++;
		} else if (old < endLeft && (next === endRight || matrix[at + stride]! >= matrix[at + 1]!)) {
			edits.push('remove');
			old++;
		} else {
			edits.push('add');
			next++;
		}
	}
	return edits;
}

/** Compare complete lines, including terminators. Bound the work independently of file size. */
export function diffText(before: string, after: string): TextDiff | null {
	const left = linesOf(before);
	const right = linesOf(after);
	let first = 0;
	while (first < left.length && first < right.length && left[first] === right[first]) first++;
	let endLeft = left.length;
	let endRight = right.length;
	while (endLeft > first && endRight > first && left[endLeft - 1] === right[endRight - 1]) {
		endLeft--;
		endRight--;
	}
	const edits = editScript(left, right, first, endLeft, endRight);
	if (!edits) return null;
	const groups: DiffLine[][] = [];
	let lines: DiffLine[] = [];
	let old = Math.max(0, first - 3);
	let next = old;
	const context = (length: number) => {
		for (let i = 0; i < length; i++)
			lines.push({kind: 'context', text: left[old]!, oldNumber: ++old, newNumber: ++next});
	};
	context(first - old);
	let added = 0;
	let removed = 0;
	for (const edit of edits) {
		let run = 0;
		while (old + run < endLeft && next + run < endRight && left[old + run] === right[next + run]) run++;
		// Avoid building rows for the unchanged middle of a long file.
		if (run > 6) {
			context(3);
			groups.push(lines);
			lines = [];
			old += run - 6;
			next += run - 6;
			run = 3;
		}
		context(run);
		if (edit === 'remove') {
			lines.push({kind: 'remove', text: left[old]!, oldNumber: ++old});
			removed++;
		} else {
			lines.push({kind: 'add', text: right[next]!, newNumber: ++next});
			added++;
		}
	}
	if (edits.length) {
		context(Math.min(3, left.length - endLeft));
		groups.push(lines);
	}
	const hunks = groups.map(rows => {
		const oldCount = rows.filter(row => row.oldNumber !== undefined);
		const newCount = rows.filter(row => row.newNumber !== undefined);
		const header = `@@ -${oldCount[0]?.oldNumber ?? 0},${oldCount.length} +${newCount[0]?.newNumber ?? 0},${newCount.length} @@`;
		return {header, lines: rows};
	});
	const endings = new Set(
		groups.flatMap(rows => rows.map(line => /(?:\r\n|\n|\r)$/u.exec(line.text)?.[0])).filter(Boolean),
	);
	return {added, removed, hunks, showEndings: endings.size > 1};
}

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
