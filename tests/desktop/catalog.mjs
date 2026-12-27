import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

async function checkLinkedCatalog(run) {
	const result = await run(`(async () => {
		const {fileBrowser, initialPage} = await import('./catalog.js');
		const host = document.createElement('div');
		const profile = {profiles: [], overrides: [], shared: [], current: 'Shared'};
		const actions = [];
		const state = initialPage();
		const display = rows => host.replaceChildren(...fileBrowser(rows, profile, state, '/', () => {}, {
			full: () => actions.push('full'), link: () => actions.push('link'), compare: () => actions.push('compare')
		}));
		const large = {file: 'large', condition: 'different', linked: true, localBytes: 1, storedBytes: 40 * 1024 * 1024};
		display([large]);
		const full = host.querySelector('.limited-check button');
		full?.click();
		display([{...large, linkChange: 'local'}]);
		const resolved = !!host.querySelector('.limited-check');
		display([{...large, linked: false}]);
		const privateFile = !!host.querySelector('.limited-check');
		display([
			{file: 'private', linked: false, condition: 'different', storedBytes: 15},
			{file: 'linked', linked: true, condition: 'different', linkChange: 'local', storedBytes: 5},
			{file: 'restore', linked: true, condition: 'missing', linkChange: 'incoming', storedBytes: 0},
			{file: 'same', linked: true, condition: 'same', linkChange: 'match', storedBytes: 2},
			{file: 'blocked', linked: true, condition: 'blocked'},
		]);
		const scope = host.querySelector('.scope-filter');
		const visible = () => [
			Array.from(host.querySelectorAll('.file-name .path'), item => item.textContent),
			host.querySelector('.file-volume').textContent,
			host.querySelector('.condition-tab.different span').textContent,
		];
		const select = value => {
			scope.value = value;
			scope.dispatchEvent(new Event('change'));
			return visible();
		};
		const linked = select('linked');
		host.querySelector('.condition-tab.different').click();
		const changed = visible();
		const privateChange = select('private');
		host.querySelector('.condition-tab.all').click();
		const incoming = select('incoming');
		const local = select('local');
		const match = select('match');
		select('incoming');
		display([{file: 'other private', condition: 'different', linked: false, storedBytes: 9}]);
		const rechecked = [host.querySelector('.scope-filter')?.value, host.textContent.includes('other private')];
		return {actions, resolved, privateFile, linked, changed, privateChange, incoming, local, match, rechecked};
	})()`);
	assert.deepEqual(result.actions, ['full'], 'Only the explicit check should run, never a comparison or sync');
	assert.equal(result.resolved, false);
	assert.equal(result.privateFile, false);
	assert.deepEqual(result.linked, [['blocked', 'linked', 'restore', 'same'], '7 B + 1 unknown', '1']);
	assert.deepEqual(result.changed, [['linked'], '5 B saved', '1']);
	assert.deepEqual(result.privateChange, [['private'], '15 B saved', '1']);
	assert.deepEqual(result.incoming, [['restore'], '0 B saved', '0']);
	assert.deepEqual(result.local, [['linked'], '5 B saved', '1']);
	assert.deepEqual(result.match, [['same'], '2 B saved', '0']);
	assert.deepEqual(result.rechecked, ['incoming', false]);
}

