import {diffText} from '../core/diff.js';
import type {ReviewContents, WorkflowUi} from '../core/workflows.js';
import {terminalText} from './message-style.js';

export function showDiff(ui: WorkflowUi, contents: ReviewContents | undefined) {
	if (!contents) return ui.success('The saved file and checkout match.');
	if (contents.kind === 'large') return ui.warn('The file exceeds the 256 KiB preview limit.');
	if (contents.kind !== 'text') return ui.warn('Binary file. Private contents are hidden.');
	const diff = diffText(contents.before, contents.after);
	if (!diff) return ui.warn('Too many differences for a bounded line comparison.');
	if (!diff.hunks.length)
		return ui.info(
			contents.beforeBytes === null
				? 'The library contains an empty file missing from the checkout.'
				: 'No text changes.',
		);
	const output = [contents.beforeBytes === null ? '--- Missing from checkout' : '--- Checkout', '+++ Saved copy'];
	const prefix = {add: '+', remove: '-', context: ' '};
	for (const hunk of diff.hunks) {
		output.push(hunk.header);
		for (const line of hunk.lines) {
			const end = line.text.match(/(?:\r\n|\r|\n)$/u)?.[0] ?? '';
			const text = terminalText(line.text.slice(0, line.text.length - end.length));
			const suffix = !end
				? ' [No final newline]'
				: !diff.showEndings
					? ''
					: end === '\r\n'
						? ' [CRLF]'
						: end === '\n'
							? ' [LF]'
							: ' [CR]';
			output.push(prefix[line.kind] + text + suffix);
		}
	}
	if (output.length > 500 || output.join('\n').length > 32768)
		return ui.warn('This diff is too long for a terminal preview. Compare the file in the desktop app.');
	ui.info(output.join('\n'));
}
