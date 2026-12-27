import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

// Browsing leaves zephyr's two existing files in sync. Only these synthetic changes need approval.
export async function checkReview({scratch, win, run, until, click}) {
	assert.equal(process.env.REPO_LIB_TEST_MODE, 'browsing');
	assert.equal(process.env.REPO_LIB_CONFIG, path.join(scratch, 'config.json'));
	const local = path.join(scratch, 'projects', 'zephyr');
	const saved = path.join(scratch, 'library', 'zephyr');
	const file = 'batch-config.ini';
	const lines = Array.from({length: 10_050}, (_, i) => 'setting-' + i + '=original\n');
	const before = lines.join('');
	for (const i of [2, 5000, 10_036]) lines[i] = 'setting-' + i + '=updated\n';
	const after = lines.join('');
	const nested = 'folder/Dev 2/batch-1.txt';
	await mkdir(path.join(saved, 'folder', 'Dev 2'), {recursive: true});
	await Promise.all([
		writeFile(path.join(local, file), before),
		writeFile(path.join(saved, file), after),
		writeFile(path.join(local, 'batch-tracked.txt'), 'tracked'),
		writeFile(path.join(saved, 'batch-tracked.txt'), 'formerly private'),
		writeFile(path.join(saved, 'unrelated.txt'), 'unrelated'),
		writeFile(path.join(saved, nested), 'fixture'),
		...Array.from({length: 51}, (_, n) => writeFile(path.join(saved, 'batch-' + (n + 2) + '.txt'), 'fixture')),
	]);
	execFileSync('git', ['add', 'batch-tracked.txt'], {cwd: local});
	win.setSize(840, 580);
	await until('innerWidth <= 980');
	await click('zephyr', '#project-nav button');
	await until(
		"document.querySelector('main h1')?.textContent==='zephyr' && !document.querySelector('#refresh').disabled",
	);
	const filter = async value => {
		await run(`{ const e=document.querySelector('.diff-filter'); e.focus(); e.value=${JSON.stringify(value)};
			e.dispatchEvent(new Event('input')); }`);
	};
	const chooseKind = async value => {
		await run(`{ const e=document.querySelector('.review-kind'); e.focus(); e.value=${JSON.stringify(value)};
			e.dispatchEvent(new Event('change')); }`);
	};
	const findText = async value => {
		await run(`{ const e=document.querySelector('.diff-search input'); e.focus(); e.value=${JSON.stringify(value)};
			e.dispatchEvent(new Event('input')); }`);
	};
	const matched = () =>
		run(`(() => {
		const panel = document.querySelector('.diff-content').getBoundingClientRect();
		const marked = document.querySelector('.diff-code mark');
		const bounds = marked?.getBoundingClientRect();
		return [document.querySelector('.diff-match-count').textContent, marked?.parentNode.textContent,
			!!bounds && bounds.top >= panel.top - 1 && bounds.bottom <= panel.bottom + 1];
	})()`);
	const cleanSearch = async () => {
		assert.deepEqual(
			await run(`[document.querySelector('.diff-search').hidden, document.querySelector('.diff-search input').value,
				!!document.querySelector('.diff-code mark'), document.querySelector('.diff-match-count').textContent]`),
			[true, '', false, ''],
		);
	};
	const key = async (key, shiftKey = false) =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
			${JSON.stringify({key, shiftKey, bubbles: true, cancelable: true})}))`);
	const findShortcut = () =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
		{key: 'f', bubbles: true, cancelable: true, ${process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'}: true}))`);
	const selected = async n => {
		assert.equal(await run("document.querySelector('.selection-count').textContent"), n + ' of 55 selected');
	};
	const focusedPath = () => run("document.activeElement.closest('.review-paths li')?.querySelector('input').value");
	const previewing = async (path, at, total = 55) => {
		await until(`document.querySelector('.diff-filename')?.textContent===${JSON.stringify(path)}
			&& !!document.querySelector('.review-panel .diff-code')`);
		assert.deepEqual(
			await run(`[document.querySelector('.review-file-position')?.textContent,
				document.querySelector('.diff-file[aria-current=true]')?.textContent]`),
			[at + ' / ' + total, path],
		);
	};
	const checkRow = (index, extend = false) =>
		run(`{ const box=document.querySelectorAll('.review-paths input')[${index}]; box.focus();
			box.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true, shiftKey:${extend}})); }`);
	const checkPosition = async n => {
		const state = await run(`(() => {
			const current = document.querySelector('.diff-hunk[aria-current=true]');
			const region = document.querySelector('.diff-content').getBoundingClientRect();
			const bounds = current?.getBoundingClientRect();
			return [document.querySelector('.diff-position')?.textContent,
				bounds?.top >= region.top - 1 && bounds?.bottom <= region.bottom + 1,
				Array.from(document.querySelectorAll('dialog[open] .diff-toolbar, dialog[open] .dialog-actions, dialog[open] .line-no'))
					.every(el => el.scrollWidth <= el.clientWidth + 1)];
		})()`);
		assert.deepEqual(state, [n + ' / 3', true, true]);
	};
	await click('Compare', '[aria-label="Compare batch-config.ini"]');
	await until("document.querySelectorAll('.comparison .diff-hunk').length===3");
	await checkPosition(1);
	await click('Next change');
	await checkPosition(2);
	await click('Split', '.comparison .diff-layout button');
	await checkPosition(2);
	await key('F7');
	await checkPosition(3);
	await key('F7', true);
	await checkPosition(2);
	await click('Previous change');
	await checkPosition(1);
	await run("{ const pane=document.querySelector('.comparison .diff-content'); pane.scrollTop=pane.scrollHeight; }");
	await until("document.querySelector('.diff-position')?.textContent==='3 / 3'");
	await checkPosition(3);
	await click('Next change');
	await checkPosition(1);
	assert.equal(await findShortcut(), false);
	assert.equal(await run("document.activeElement.matches('.diff-search input')"), true);
	await findText('setting-1500=');
	assert.deepEqual(await matched(), ['No matches', undefined, false]);
	await findText('setting-5001=');
	assert.deepEqual(await matched(), ['1 / 1', 'setting-5001=original', true]);
	assert.equal(await run("document.querySelectorAll('.diff-pair mark').length"), 2);
	await findText('=UPDATED');
	assert.deepEqual(await matched(), ['1 / 3', 'setting-2=updated', true]);
	await key('Enter', true);
	assert.deepEqual(await matched(), ['3 / 3', 'setting-10036=updated', true]);
	await click('Unified', '.diff-layout button');
	assert.deepEqual(await matched(), ['3 / 3', 'setting-10036=updated', true]);
	await click('Next match');
	assert.deepEqual(await matched(), ['1 / 3', 'setting-2=updated', true]);
	await run("document.querySelector('.diff-search input').focus()");
	await key('Enter');
	assert.deepEqual(await matched(), ['2 / 3', 'setting-5000=updated', true]);
	await key('Escape');
	await cleanSearch();
	assert.equal(await run("document.activeElement.matches('button[data-dialog-find]')"), true);
	await click('Review restore', '.comparison button');
	await until("!!document.querySelector('.review-panel .focused-file')");
	await selected(1);
	assert.equal(
		await run(`(() => {
		const row = document.querySelector('.focused-file').getBoundingClientRect();
		const list = document.querySelector('.change-files').getBoundingClientRect();
		return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
	})()`),
		true,
	);
	assert.equal(await run('document.activeElement.textContent'), 'Cancel');
	assert.equal(await run("document.querySelector('.review-panel').textContent.includes('=updated')"), false);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await until("!document.querySelector('dialog[open]') && !document.querySelector('#refresh').disabled");
	assert.equal(await readFile(path.join(local, file), 'utf8'), before);

	await click('Restore');
	await until("document.querySelectorAll('.review-group').length === 3");
	await selected(55);
	assert.equal(await findShortcut(), false);
	assert.equal(await run("document.activeElement.matches('.diff-filter')"), true);
	await chooseKind('Overwrite in worktree');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.diff-file'), el => el.textContent)"), [file]);
	assert.equal(await run("document.querySelector('.hidden-selection').textContent"), '54 selected out of view');
	await click(file, '.diff-file');
	await until("!!document.querySelector('.diff-code')");
	assert.equal(await findShortcut(), false);
	assert.equal(await run("document.activeElement.matches('.diff-search input')"), true);
	await findText('=updated');
	assert.deepEqual(await matched(), ['1 / 3', 'setting-2=updated', true]);
	await chooseKind('Remove from library · now tracked by Git');
	await cleanSearch();
	assert.equal(await run("!!document.querySelector('.diff-code')"), false);
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.diff-file'), el => el.textContent)"), [
		'batch-tracked.txt',
	]);
	await filter('batch-config');
	assert.equal(await run("document.querySelector('.review-bulk input').disabled"), true);
	await key('Escape');
	await run("document.querySelector('.review-bulk input').click()");
	await selected(54);
	await click('Show selected');
	assert.deepEqual(
		await run(`[document.querySelector('.review-kind').value, document.querySelector('.diff-filter').value,
			!!document.querySelector('.diff-file.remove'), document.querySelectorAll('.review-group').length]`),
		['', '', false, 2],
	);
	await click('Show all');
	await run("document.querySelector('.review-bulk input').click()");
	await selected(55);
	// Moving focus never reads a file or changes a checkmark, even across pages and actions.
	await run("document.querySelector('.diff-filter').focus()");
	await key('ArrowDown');
	const first = await focusedPath();
	await key('PageDown');
	assert.equal(await run("document.querySelector('dialog .pager span').textContent"), '2 / 2');
	await key('End');
	assert.equal(await focusedPath(), 'batch-tracked.txt');
	await key('ArrowUp');
	assert.equal(await focusedPath(), file);
	await key('ArrowRight');
	assert.equal(await run("document.activeElement.matches('.diff-file')"), true);
	await key('Home');
	assert.equal(await focusedPath(), first);
	assert.equal(await run("document.activeElement.matches('.diff-file')"), true);
	await key('ArrowLeft');
	assert.equal(await run("document.activeElement.matches('.review-paths input')"), true);
	await key('F8');
	assert.equal(await run("!!document.querySelector('.diff-file[aria-current], .diff-code')"), false);
	await selected(55);
	await click(file, '.diff-file');
	await until("document.querySelectorAll('.review-panel .diff-hunk').length===3");
	await previewing(file, 54);
	await click('Find in displayed lines');
	await findText('updated');
	await key('F8');
	await previewing(file, 54);
	await click('Previous file');
	await previewing('unrelated.txt', 53);
	await cleanSearch();
	assert.equal(await run("document.querySelector('dialog .pager span').textContent"), '2 / 2');
	await key('F8');
	await previewing(file, 54);
	await click('Next file');
	await previewing('batch-tracked.txt', 55);
	await key('F8');
	await previewing(first, 1);
	assert.equal(await run("document.querySelector('dialog .pager span').textContent"), '1 / 2');
	await key('F8', true);
	await previewing('batch-tracked.txt', 55);
	await click('Hide file contents');
	assert.equal(await focusedPath(), 'batch-tracked.txt');
	assert.equal(await run("document.querySelector('.review-panel').textContent.includes('formerly private')"), false);
	await selected(55);
	await click(file, '.diff-file');
	await previewing(file, 54);
	await click('Next change');
	await checkPosition(2);
	await click('Split', '.review-panel .diff-layout button');
	await checkPosition(2);
	await filter('BATCH-2.TXT folder\\Dev');
	assert.equal(await run("!!document.querySelector('.diff-code, .diff-hunk[aria-current]')"), false);
	assert.equal(await run("document.querySelector('.review-panel').textContent.includes('=updated')"), false);
	assert.equal(await run("document.querySelectorAll('.diff-file').length"), 0);
	await filter('BATCH-1.TXT folder\\Dev');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.diff-file'), e=>e.textContent)"), [nested]);
	await key('ArrowDown');
	assert.equal(await run('document.activeElement.value'), nested);
	assert.equal(await run("!!document.querySelector('.diff-code')"), false);
	await run("document.querySelector('.diff-filter').focus()");
	await key('Escape');
	assert.equal(await run("document.querySelector('.diff-filter').value"), '');
	await selected(55);
	await filter('BATCH');
	assert.equal(
		await run("document.querySelector('.hidden-selection').textContent"),
		'1 selected outside filter · 2 on other pages',
	);
	// A range follows the anchor state, including backwards and over a mixed selection.
	await checkRow(4);
	await checkRow(1, true);
	await selected(51);
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths input'),b=>b.checked).slice(0,6)"), [
		true,
		false,
		false,
		false,
		false,
		true,
	]);
	await checkRow(2);
	await run("document.querySelectorAll('.review-paths input')[4].focus()");
	await key(' ', true);
	await selected(54);
	await checkRow(1);
	await selected(55);
	// Paging drops the previous range anchor. Only the new endpoint changes.
	await checkRow(1);
	await key('PageDown');
	await checkRow(1, true);
	await selected(53);
	await run("document.querySelector('.review-bulk input').click()");
	await selected(55);
	await filter('BATCH');
	// Never extend a range into a different action or across a changed filter.
	await checkRow(49);
	await checkRow(51, true);
	await selected(53);
	assert.equal(await run("document.querySelectorAll('.review-paths input')[50].checked"), true);
	await filter('batch-');
	await checkRow(3, true);
	await selected(52);
	await run("document.querySelector('.review-bulk input').click()");
	await selected(55);
	await filter('batch-config');
	await click(file, '.diff-file');
	await run("document.querySelector('.diff-filter').focus()");
	await key('F8');
	assert.equal(await run("document.activeElement.matches('.diff-filter')"), true);
	await filter('BATCH');
	await previewing(file, 53, 54);
	await key('F8');
	await previewing(file, 53, 54);
	await click('Previous file');
	await previewing(nested, 52, 54);
	await click('Next file');
	await previewing(file, 53, 54);
	await click('Hide file contents');
	await filter('BATCH');
	await run("document.querySelector('.review-paths input').click()");
	await click('Deselect others');
	// Keep the other page checked without reselecting an unchecked match.
	await selected(53);
	assert.equal(await run("document.querySelector('.review-paths input').checked"), false);
	await run("document.querySelector('.review-paths input').click()");
	await selected(54);
	await click('Next', 'dialog .pager button');
	assert.equal(await run("document.activeElement.matches('.review-paths input')"), true);
	assert.equal(
		await run("document.querySelectorAll('.review-group:first-child .review-paths input:checked').length"),
		2,
	);
	await run("document.querySelector('.review-heading input').click()");
	await selected(2);
	await run("document.querySelector('.review-paths input').click()");
	await selected(3);
	assert.equal(await run("document.querySelector('.review-heading input').indeterminate"), true);
	await run("document.querySelector('.review-heading input').click()");
	await selected(54);
	assert.equal(await run("document.querySelector('.review-bulk input').checked"), true);
	await click('Show selected');
	await click('Next', 'dialog .pager button');
	await run("document.querySelector('.review-paths input').click()");
	await selected(53);
	assert.equal(await run("document.activeElement.matches('.review-paths input')"), true);
	assert.equal(await run("document.querySelector('dialog .pager span').textContent"), '2 / 2');
	await click(file, '.diff-file');
	await previewing(file, 52, 53);
	await click('Next file');
	await previewing('batch-tracked.txt', 53, 53);
	await click('Next file');
	await previewing(first, 1, 53);
	await click('Hide file contents');
	await click('Show all');
	await filter('batch-config');
	await click('Deselect others');
	await selected(1);
	await click('Show selected');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths input'), el=>el.value)"), [file]);
	await click('Apply 1 change');
	await click('Done', 'dialog button');
	assert.equal(await readFile(path.join(local, file), 'utf8'), after);
	assert.equal(await readFile(path.join(saved, 'batch-tracked.txt'), 'utf8'), 'formerly private');
	for (const omitted of [nested, 'batch-52.txt', 'unrelated.txt'])
		await assert.rejects(readFile(path.join(local, omitted)), {code: 'ENOENT'});
	await until("!document.querySelector('dialog[open]') && !document.querySelector('#refresh').disabled");
	await checkPreviewRace(run);
	await checkReviewPageJump(run);
	await checkSelectiveBulk(run);
	await checkProfileFilters(run);
	await checkBrowserLimit(run);
	await checkVisibleText(run);
	console.log('Verified scoped selections across pages and navigation through private file changes.');
}

