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

/** Compare complete lines, including terminators. Bound the matrix independently of file size. */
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
	const height = endLeft - first;
	const width = endRight - first;
	if ((height + 1) * (width + 1) > 2_500_000 || height + width > 4_000) return null;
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
	const lines: DiffLine[] = [];
	let old = Math.max(0, first - 3);
	let next = old;
	const context = () => lines.push({kind: 'context', text: left[old]!, oldNumber: ++old, newNumber: ++next});
	while (old < first) context();
	let added = 0;
	let removed = 0;
	while (old < endLeft || next < endRight) {
		const at = (old - first) * stride + next - first;
		if (old < endLeft && next < endRight && left[old] === right[next]) context();
		else if (old < endLeft && (next === endRight || matrix[at + stride]! >= matrix[at + 1]!)) {
			lines.push({kind: 'remove', text: left[old]!, oldNumber: ++old});
			removed++;
		} else {
			lines.push({kind: 'add', text: right[next]!, newNumber: ++next});
			added++;
		}
	}
	while (old < Math.min(left.length, endLeft + 3)) context();
	const ranges: {start: number; end: number}[] = [];
	for (const [index, line] of lines.entries()) {
		if (line.kind === 'context') continue;
		const start = Math.max(0, index - 3);
		const end = Math.min(lines.length, index + 4);
		const previous = ranges.at(-1);
		if (previous && previous.end >= start) previous.end = end;
		else ranges.push({start, end});
	}
	const hunks = ranges.map(({start, end}) => {
		const rows = lines.slice(start, end);
		const oldCount = rows.filter(row => row.oldNumber !== undefined);
		const newCount = rows.filter(row => row.newNumber !== undefined);
		const header = `@@ -${oldCount[0]?.oldNumber ?? 0},${oldCount.length} +${newCount[0]?.newNumber ?? 0},${newCount.length} @@`;
		return {header, lines: rows};
	});
	const endings = new Set(lines.map(line => /(?:\r\n|\n|\r)$/u.exec(line.text)?.[0]).filter(Boolean));
	return {added, removed, hunks, showEndings: endings.size > 1};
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
