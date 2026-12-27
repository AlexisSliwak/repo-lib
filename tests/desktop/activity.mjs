import assert from 'node:assert/strict';

async function checkLongResult({run, click, until}) {
	// A synthetic result exercises paging without syncing hundreds of files.
	await run(`(async () => {
		const {activityPanel} = await import(new URL('./activity.js',document.baseURI).href);
		const copied = Array.from({length:105},(_,i) => 'nested/item-'+i+'.env');
		const outcome = {status:'completed',summary:{copied,removed:[],skipped:[]}};
		const result = activityPanel([{title:'Refresh',project:'Atlas',time:new Date(),outcome,messages:[]}],[],()=>{},()=>{});
		result.id='large-result';
		document.querySelector('main').append(result);
	})()`);
	const files = "document.querySelector('#large-result pre')";
	const filter = "document.querySelector('#large-result .result-paths input')";
	const search = "document.querySelector('#large-result .activity-tools input')";
	const type = (selector, value) =>
		run(`{const e=${selector}; e.focus(); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input'));}`);
	try {
		await run("document.querySelector('#large-result .activity-item > summary').click()");
		await click('105 copied', '#large-result summary');
		await until(`${files}?.textContent.split('\\n').length===50`);
		await type(search, 'item-101.env');
		assert.match(await run(`${files}.textContent`), /nested\/item-101\.env/u);
		assert.equal(await run(`document.activeElement===${search}`), true);
		await type(search, 'item-1.env');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-0.env')`), true);
		await type(filter, 'item-2.env');
		await type(search, 'item-103.env');
		assert.equal(await run(`${filter}.value`), 'item-2.env');
		assert.equal(await run(`${files}.textContent`), 'nested/item-2.env');
		assert.match(
			await run("document.querySelector('#large-result .result-paths [role=status]').textContent"),
			/hidden/u,
		);
		await click('Clear path filter', '#large-result button');
		assert.equal(await run(`document.activeElement===${filter}`), true);
		assert.match(await run(`${files}.textContent`), /nested\/item-103\.env/u);
		await type(search, '');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-0.env')`), true);
		await click('Next', '#large-result button');
		assert.equal(await run(`${files}.textContent.startsWith('nested/item-50.env')`), true);
		assert.equal(await run('document.activeElement.textContent'), 'Next');
		await click('Next', '#large-result button');
		assert.equal(await run(`${files}.textContent.split('\\n').length`), 5);
		assert.equal(await run('document.activeElement.textContent'), 'Previous');
		await run(
			`{ const input=${filter}; input.focus(); input.value='ITEM-101 nested'; input.dispatchEvent(new Event('input')); }`,
		);
		assert.equal(await run(`${files}.textContent`), 'nested/item-101.env');
		assert.equal(await run("document.querySelector('#large-result .pager').childElementCount"), 0);
		await run(`${filter}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
		assert.equal(
			await run(
				`document.activeElement===${filter} && !${filter}.value && ${files}.textContent.startsWith('nested/item-0.env')`,
			),
			true,
		);
	} finally {
		await run("document.getElementById('large-result')?.remove()");
	}
}

export async function checkActivity({run, click, until}) {
	const input = "document.querySelector('.activity-panel input[type=search]')";
	const rows = "document.querySelectorAll('.activity-item')";
	const search = value =>
		run(`{const e=${input};e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input'));}`);
	const key = name =>
		run(
			`${input}.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(name)},bubbles:true,cancelable:true}))`,
		);
	const filter = status => run(`document.querySelector('.activity-panel .condition-tab.${status}').click()`);
	const matches = async n => assert.equal(await run(rows + '.length'), n);

	const choose = (label, option) =>
		run(`{
		const el = document.querySelector('.activity-panel select[aria-label="' + ${JSON.stringify(label)} + '"]');
		const item = Array.from(el.options).find(o => o.textContent === ${JSON.stringify(option)});
		el.selectedIndex = item.index;
		el.dispatchEvent(new Event('change', {bubbles:true}));
	}`);
	const move = value =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
		key:${JSON.stringify(value)}, bubbles:true, cancelable:true
	}))`);
	const tabCounts = () =>
		run("Array.from(document.querySelectorAll('.activity-panel .condition-tab span'), el=>el.textContent)");
	const current = () =>
		run("Array.from(document.querySelectorAll('.activity-item > summary')).indexOf(document.activeElement)");
	assert.deepEqual(await tabCounts(), ['9', '7', '2', '0']);
	assert.equal(await run("document.querySelectorAll('.activity-item .inner').length"), 0);
	await key('ArrowUp');
	assert.equal(await current(), 8);
	await move('Home');
	assert.equal(await current(), 0);
	await move('ArrowDown');
	assert.equal(await current(), 1);
	await move('ArrowRight');
	await until("document.querySelectorAll('.activity-item')[1].open");
	await move('ArrowLeft');
	await until("!document.querySelectorAll('.activity-item')[1].open");
	await move('End');
	assert.equal(await current(), 8);
	await move('Escape');
	assert.equal(await run(`document.activeElement === ${input}`), true);
	await choose('Filter activity by project', 'Workspace only');
	await matches(1);
	assert.deepEqual(await tabCounts(), ['1', '1', '0', '0']);
	await choose('Filter activity by project', 'field-notes');
	await matches(8);
	await choose('Filter activity by result', 'Files left out');
	await matches(1);
	await search('notes.env');
	await matches(0); // Copied on this receipt, not left out.
	await search('.gitignore');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-match').textContent"), 'left out · .gitignore');
	await choose('Filter activity by result', 'Files pruned');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-match').textContent"), 'pruned · .gitignore');
	await key('Escape');
	await matches(9);
	assert.deepEqual(await tabCounts(), ['9', '7', '2', '0']);
	assert.deepEqual(
		await run("Array.from(document.querySelectorAll('.activity-tools select'), el=>el.selectedIndex)"),
		[0, 0],
	);
	await checkLongResult({run, click, until});
	await filter('cancelled');
	await matches(2);
	await search('refresh');
	await matches(1);
	assert.equal(await run("document.querySelector('.activity-count').textContent"), '1 of 9 operations');
	await key('Escape');
	await matches(9);
	assert.equal(await run(`document.activeElement===${input} && !${input}.value`), true);
	await filter('failed');
	await matches(0);
	await until("document.querySelector('.activity-panel .no-matches')?.innerText.includes('No matching activity')");
	await click('Clear filters');
	await matches(9);
	assert.equal(await run(`document.activeElement===${input}`), true);
	await search('Set up library');
	await matches(1);
	await run("document.querySelector('.activity-item > summary').click()");
	await until("!!document.querySelector('.activity-item .inner')");
	assert.equal(await run("document.querySelector('.activity-item button')===null"), true);

	// Two paths on one receipt are not a match for a single multiword path.
	await search('.gitignore notes.env');
	await matches(0);
	await search('EXPORT_FORMAT=markdown');
	await matches(0);
	await search('NOTES.ENV FIELD-NOTES add');
	await matches(1);
	await key('ArrowDown');
	assert.equal(await run("document.activeElement===document.querySelector('.activity-item > summary')"), true);
	await run('document.activeElement.click()');
	await until("!!document.querySelector('.activity-item .summary-counts details')");
	assert.equal(await run("document.querySelectorAll('.activity-item pre').length"), 0);
	await click('1 copied', '.activity-item .summary-counts summary');
	await until("document.querySelector('.activity-item pre')?.textContent==='notes.env'");
	assert.equal(await run("document.querySelector('.activity-item').innerText.includes('original test data')"), false);
	assert.equal(
		await run("document.querySelector('.activity-item').innerText.includes('Added 1 file to the library.')"),
		true,
	);
	await search('Added 1 file to the library.');
	await matches(0);
	await search('field-notes\\notes.env add');
	await matches(1);
	await click('Open project', '.activity-item button');
	await until(
		"document.querySelector('main h1')?.textContent==='field-notes' && !document.querySelector('#refresh').disabled && !!document.querySelector('.file-row') && !document.querySelector('dialog[open]')",
	);
	await click('Session activity');
	await until(rows + '.length===9');
	assert.equal(await run(input + '.value'), '');

	await search('draft.md discover');
	await matches(1);
	await click('Clear activity');
	await until("document.querySelector('dialog.activity-confirm[open]')?.innerText.includes('all 9 operations')");
	assert.equal(await run('document.activeElement.textContent'), 'Cancel');
	await click('Cancel', 'dialog button');
	await matches(1);
	assert.equal(await run(input + '.value'), 'draft.md discover');
	await click('Clear activity');
	await click('Clear activity', 'dialog button');
	await until(
		"!document.querySelector('dialog[open]') && document.querySelector('main').innerText.includes('No operations this session')",
	);
	await matches(0);
}