async function checkVisibleText(run) {
	const result = await run(String.raw`(async () => {
		const {openComparison} = await import('./review.js');
		openComparison('sample', 'Shared', 'Unified', async () => ({
			kind:'text', before:'<b>\u202e value  \r\n', after:'<b>\u202e value \nnew', beforeBytes:16, afterBytes:17
		}), () => {}, () => {});
		await new Promise(requestAnimationFrame);
		const host = document.querySelector('.comparison');
		const find = selector => host.querySelector(selector);
		try {
			find('[data-dialog-find]').click();
			const search = value => {
				const input = find('.diff-search input');
				input.value = value;
				input.dispatchEvent(new Event('input'));
				return find('.diff-match-count').textContent;
			};
			const escaped = [search('\\u{202e}'), find('mark')?.textContent, !!find('.diff-code b')];
			const space = [search('e  '), find('mark .trailing-space')?.textContent, find('.remove .line-ending')?.textContent];
			const annotations = [search('CRLF'), search('No final newline'), search('@@')];
			return {escaped, space, annotations, final: find('.diff-line.add:last-child .line-ending')?.textContent};
		} finally {
			find('[aria-label="Close comparison"]').click();
		}
	})()`);
	assert.deepEqual(result, {
		escaped: ['1 / 2', '\\u{202e}', false],
		space: ['1 / 1', '  ', 'CRLF'],
		annotations: ['No matches', 'No matches', 'No matches'],
		final: 'No final newline',
	});
}