async function checkManagerJump(run) {
	const result = await run(`(async () => {
		const {managerRows} = await import('./switcher.js');
		const calls = [];
		const rows = length => managerRows(Array.from({length}, (_, i) => i), 8, id => {
			const row = document.createElement('div');
			const action = document.createElement('button');
			action.className = 'switch-target';
			action.type = 'button';
			action.textContent = 'Switch ' + id;
			action.onclick = () => calls.push(id);
			row.append(action);
			return row;
		});
		const dialog = document.createElement('dialog');
		const {list, pager} = rows(19);
		dialog.append(list, pager);
		document.body.append(dialog);
		try {
			dialog.showModal();
			const field = pager.querySelector('.page-number');
			field.value = '3';
			const enter = (type, repeat) => document.activeElement.dispatchEvent(new KeyboardEvent(type,
				{key:'Enter', bubbles:true, cancelable:true, repeat}));
			const holdEnter = control => {
				control.focus();
				// Synthetic key events need the default button click dispatched explicitly.
				const canceled = !enter('keydown', false);
				if (!canceled) control.click();
				const focus = document.activeElement.textContent;
				if (enter('keydown', true)) document.activeElement.click();
				if (enter('keydown', true)) document.activeElement.click();
				const held = calls.splice(0);
				enter('keyup', false);
				if (enter('keydown', false)) document.activeElement.click();
				return {focus, held, fresh: calls.splice(0), ...(control === field && {canceled})};
			};
			const jump = holdEnter(field);
			const pair = rows(9);
			dialog.replaceChildren(pair.list, pair.pager);
			const next = holdEnter(pair.pager.querySelector('button:last-child'));
			const previous = holdEnter(pair.pager.querySelector('button:first-child'));
			return {jump, next, previous};
		} finally {
			dialog.close();
			dialog.remove();
		}
	})()`);
	assert.deepEqual(result, {
		jump: {focus: 'Switch 16', held: [], fresh: [16], canceled: true},
		next: {focus: 'Switch 8', held: [], fresh: [8]},
		previous: {focus: 'Switch 0', held: [], fresh: [0]},
	});
}

async function checkProfileSpacing(run) {
	const result = await run(`(async () => {
		const {profileBar} = await import('./profile-controls.js');
		const profiles = ['Client A', 'Client  A', 'Preview', 'Test', 'Run', 'Review'].map(name => ({
			name, archived: false, active: false
		}));
		const calls = [];
		const bar = profileBar({profiles, current: 'Shared', shared: [], overrides: []}, 0, request => calls.push(request));
		bar.querySelector('[aria-controls="profile-manager"]').click();
		const input = bar.querySelector('input');
		input.value = '  CLIENT  A ';
		input.dispatchEvent(new Event('input'));
		const names = Array.from(bar.querySelectorAll('.profile-identity strong'), name => name.textContent);
		const before = calls.length;
		bar.querySelector('.switch-target').click();
		return {names, before, calls};
	})()`);
	assert.deepEqual(result, {
		names: ['Client  A', 'Client A'],
		before: 0,
		calls: [{action: 'switch', target: 'Client  A'}],
	});
}

