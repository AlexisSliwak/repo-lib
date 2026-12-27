import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

// Run after checkBrowsing, using its isolated checkout but a separate set of saved files.
export async function checkCatalog({scratch, win, run, until, click}) {
	assert.equal(process.env.REPO_LIB_TEST_MODE, 'browsing');
	assert.equal(process.env.REPO_LIB_CONFIG, path.join(scratch, 'config.json'));
	const folder = await mkdtemp(path.join(scratch, 'library', 'zephyr', 'catalog-'));
	const prefix = path.basename(folder);
	const filename = i => prefix + '/note-' + i + '.txt';
	const search = 'main input[type=search]';
	const set = (selector, value, event = 'input') =>
		run(
			'(() => {const field = document.querySelector(' +
				JSON.stringify(selector) +
				'); field.focus(); field.value = ' +
				JSON.stringify(value) +
				'; field.dispatchEvent(new Event(' +
				JSON.stringify(event) +
				'));})()',
		);
	const key = (key, extra = {}) =>
		run(
			'document.activeElement.dispatchEvent(new KeyboardEvent("keydown",' +
				JSON.stringify({key, cancelable: true, bubbles: true, ...extra}) +
				'))',
		);
	const row = () => run("document.querySelector('.file-name .path')?.textContent");
	const paths = () => run("Array.from(document.querySelectorAll('.file-name .path'), el => el.textContent)");
	const focused = () => run("document.activeElement.querySelector('.path')?.textContent");
	const selected = () => run("document.querySelector('.quick-option[aria-selected=true] .option-title')?.textContent");
	const fit = () =>
		run(
			"['main', '.catalog-tools', '.catalog-summary', '.catalog-folders', '.file-list', '.switcher', '.quick-footer'].every(s => {" +
				'const el = document.querySelector(s); return !el || el.scrollWidth <= el.clientWidth + 1;})',
		);
	const library = () => click('Project library', '.nav-item');
	try {
		await Promise.all(
			Array.from({length: 125}, (_, i) => writeFile(path.join(folder, 'note-' + (i + 1) + '.txt'), 'x'.repeat(i))),
		);
		await writeFile(path.join(folder, 'find-this.toml'), 'another file');
		for (const n of [1, 2, 3, 4, 5, 6, 7, 10]) {
			const dir = path.join(folder, 'area-' + n);
			await mkdir(dir);
			await writeFile(path.join(dir, 'beta.toml'), 'saved');
		}
		await mkdir(path.join(folder, 'area-1', 'local'));
		await writeFile(path.join(folder, 'area-1', 'local', 'alpha.toml'), 'private catalog fixture');
		win.setSize(840, 580);
		await until('innerWidth <= 980');
		await library();
		await click('zephyr', '#project-nav button');
		await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
		await set(search, 'find-this.toml');
		assert.equal(await run("document.querySelectorAll('.file-row').length"), 2);
		assert.equal(await row(), 'find-this.toml', 'A full path should come before suffix matches');
		await set('.catalog-field', 'folder', 'change');
		assert.deepEqual(await paths(), []);
		await set(search, 'area-1/');
		assert.equal((await paths()).length, 2);
		await set('.catalog-field', 'filename', 'change');
		assert.deepEqual(await paths(), []);
		await set(search, 'beta');
		assert.equal((await paths()).length, 8);
		await click('Clear filters', '.catalog-summary button');
		assert.equal(await run("document.querySelector('.catalog-field').value"), 'all');
		assert.equal(await run('document.activeElement.type'), 'search');
		await click('Browse folders');
		assert.equal(await run("document.activeElement.classList.contains('folder-choice')"), true);
		await key('Escape');
		assert.equal(await run("document.activeElement.classList.contains('browse-folders')"), true);
		await click('Browse folders');
		await run("document.querySelector('.folder-choice').click()");
		assert.equal(await run("document.querySelector('.folder-trail [aria-current]').textContent"), prefix);
		assert.equal(await run("document.querySelectorAll('.folder-choice').length"), 6);
		assert.equal(
			await run("document.querySelector('.file-row').getBoundingClientRect().bottom <= innerHeight + 1"),
			true,
			'Choosing a folder should leave the first matching file in view at the smallest window size',
		);
		await set(search, 'alpha.toml');
		assert.deepEqual(await run("Array.from(document.querySelectorAll('.folder-choice .path'), el => el.textContent)"), [
			'area-1',
		]);
		assert.equal(await run("document.querySelector('.folder-choice .count').textContent"), '1');
		await key('Escape');
		assert.equal(await run("document.querySelector('.folder-choice .count').textContent"), '2');
		await run("document.querySelector('.condition-tab.same').click()");
		assert.deepEqual(await paths(), []);
		assert.equal(await run("document.querySelectorAll('.folder-choice').length"), 0);
		await run("document.querySelector('.condition-tab.all').click()");
		await click('Next', '.folder-pager button');
		assert.deepEqual(await run("Array.from(document.querySelectorAll('.folder-choice .path'), el => el.textContent)"), [
			'area-7',
			'area-10',
		]);
		await click('Previous', '.folder-pager button');
		assert.equal(await run("document.activeElement.querySelector('.path')?.textContent"), 'area-1');
		await run('document.activeElement.click()');
		const alpha = prefix + '/area-1/local/alpha.toml';
		const beta = prefix + '/area-1/beta.toml';
		assert.deepEqual(await paths(), [beta, alpha], 'Selecting area-1 must exclude area-10');
		await set('.file-sort', 'filename', 'change');
		assert.deepEqual(await paths(), [alpha, beta]);
		await click('A–Z', '.name-order');
		assert.deepEqual(await paths(), [beta, alpha]);
		await click('Z–A', '.name-order');
		assert.deepEqual(await paths(), [alpha, beta]);
		await set(search, '');
		await key('ArrowDown');
		await key('ArrowRight');
		await key('ArrowRight', {repeat: true});
		assert.equal(await run('document.activeElement.getAttribute("aria-expanded")'), 'true');
		await key('ArrowLeft');
		assert.equal(await run('document.activeElement.getAttribute("aria-expanded")'), 'false');
		await key('ArrowRight');
		await click('Browse folder', '.file-details button');
		assert.deepEqual(await paths(), [alpha]);
		assert.equal(await run("document.querySelector('.folder-trail [aria-current]').textContent"), 'local');
		assert.equal(await run("document.body.textContent.includes('private catalog fixture')"), false);
		await click('area-1', '.folder-trail button');
		assert.deepEqual(await paths(), [alpha, beta]);
		await click('Browse folders');
		assert.equal(await run("document.querySelector('.folder-trail [aria-current]').textContent"), 'area-1');
		assert.equal(await fit(), true);
		await set(search, 'no match here');
		await key('Escape', {isComposing: true});
		assert.deepEqual(await paths(), []);
		await key('Escape');
		assert.deepEqual(await paths(), [alpha, beta], 'Clearing text should keep the selected folder');
		await key('Escape', {repeat: true});
		assert.deepEqual(await paths(), [alpha, beta]);
		await key('Escape');
		assert.equal(await run("document.querySelector('.catalog-folders').hidden"), true);
		assert.equal(await run("document.querySelector('.file-sort').value"), 'filename');
		assert.equal(await run('document.activeElement.type'), 'search');
		await set('.file-sort', 'name', 'change');
		await set(search, 'NOTE-   ' + prefix);
		assert.equal(await row(), filename(1));
		assert.match(await run("document.querySelector('.files-head .count').textContent"), /^125 \/ /);
		assert.equal(await fit(), true);
		await click('Next page', '.catalog-summary button');
		assert.equal(await focused(), filename(61));
		await click('Previous page', '.catalog-summary button');
		assert.equal(await focused(), filename(1));
		await key('Escape');
		await key('Enter', {isComposing: true});
		assert.equal(await run('document.activeElement.type'), 'search');
		await key('ArrowDown');
		assert.equal(await focused(), filename(1));
		await key('PageDown');
		assert.equal(await focused(), filename(61));
		await key('End');
		assert.equal(await focused(), filename(125));
		await key('Home');
		assert.equal(await focused(), filename(1));
		await key('Escape');
		assert.equal(await run('document.activeElement.type'), 'search');
		await key('Enter');
		assert.equal(await run('document.activeElement.getAttribute("aria-expanded")'), 'true');
		assert.equal(await run('!!document.querySelector("dialog[open]")'), false);
		await set('.page-number', '4');
		await key('Enter');
		assert.equal(await row(), filename(1), 'An out-of-range page must not change the result list');
		await set('.page-number', '3');
		await key('Enter');
		assert.equal(await focused(), filename(121));
		assert.equal(await run("document.querySelectorAll('.file-row').length"), 5);
		await set('.file-sort', 'largest', 'change');
		assert.equal(await row(), filename(125));
		assert.equal(await run("document.querySelector('.library-size').innerText"), 'Library · 124 B');
		await set('.file-sort', 'smallest', 'change');
		assert.equal(await row(), filename(1));
		assert.equal(await run("document.querySelector('.library-size').innerText"), 'Library · 0 B');
		await set('.file-sort', 'status', 'change');
		await run("document.querySelector('.condition-tab.same').click()");
		assert.equal(await run("document.querySelectorAll('.file-row').length"), 0);
		await click('Clear filters');
		assert.equal(await run("document.querySelector('.file-sort').value"), 'status');
		assert.equal(await run("document.querySelector('.file-condition').innerText"), 'Library only');
		assert.equal(await fit(), true);
		await library();
		await set(search, 'zephyr');
		await set('.catalog-field', 'files', 'change');
		assert.equal(
			await run("document.querySelectorAll('.project').length"),
			0,
			'File search must not match a project name',
		);
		await set(search, prefix + '\\note-1');
		assert.equal(await run("document.querySelectorAll('.file-match').length"), 1);
		await set('.catalog-field', 'projects', 'change');
		assert.equal(
			await run("document.querySelectorAll('.project').length"),
			0,
			'Project search must ignore saved files',
		);
		await set(search, 'zephyr');
		assert.equal(await run("document.querySelectorAll('.project').length"), 1);
		await click('Clear filters', '.catalog-summary button');
		assert.equal(await run('document.activeElement.type'), 'search');
		assert.equal(await run("document.querySelector('.catalog-field').value"), 'all');
		await set(search, 'Zephyr ' + prefix + '\\note-');
		assert.equal(await run("document.querySelectorAll('.project').length"), 1);
		await set(search, 'Zephyr ' + prefix + '\\note-1');
		await key('Enter');
		await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
		assert.equal(
			await run("document.querySelector('main input[type=search]').value.toLowerCase()"),
			prefix.toLowerCase() + '/note-1',
		);
		assert.equal(await run("document.querySelectorAll('.file-row').length"), 37);
		await run("document.querySelector('#quick').click()");
		await click('Files', '.quick-scopes button');
		assert.equal(
			await run("document.activeElement.getAttribute('aria-label')"),
			'Find a saved file in checked projects',
		);
		await set('.switcher input', 'Zephyr ' + prefix + '\\NOTE-');
		assert.equal(await run("document.querySelector('.quick-count').textContent"), '125 results');
		assert.equal(await run("document.querySelectorAll('.quick-option').length"), 12);
		assert.equal(await fit(), true);
		await key('ArrowUp');
		assert.equal(await run("document.querySelector('.quick-pager span').textContent"), '11 / 11');
		assert.equal(await run("document.querySelectorAll('.quick-option').length"), 5);
		await key('ArrowDown');
		assert.equal(await run("document.querySelector('.quick-pager span').textContent"), '1 / 11');
		await click('Commands', '.quick-scopes button');
		assert.equal(await run("document.activeElement.hasAttribute('aria-activedescendant')"), false);
		await key('Enter');
		assert.equal(await run("!!document.querySelector('.switcher[open]')"), true);
		await click('Settings', '.quick-scopes button');
		await set('.switcher input', '');
		assert.equal(await run("document.querySelector('.quick-section').getAttribute('aria-label')"), 'Settings');
		assert.ok(await run("document.querySelectorAll('.quick-option').length > 0"));
		await set('.switcher input', 'appearance');
		assert.equal(await run("document.querySelector('.quick-section').getAttribute('aria-label')"), 'Settings');
		await click('Files', '.quick-scopes button');
		await set('.switcher input', 'note- ' + prefix);
		await key('PageDown');
		const file = await selected();
		assert.ok(file.startsWith(prefix + '/'));
		assert.equal(
			await run(
				"document.getElementById(document.activeElement.getAttribute('aria-activedescendant')).getAttribute('aria-selected')",
			),
			'true',
		);
		await key('Enter');
		await until("!document.querySelector('dialog[open]') && document.querySelectorAll('.file-row').length === 1");
		assert.equal(await row(), file);
		await library();
		const saved = await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8');
		assert.equal(saved.toLowerCase().includes(prefix.toLowerCase()), false);
	} finally {
		await rm(folder, {recursive: true, force: true});
	}
	await click('zephyr', '#project-nav button');
	await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
	await library();
	console.log(
		'Verified catalog paging, scoped search, folder navigation, keyboard access, file sorting and quick search.',
	);
}
