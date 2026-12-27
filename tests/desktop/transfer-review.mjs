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
			const browse = key => list.dispatchEvent(new KeyboardEvent('keydown', {
				key, bubbles:true, cancelable:true, ctrlKey:key !== 'Escape'
			}));
			const page = [browse('PageDown'), paths().length, browse('PageDown'), paths().length,
				browse('PageUp'), paths().length, browse('Escape'), document.activeElement === filter];
			input('.env');
			find('li:nth-child(2) .transfer-project').click();
			const project = [paths(), find('.transfer-active button').textContent, document.activeElement === filter];
			find('li:nth-child(2) .transfer-scope').click();
			const scoped = [paths(), find('.transfer-size').textContent, find('.transfer-active').childElementCount];
			input('not-a-match');
			const emptyScoped = [paths(), find('.transfer-active').childElementCount, find('summary').textContent];
			key('Escape');
			find('.transfer-active button:last-child').click();
			const projectAgain = [paths().length, find('.transfer-active').childElementCount, filter.value];
			input('Dev');
			find('.transfer-stats button').click();
			const reset = [paths().length, find('.transfer-active').childElementCount, filter.value, document.activeElement === filter];
			key('ArrowDown');
			return {initial, visible, bounded, first, second, escaped, filtered, empty, cleared, page,
				project, scoped, emptyScoped, projectAgain, reset,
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
	assert.deepEqual(result.page, [false, 3, false, 3, false, 50, false, true]);
	assert.deepEqual(result.project, [['.config/.env', '.config/.env'], 'Project · tools/Atlas', true]);
	assert.deepEqual(result.scoped, [['.config/.env'], '2 KiB', 2]);
	assert.deepEqual(result.emptyScoped, [[], 2, 'Included files (53)']);
	assert.deepEqual(result.projectAgain, [2, 1, '']);
	assert.deepEqual(result.reset, [50, 0, '', true]);
	assert.equal(result.focused, true);
	assert.equal(result.selection, false);
	assert.match(result.hint, /All files stay in the transfer/);
	assert.match(result.zero, /No saved files/);
	await checkTransferPageJump(run);
}

async function checkTransferPageJump(run) {
	const result = await run(`(async () => {
		const {transferReview} = await import('./transfer-review.js');
		const files = Object.freeze(Array.from({length:108}, (_, i) =>
			({project:'project', file:'note-' + i, scope:'Shared', size:'1 B'})));
		const panel = transferReview({files});
		const dialog = document.createElement('dialog');
		dialog.append(panel);
		document.body.append(dialog);
		try {
			dialog.showModal();
			const find = selector => panel.querySelector(selector);
			const opened = new Promise(resolve => panel.addEventListener('toggle', resolve, {once:true}));
			find('summary').click();
			await opened;
			const field = find('.page-number');
			field.focus();
			field.value = '3';
			find('.page-jump button').click();
			const last = [find('li code').textContent, find('li:last-child code').textContent,
				find('[role=status]').textContent, find('ul') === document.activeElement];
			const number = find('.page-number');
			number.focus();
			number.value = '';
			const reset = [number.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true})),
				number.value, dialog.open, panel.open];
			const filter = find('input[type=search]');
			filter.value = 'note-107';
			filter.dispatchEvent(new Event('input'));
			return {last, reset, filtered:[find('li code').textContent, !!find('.page-number'), find('summary').textContent,
				!!find('input[type=checkbox],select,[role=checkbox]')]};
		} finally {
			dialog.close();
			dialog.remove();
		}
	})()`);
	assert.deepEqual(result, {
		last: ['note-100', 'note-107', 'Showing 101–108 of 108', true],
		reset: [false, '3', true, true],
		filtered: ['note-107', false, 'Included files (108)', false],
	});
}