// Run after checkBrowsing, using its isolated checkout but a separate set of saved files.
export async function checkCatalog({scratch, win, run, until, click}) {
	assert.equal(process.env.REPO_LIB_TEST_MODE, 'browsing');
	assert.equal(process.env.REPO_LIB_CONFIG, path.join(scratch, 'config.json'));
	await checkLinkedCatalog(run);
	await checkManagerJump(run);
	const folder = await mkdtemp(path.join(scratch, 'library', 'zephyr', 'catalog-'));
	const prefix = path.basename(folder);
	const hiddenCharacter = 'line\u200bfile';
	const visibleName = 'line\\u{200b}file';
	const rootFile = path.join(path.dirname(folder), hiddenCharacter);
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
	await writeFile(rootFile, 'root fixture', {flag: 'wx'});
	try {
		await writeFile(path.join(folder, hiddenCharacter), 'nested fixture');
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
		await run("document.querySelector('#quick').click()");
		await click('Files', '.quick-scopes button');
		await set('.switcher input', visibleName);
		assert.equal(await selected(), visibleName);
		await key('Enter');
		await until("!document.querySelector('dialog[open]') && document.querySelectorAll('.file-row').length === 2");
		assert.equal(await run("document.querySelector('main input[type=search]').value"), visibleName);
		assert.deepEqual(await paths(), [visibleName, prefix + '/' + visibleName]);
		await click('View saved', '.file-row .compare-file');
		await until("document.querySelector('.comparison .diff-code')?.innerText.includes('root fixture')");
		assert.equal(
			await run("document.querySelector('.comparison .diff-code').innerText.includes('nested fixture')"),
			false,
		);
		await click('Close comparison');
		await checkProfileSpacing(run);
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
		await key('End');
		assert.equal(await focused(), 'area-10');
		await key('ArrowUp');
		assert.equal(await focused(), 'area-5');
		await key('ArrowDown');
		assert.equal(await focused(), 'area-10');
		await key('Home');
		await key('ArrowRight');
		assert.equal(await focused(), 'area-2');
		await key('ArrowLeft');
		await run('document.activeElement.click()');
		const alpha = prefix + '/area-1/local/alpha.toml';
		const beta = prefix + '/area-1/beta.toml';
		assert.deepEqual(await paths(), [beta, alpha], 'Selecting area-1 must exclude area-10');
		assert.equal(await run("document.querySelector('.condition-tab.missing span').textContent"), '2');
		assert.equal(await run("document.querySelector('.condition-tab.same span').textContent"), '0');
		await key('ArrowDown');
		assert.equal(await focused(), 'local');
		await run('document.activeElement.click()');
		assert.deepEqual(await paths(), [alpha]);
		await key('Backspace', {repeat: true});
		assert.deepEqual(await paths(), [alpha]);
		await key('Backspace');
		assert.deepEqual(await paths(), [beta, alpha]);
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
		assert.equal(await run("document.querySelector('.file-volume').textContent"), '7.6 KiB saved');
		assert.equal(await fit(), true);
		await click('Next page', '.catalog-summary button');
		assert.equal(await focused(), filename(61));
		assert.equal(await run("document.querySelector('.file-volume').textContent"), '7.6 KiB saved');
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
		const projectIds = () => run("Array.from(document.querySelectorAll('.project'), el => el.dataset.project)");
		await set('.project-sort', 'attention', 'change');
		assert.deepEqual((await projectIds()).slice(0, 3), ['zephyr', 'alpha', 'tools/atlas']);
		assert.equal(await run("document.querySelector('.name-order').hidden"), true);
		await click('Pin tools/atlas');
		await until("document.querySelector('.project').dataset.project==='tools/atlas'");
		assert.deepEqual((await projectIds()).slice(0, 3), ['tools/atlas', 'zephyr', 'alpha']);
		await click('Unpin tools/atlas');
		await until("document.querySelector('.project').dataset.project==='zephyr'");
		await set('.project-sort', 'files', 'change');
		assert.deepEqual((await projectIds()).slice(0, 3), ['zephyr', 'alpha', 'tools/atlas']);
		await set('.project-sort', 'name', 'change');
		await click('Grid view');
		await set(search, '');
		const activeIndex = () => run("Array.from(document.querySelectorAll('.project')).indexOf(document.activeElement)");
		const width = await run(`(() => {
			const entries = Array.from(document.querySelectorAll('.project-entry'));
			return entries.filter(item => item.offsetTop === entries[0].offsetTop).length;
		})()`);
		assert.ok(width > 1 && width < 10);
		assert.ok(
			await run(`(() => {
				const cards = Array.from(document.querySelectorAll('.project'));
				const long = cards.find(card => card.dataset.project.length > 90);
				const heights = cards.map(card => card.closest('.project-entry').offsetHeight);
				return long.querySelector('.project-copy').title === long.dataset.project
					&& Math.max(...heights) < Math.min(...heights) * 1.7;
			})()`),
			'Keep the full project name available without stretching the entire grid row',
		);
		await key('ArrowDown');
		await key('ArrowRight');
		assert.equal(await activeIndex(), 1);
		await key('ArrowDown');
		assert.equal(await activeIndex(), width + 1);
		await key('ArrowUp');
		await key('ArrowLeft');
		assert.equal(await activeIndex(), 0);
		await key('ArrowUp');
		assert.equal(await run('document.activeElement.type'), 'search');
		await click('List view');
		await set(search, '');
		await key('ArrowDown');
		await key('ArrowDown');
		assert.equal(await activeIndex(), 1);
		await key('Escape');
		await click('Grid view');
		assert.equal(await fit(), true);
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
		await set('.quick-pager .page-number', '11');
		assert.equal(await key('Enter'), false);
		assert.equal(await run("document.querySelector('.quick-pager span').textContent"), '11 / 11');
		assert.equal(await run("document.activeElement.matches('.switcher input[type=search]')"), true);
		await set('.quick-pager .page-number', '1');
		await key('Enter');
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
		await rm(rootFile);
		await rm(folder, {recursive: true, force: true});
	}
	await click('zephyr', '#project-nav button');
	await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
	await library();
	console.log(
		'Verified catalog paging, scoped search, folder navigation, keyboard access, file sorting and quick search.',
	);
}
