import assert from 'node:assert/strict';

export async function checkTransferReview({run}) {
	const result = await run(String.raw`(async () => {
		const {transferReview} = await import('./transfer-review.js');
		const files = Array.from({length: 50}, (_, i) => ({
			project: 'app', file: i === 49 ? 'nested/' + 'x'.repeat(200) + '.env' : 'config/' + i, scope: 'Shared', size: '0 B'
		}));
		files.push(
			{project: 'tools/Atlas', file: '.config/.env', scope: 'Shared', size: '1 B'},
			{project: 'tools/Atlas', file: '.config/.env', scope: 'Archived profile “Dev”', size: '2 KiB'},
			{project: 'x\ny', file: '<b>\u202e', scope: 'A\tB', size: '3 B'}
		);
		const panel = transferReview({files: Object.freeze(files)});
		const dialog = document.createElement('dialog');
		const body = document.createElement('div');
		body.className = 'dialog-body';
		const prompt = document.createElement('p');
		prompt.className = 'prompt-title';
		prompt.textContent = 'Project and restore address\n'.repeat(100);
		body.append(prompt, panel);
		dialog.append(body);
		document.body.append(dialog);
		try {
			dialog.showModal();
			const find = selector => panel.querySelector(selector);
			const paths = () => Array.from(panel.querySelectorAll('li code'), el => el.textContent);
			const initial = [panel.open, find('summary').textContent, paths().length];
			const opened = new Promise(resolve => panel.addEventListener('toggle', resolve, {once: true}));
			find('summary').scrollIntoView({block: 'end'});
			find('summary').click();
			await opened;
			const filter = find('input[type=search]');
			const visible = filter.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 1;
			const list = find('ul');
			const bounded = list.scrollHeight > list.clientHeight && list.scrollWidth <= list.clientWidth + 1;
			const input = value => {
				filter.focus();
				filter.value = value;
				filter.dispatchEvent(new Event('input'));
			};
			const key = key => filter.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
			const first = [paths().length, find('.pager button').disabled];
			find('.pager button:last-child').click();
			const second = [paths(), document.activeElement === list, find('.pager button:last-child').disabled];
			const escaped = [find('li:last-child .transfer-owner').textContent, !!find('b')];
			input('DEV .env TOOLS\\atlas\\.config');
			const filtered = [paths(), find('.transfer-owner').textContent, find('.transfer-size').textContent, !!find('.pager button')];
			input('app .config/.env');
			const empty = [paths(), find('[role=status]').textContent];
			const cleared = [key('Escape'), filter.value, paths().length, dialog.open];
			key('ArrowDown');
			return {initial, visible, bounded, first, second, escaped, filtered, empty, cleared,
				focused: document.activeElement === list,
				hint: find('.transfer-hint').textContent,
				selection: !!find('input:not([type=search]),select,[role=checkbox]'),
				zero: transferReview({files: []}).textContent};
		} finally {
			dialog.close();
			dialog.remove();
		}
	})()`);
	assert.deepEqual(result.initial, [false, 'Included files (53)', 0]);
	assert.ok(result.visible, 'Expanding the list should reveal the filter below a long confirmation');
	assert.ok(result.bounded, 'Long paths should wrap inside a vertically scrollable list');
	assert.deepEqual(result.first, [50, true]);
	assert.deepEqual(result.second, [['.config/.env', '.config/.env', '<b>\\u{202e}'], true, true]);
	assert.deepEqual(result.escaped, ['x\\u{a}y · A\\u{9}B', false]);
	assert.deepEqual(result.filtered, [['.config/.env'], 'tools/Atlas · Archived profile “Dev”', '2 KiB', false]);
	assert.deepEqual(result.empty, [[], 'No matching files.']);
	assert.deepEqual(result.cleared, [false, '', 50, true]);
	assert.equal(result.focused, true);
	assert.equal(result.selection, false);
	assert.match(result.hint, /All files stay in the transfer/);
	assert.match(result.zero, /No saved files/);
}