async function checkReviewPageJump(run) {
	const result = await run(`(async () => {
		const {reviewPanel} = await import('./review.js');
		const replace = Array.from({length: 117}, (_, i) => 'item-' + i);
		const plan = {direction:'restore', sourceRoot:'saved', destinationRoot:'local', create:[], removeFromLibrary:[],
			replace, linkedFiles:['item-100'], atRisk:['item-100']};
		const reads = [];
		const review = reviewPanel(plan, async file => {
			reads.push(file);
			return {kind:'unavailable'};
		}, () => {}, {layout:'Unified', selectAll:false});
		const dialog = document.createElement('dialog');
		dialog.append(review.panel);
		document.body.append(dialog);
		try {
			dialog.showModal();
			const find = selector => dialog.querySelector(selector);
			const field = find('.page-number');
			const key = (key, extra = {}) => field.dispatchEvent(new KeyboardEvent('keydown',
				{key, bubbles:true, cancelable:true, ...extra}));
			let escaped = 0;
			dialog.onkeydown = () => escaped++;
			find('.review-paths input').click();
			field.focus();
			const invalid = ['', '0', '4', '1.5'].every(value => {
				field.value = value;
				return !key('Enter') && field === document.activeElement && find('.pager span').textContent === '1 / 3';
			});
			const reset = [key('Escape'), field.value, dialog.open];
			field.value = '3';
			const ignored = [{repeat:true}, {isComposing:true}, {ctrlKey:true}].every(extra =>
				!key('Enter', extra) && field.isConnected);
			const moved = [key('Enter'), document.activeElement.value, document.activeElement.checked,
				find('.pager span').textContent, review.selectedFiles(), dialog.open];
			find('.page-number').value = '1';
			find('.page-jump button').click();
			const back = [document.activeElement.value, document.activeElement.checked, review.selectedFiles()];
			return {invalid, reset, ignored, moved, back, escaped, reads};
		} finally {
			dialog.close();
			dialog.remove();
		}
	})()`);
	assert.deepEqual(result, {
		invalid: true,
		reset: [false, '1', true],
		ignored: true,
		moved: [false, 'item-100', false, '3 / 3', ['item-0'], true],
		back: ['item-0', true, ['item-0']],
		escaped: 0,
		reads: [],
	});
}

