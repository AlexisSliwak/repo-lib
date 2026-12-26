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
	const key = async (key, shiftKey = false) =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
			${JSON.stringify({key, shiftKey, bubbles: true, cancelable: true})}))`);
	const selected = async n => {
		assert.equal(await run("document.querySelector('.selection-count').textContent"), n + ' of 55 selected');
	};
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
	await click(file, '.diff-file');
	await until("document.querySelectorAll('.review-panel .diff-hunk').length===3");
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
	console.log('Verified scoped selections across pages and navigation through private file changes.');
}
