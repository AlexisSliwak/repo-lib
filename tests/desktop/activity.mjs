import assert from 'node:assert/strict';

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

	assert.deepEqual(
		await run("Array.from(document.querySelectorAll('.activity-panel .condition-tab span'), el=>el.textContent)"),
		['9', '7', '2', '0'],
	);
	assert.equal(await run("document.querySelectorAll('.activity-item .inner').length"), 0);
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