async function checkSelectiveBulk(run) {
	const result = await run(`(async () => {
		const {reviewPanel} = await import(new URL('./review.js', document.baseURI).href);
		const changes = Array.from({length:51},(_,i) => 'item-' + i);
		const plan = {direction:'restore',sourceRoot:'saved',destinationRoot:'local',create:['new'],removeFromLibrary:[],
			replace:changes,linkedFiles:['item-1','item-10','item-50'],atRisk:['item-1','item-50']};
		const review = reviewPanel(plan, async()=>({kind:'unavailable'}),()=>{},{layout:'Unified',selectAll:false});
		const host = document.createElement('dialog');
		host.append(review.panel);
		document.body.append(host);
		try {
			host.showModal();
			const bulk = host.querySelector('.review-bulk input');
			const group = host.querySelectorAll('.review-heading input')[1];
			const manual = host.querySelector('input[value="item-1"]');
			const state = () => [review.selectedFiles().length, review.selectedFiles().includes('item-1'), review.selectedFiles().includes('item-50')];
			bulk.click();
			const selected = state();
			bulk.click();
			const cleared = state();
			manual.click();
			group.click();
			const grouped = state();
			group.click();
			const manualOnly = state();
			const filter = host.querySelector('.diff-filter');
			filter.value='item-50';
			filter.dispatchEvent(new Event('input'));
			const individual = bulk.disabled;
			filter.value='';
			const choose = kind => {
				const select = host.querySelector('.review-kind');
				select.value = kind;
				select.dispatchEvent(new Event('change'));
				return Array.from(host.querySelectorAll('.review-paths input'), box => box.value);
			};
			const warnings = choose('warnings');
			const disabled = [bulk.disabled, host.querySelector('.review-heading input').disabled];
			const linked = choose('linked');
			bulk.click();
			return {selected,cleared,grouped,manualOnly,individual,warnings,disabled,linked,afterLinked:state()};
		} finally {
			host.close();
			host.remove();
		}
	})()`);
	assert.deepEqual(result, {
		selected: [50, false, false],
		cleared: [0, false, false],
		grouped: [50, true, false],
		manualOnly: [1, true, false],
		individual: true,
		warnings: ['item-1', 'item-50'],
		disabled: [true, true],
		linked: ['item-1', 'item-10', 'item-50'],
		afterLinked: [2, true, false],
	});
}

async function checkBrowserLimit(run) {
	const result = await run(`(async () => {
		const {reviewPanel} = await import('./review.js');
		const missing = Array.from({length: 52}, (_, index) => 'file-' + index);
		const replace = ['different', 'profile', 'moved', 'linked', 'detached', 'just-linked', 'appeared', 'outside'];
		const plan = {
			direction: 'restore', sourceRoot: 'saved', destinationRoot: 'local', create: missing, replace,
			removeFromLibrary: ['tracked'], linkedFiles: ['linked', 'just-linked'], atRisk: ['linked'],
			copyProfiles: {profile: 'active', moved: 'new-id'}
		};
		const files = [...missing, ...replace.slice(0, -1), 'tracked'];
		const rows = files.map(file => ({
			file, linked: file === 'linked' || file === 'detached',
			condition: missing.includes(file) || file === 'appeared' ? 'missing' : file === 'tracked' ? 'tracked' : 'different'
		}));
		const profile = {profiles: [{active: true, id: 'active'}], overrides: ['profile', 'moved']};
		const create = selectAll => reviewPanel(plan, () => {throw new Error('Unexpected preview')}, () => {},
			{layout:'Unified', selectAll}, undefined, {files, rows, profile});
		const host = document.createElement('dialog');
		document.body.append(host);
		try {
			const first = create(true);
			host.append(first.panel);
			host.showModal();
			first.panel.querySelector('input[value="file-2"]').click();
			first.panel.querySelector('.browser-notice button').click();
			const none = create(false);
			host.replaceChildren(none.panel);
			none.panel.querySelector('.browser-notice button').click();
			const initiallyEmpty = none.selectedFiles();
			none.panel.querySelector('.review-bulk input').click();
			return {limited: first.selectedFiles(), initiallyEmpty, bulk: none.selectedFiles(),
				manual: none.panel.querySelector('input[value="linked"]').checked};
		} finally {
			host.close();
			host.remove();
		}
	})()`);
	const expected = [...Array.from({length: 52}, (_, index) => 'file-' + index), 'different', 'profile'];
	assert.deepEqual(
		result.limited,
		expected.filter(file => file !== 'file-2'),
	);
	assert.deepEqual(result.initiallyEmpty, []);
	assert.deepEqual(result.bulk, expected);
	assert.equal(result.manual, false);
}

async function checkProfileFilters(run) {
	const result = await run(`(async () => {
		const {reviewPanel} = await import('./review.js');
		const plan = {direction:'restore', sourceRoot:'saved', destinationRoot:'local',
			create:['new'], replace:['different'], removeFromLibrary:[], removeFromWorktree:['old'],
			profileChange:{operation:'switch', explanation:'Switch all three together', label:'Switch profile'}};
		const reads = [];
		const review = reviewPanel(plan, async file => {
			reads.push(file);
			return {kind:'unavailable'};
		}, () => {}, {layout:'Unified', selectAll:false});
		const kind = review.panel.querySelector('.review-kind');
		kind.selectedIndex = kind.options.length - 1;
		kind.dispatchEvent(new Event('change'));
		return {
			visible:Array.from(review.panel.querySelectorAll('.diff-file'), e => e.textContent),
			checks:review.panel.querySelectorAll('input[type=checkbox]').length,
			reads, selected:review.selectedFiles()
		};
	})()`);
	assert.deepEqual(result, {visible: ['old'], checks: 0, reads: [], selected: ['new', 'different', 'old']});
}

// Exercise an out-of-order response deterministically without a live workspace or an IPC timing race.
async function checkPreviewRace(run) {
	const result = await run(`(async () => {
		const {reviewPanel} = await import(new URL('./review.js', document.baseURI).href);
		const pending = Promise.withResolvers();
		const reads = [];
		const plan = {
			direction: 'restore', sourceRoot: 'saved', destinationRoot: 'local', create: [], removeFromLibrary: [],
			replace: ['first', 'linked', 'last'], linkedFiles: ['linked'], atRisk: ['linked']
		};
		const review = reviewPanel(plan, file => {
			reads.push(file);
			return file === 'first' ? pending.promise : Promise.resolve({
				kind: 'text', before: 'old\\nkeep\\nbefore\\n', after: 'new\\nkeep\\nafter\\n', beforeBytes: 16, afterBytes: 15
			});
		}, () => {}, {layout:'Unified', selectAll:false});
		const host = document.createElement('dialog');
		host.append(review.panel);
		document.body.append(host);
		try {
			host.showModal();
			const boxes = host.querySelectorAll('.review-paths input');
			boxes[2].click();
			boxes[0].dispatchEvent(new MouseEvent('click', {shiftKey:true, bubbles:true, cancelable:true}));
			const selection = review.selectedFiles();
			host.querySelector('.diff-file').click();
			const next = host.querySelector('[aria-label="Next file"]');
			next.focus();
			next.click();
			pending.resolve({kind:'text', before:'stale secret', after:'', beforeBytes:12, afterBytes:0});
			await new Promise(requestAnimationFrame);
			const retainedFocus = document.activeElement === next;
			next.dispatchEvent(new KeyboardEvent('keydown',{key:'F7', bubbles:true, cancelable:true}));
			const current = () => host.querySelector('.diff-code [aria-current=true]');
			const unified = current()?.querySelector('code')?.textContent;
			host.querySelector('.diff-layout button:last-child').click();
			return {
				reads, selection, retainedFocus, unified,
				linked: boxes[1].checked, stale: host.textContent.includes('stale secret'),
				position: host.querySelector('.diff-position').textContent,
				hunks: host.querySelectorAll('.diff-hunk').length,
				split: Array.from(current()?.querySelectorAll('code') ?? [], code => code.textContent)
			};
		} finally {
			host.close();
			host.remove();
		}
	})()`);
	assert.deepEqual(result, {
		reads: ['first', 'linked'],
		selection: ['first', 'last'],
		retainedFocus: true,
		linked: false,
		stale: false,
		hunks: 1,
		position: '2 / 2',
		unified: 'before',
		split: ['before', 'after'],
	});
}
