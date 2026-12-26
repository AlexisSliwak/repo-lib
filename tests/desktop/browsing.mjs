import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';

const id = '11111111-1111-4111-8111-111111111111';
const name = 'tools/atlas';
const longProject = 'tools/' + 'unavailable-dashboard-'.repeat(5) + 'last';
const profilePath = root => path.join(root, 'library', '.repo-lib-profiles', id, name);

export async function setupBrowsing(root) {
	const worktreeRoot = path.join(root, 'projects'),
		libraryRoot = path.join(root, 'library');
	const projects = ['alpha', name, 'zephyr'];
	for (const project of projects) {
		const checkout = path.join(worktreeRoot, project);
		await mkdir(checkout, {recursive: true});
		await mkdir(path.join(libraryRoot, project), {recursive: true});
		execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: checkout});
	}
	// Registered checkouts can be unavailable. They should not block a local check of other projects.
	for (let i = 1; i <= 8; i++) projects.push('unavailable-' + i);
	projects.push(longProject);
	const work = path.join(worktreeRoot, name),
		shared = path.join(libraryRoot, name);
	await mkdir(profilePath(root), {recursive: true});
	await writeFile(
		path.join(root, 'config.json'),
		JSON.stringify({
			schemaVersion: 2,
			worktreeRoot,
			libraryRoot,
			projects,
			profiles: [{id, name: 'Development', project: name, active: true, archived: false}],
		}),
	);
	await writeFile(path.join(shared, '.env'), 'shared-default\n');
	await writeFile(path.join(profilePath(root), '.env'), 'profile-original\n');
	await writeFile(path.join(work, '.env'), 'worktree-local\n');
	await writeFile(path.join(shared, 'readme.local'), 'test-only-content\n');
	await writeFile(path.join(work, 'readme.local'), 'local change\n');
	await writeFile(path.join(shared, 'missing.txt'), 'saved fixture\n');
	await writeFile(path.join(shared, 'tracked.txt'), 'superseded fixture\n');
	await writeFile(path.join(work, 'tracked.txt'), 'in index\n');
	execFileSync('git', ['add', 'tracked.txt'], {cwd: work});
	for (const dir of [work, shared]) await writeFile(path.join(dir, 'same.txt'), 'matches\n');
	await writeFile(path.join(work, 'never-suggested.env'), 'not stored\n');
	await writeFile(path.join(libraryRoot, 'zephyr', 'find-this.toml'), 'cross-project\n');
	await writeFile(path.join(libraryRoot, 'zephyr', 'find-this.yaml'), 'matching file\n');
}

export async function checkBrowsing({scratch, win, run, until, click}) {
	const local = path.join(scratch, 'projects', name),
		shared = path.join(scratch, 'library', name);
	const config = await readFile(path.join(scratch, 'config.json'), 'utf8');
	const setInput = async (selector, value, event = 'input') => {
		await run(
			'{const e=document.querySelector(' +
				JSON.stringify(selector) +
				'); e.value=' +
				JSON.stringify(value) +
				';e.dispatchEvent(new Event(' +
				JSON.stringify(event) +
				'));}',
		);
	};
	const key = async (key, modifier = false) => {
		const meta = process.platform === 'darwin';
		await run(
			'document.activeElement.dispatchEvent(new KeyboardEvent("keydown",' +
				JSON.stringify({key, bubbles: true, cancelable: true, ctrlKey: modifier && !meta, metaKey: modifier && meta}) +
				'))',
		);
	};
	const close = () => until('!document.querySelector("dialog[open]")');
	const ready = () =>
		until(
			'document.querySelector(".profile-select")?.value==="Development" && !!document.querySelector(".file-row") && !document.querySelector("dialog[open]")',
		);
	const rows = () => run('Array.from(document.querySelectorAll(".file-row .path"),el=>el.textContent)');
	const chooseFilter = async id => {
		const tab = 'document.querySelector(".condition-tab.' + id + '")';
		await run(tab + '.click()');
		assert.equal(await run(tab + '.getAttribute("aria-pressed")'), 'true');
	};
	// Resolve color-mix() through Chromium so assertions use the rendered sRGB colors.
	const checkDiffContrast = async () => {
		const ratios = await run(`(() => {
			const ctx = document.createElement('canvas').getContext('2d', {willReadFrequently:true});
			function luminance(color) {
				ctx.fillStyle = color;
				ctx.fillRect(0, 0, 1, 1);
				const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
					const c = byte / 255;
					return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
				});
				return .2126 * r + .7152 * g + .0722 * b;
			}
			return ['add', 'remove'].map(kind => {
				const row = document.querySelector('.comparison .diff-line.' + kind);
				const bg = luminance(getComputedStyle(row).backgroundColor);
				const fg = luminance(getComputedStyle(row.querySelector('.line-no')).color);
				return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
			});
		})()`);
		assert.ok(
			ratios.every(ratio => ratio >= 4.5),
			'Insufficient contrast for diff line numbers: ' + ratios.join(', '),
		);
	};
	const fit = async () => {
		await run('document.fonts.ready.then(()=>true)');
		assert.equal(
			await run(
				"['main','.sidebar','.side-bottom','[data-view=settings]','#quick'].every(s=>{const el=document.querySelector(s);const r=el.getBoundingClientRect();return r.bottom<=window.innerHeight+1&&el.scrollWidth<=el.clientWidth+1})",
			),
			true,
			'Scrollable content and navigation must fit the visible window',
		);
	};
	await until('document.querySelectorAll(".project").length===12');
	win.setSize(840, 580);
	await until('innerWidth<=980');
	await fit();
	assert.equal(await run("document.querySelectorAll('.project-result.unchecked').length"), 12);
	assert.equal(await run("document.querySelectorAll('.project-result.same').length"), 0);
	assert.equal(await run("document.querySelector('.layouts [aria-pressed=true]').title"), 'Grid view');
	await click('List view');
	await fit();
	assert.equal(await run("document.querySelector('.layouts [aria-pressed=true]').title"), 'List view');
	await click('Toggle sidebar');
	assert.equal(await run("document.querySelector('#sidebar').hidden"), true);
	assert.equal(await run("document.querySelector('#toggle-sidebar').getAttribute('aria-expanded')"), 'false');
	assert.equal(await run("document.querySelector('main').getBoundingClientRect().left"), 0);
	const layoutLoaded = once(win.webContents, 'did-finish-load');
	win.reload();
	await layoutLoaded;
	await until('document.querySelectorAll(".project").length===12');
	assert.equal(await run("document.querySelector('#sidebar').hidden"), true);
	assert.equal(await run("document.querySelector('.layouts [aria-pressed=true]').title"), 'List view');
	await click('Toggle sidebar');
	await fit();
	assert.equal(
		await run(
			"document.querySelector('#project-nav').scrollHeight>document.querySelector('#project-nav').clientHeight",
		),
		true,
	);
	await click(longProject, '#project-nav button');
	await until("!document.querySelector('#refresh').disabled && !!document.querySelector('.project-title')");
	await fit();
	assert.equal(await run("document.querySelector('#project-nav [aria-current]').textContent"), longProject);
	assert.equal(await run("document.querySelector('.project-title h1').title"), path.posix.basename(longProject));
	assert.equal(
		await run(`(() => {
		const rect = selector => document.querySelector(selector).getBoundingClientRect();
		const current = rect('#project-nav [aria-current]');
		const nav = rect('#project-nav');
		return current.top >= nav.top && current.bottom <= nav.bottom + 1 && current.height < 70
			&& rect('.project-title .pin').right <= rect('.page-head .tool-actions').left
			&& rect('.page-head .lead').top >= rect('.page-head .tool-actions').bottom;
	})()`),
		true,
		'Long project names must keep the pin beside the title, the path below the actions and the sidebar selection in view',
	);
	await click('Project library', '.nav-item');
	assert.equal(await run("document.querySelector('.layouts [aria-pressed=true]').title"), 'List view');
	await chooseFilter('unchecked');
	assert.equal(await run('document.querySelectorAll(".project").length'), 11);
	await chooseFilter('all');
	await click('Grid view');
	await click('Check projects');
	await click('Stop checking');
	await close();
	await until("document.querySelector('#navigation-status').textContent.includes('stopped')");
	await click('Check projects');
	await until("document.querySelectorAll('.project-result').length===12&&!document.querySelector('dialog[open]')");
	assert.equal(await run("document.querySelectorAll('.project-result.blocked').length"), 9);
	assert.equal(await run("document.querySelectorAll('.project-result.empty-result').length"), 1);
	assert.equal(await run("document.querySelectorAll('.project-result.same').length"), 0);
	assert.equal(await run("document.querySelector('.check-status').innerText.includes('3 of 12 checked')"), true);
	assert.equal(await run("document.querySelector('main').innerText.includes('worktree-local')"), false);
	await fit();
	await chooseFilter('attention');
	assert.equal(await run("document.querySelectorAll('.project').length"), 11);
	await chooseFilter('all');
	await click('4 to review in tools/atlas');
	await ready();
	assert.deepEqual(await rows(), ['.env', 'missing.txt', 'readme.local', 'tracked.txt']);
	assert.deepEqual(
		await run(`Array.from(document.querySelectorAll('.profile-select, .sync-direction, .file-name'))
			.slice(0, 3).map(el => el.getAttribute('aria-label'))`),
		['Active profile', 'Refresh stored', 'Restore'],
		'Project controls should precede file rows in keyboard navigation.',
	);
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.sync-direction span'), el => el.innerText)"), [
		'Worktree → Library',
		'Library → Worktree',
	]);
	assert.equal(await run("document.querySelector('.condition-tab.attention').getAttribute('aria-pressed')"), 'true');
	assert.equal(await run("document.body.innerText.includes('profile-original')"), false);
	await chooseFilter('all');
	assert.equal((await rows()).length, 5);
	await click('Project library', '.nav-item');
	// The old count is a shortcut to a fresh check. A project that now matches must not open an empty filter.
	const zephyr = path.join(scratch, 'projects', 'zephyr');
	await writeFile(path.join(zephyr, 'find-this.toml'), 'cross-project\n');
	await writeFile(path.join(zephyr, 'find-this.yaml'), 'matching file\n');
	await click('2 to review in zephyr');
	await until("document.querySelectorAll('.file-condition.same').length===2");
	assert.equal(await run("document.querySelector('.condition-tab.all').getAttribute('aria-pressed')"), 'true');
	assert.equal(await run("document.querySelector('.condition-tab.attention, dialog[open]')===null"), true);
	assert.equal(await run("document.body.textContent.includes('cross-project')"), false);
	await click('Project library', '.nav-item');
	await chooseFilter('same');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.project h3'), el=>el.textContent)"), ['zephyr']);
	await chooseFilter('all');
	await setInput('main input[type=search]', 'find-this');
	assert.equal(await run('document.querySelectorAll(".project").length'), 1);
	assert.equal(await run('document.querySelector(".file-match .path").textContent'), 'find-this.toml');
	await click('List view');
	await fit();
	assert.equal(
		await run(
			"document.querySelector('.project-result').getBoundingClientRect().right > document.querySelector('.project-meta').getBoundingClientRect().right",
		),
		true,
		'The file match must leave the project status in the last column',
	);
	await click('Grid view');
	assert.equal(await run('document.querySelector(".file-match .path").textContent'), 'find-this.toml');
	await run('document.querySelector(".project").click()');
	await until('!!document.querySelector(".file-row")');
	assert.deepEqual(await rows(), ['find-this.toml', 'find-this.yaml']);
	assert.equal(await run('document.querySelector("main input").value'), 'find-this');
	await key('k', true);
	await until('!!document.querySelector(".switcher[open]")');
	await setInput('.switcher input', 'nothing-like-this');
	await key('Enter');
	assert.equal(await run('!!document.querySelector(".switcher[open]")'), true);
	await key('Escape');
	await close();
	assert.equal(await run('document.querySelectorAll(".switcher").length'), 0);
	await run('document.querySelector("#quick").click()');
	await setInput('.switcher input', 'atlas');
	await key('ArrowDown');
	await key('ArrowUp');
	assert.equal(
		await run('document.querySelector(".quick-option[aria-selected=true] .option-title").innerText'),
		'tools/atlas',
	);
	await key('Enter');
	await ready();
	await fit();
	assert.equal(await run("document.querySelector('.file-row').getBoundingClientRect().bottom<=innerHeight"), true);
	assert.equal(await run("document.querySelectorAll('.file-condition.tracked').length"), 1);
	assert.equal(await run("document.querySelectorAll('.file-condition.different').length"), 2);
	assert.equal(await run("document.querySelectorAll('.file-condition.missing').length"), 1);
	assert.equal(await run("document.querySelectorAll('.file-condition.same').length"), 1);
	assert.equal(await run("document.body.innerText.includes('never-suggested.env')"), false);
	await run("document.querySelector('.project-title .pin').click()");
	await until("document.querySelector('#project-nav .side-label').textContent==='Pinned'");
	await run("document.querySelector('.condition-tab.different').click()");
	assert.deepEqual(await rows(), ['.env', 'readme.local']);
	await setInput('.scope-filter', 'profile', 'change');
	assert.deepEqual(await rows(), ['.env']);
	await setInput('.scope-filter', 'shared', 'change');
	assert.deepEqual(await rows(), ['readme.local']);
	await setInput('main input[type=search]', '.env');
	assert.deepEqual(await rows(), []);
	await click('Clear filters');
	assert.equal(await run("document.querySelector('.scope-filter').value"), 'all');
	assert.equal(await run("document.querySelector('.condition-tab.all').getAttribute('aria-pressed')"), 'true');
	assert.equal(await run('document.activeElement.type'), 'search');
	assert.equal((await rows()).length, 5);
	// A missing shared file can still seed a named profile without a worktree write.
	await click('missing.txt', '.file-name');
	await click('Customize', '[aria-label="Customize missing.txt"]');
	await until("document.querySelector('.profile-review')?.textContent.includes('shared')");
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	await assert.rejects(readFile(path.join(local, 'missing.txt')), {code: 'ENOENT'});
	await assert.rejects(readFile(path.join(profilePath(scratch), 'missing.txt')), {code: 'ENOENT'});
	assert.equal(await readFile(path.join(shared, 'missing.txt'), 'utf8'), 'saved fixture\n');
	await writeFile(path.join(local, '.env'), 'new local value\n');
	await click('Compare', '[aria-label="Compare .env"]');
	await until("document.querySelector('.comparison .diff-empty')?.innerText.includes('unavailable')");
	assert.equal(await run("document.querySelector('.comparison').innerText.includes('profile-original')"), false);
	assert.equal(await run("document.querySelector('.comparison').innerText.includes('Review restore')"), false);
	await click('Reload project', '.comparison button');
	await close();
	await until("!document.querySelector('#refresh').disabled && !!document.querySelector('.file-row')");
	await ready();
	await click('Compare', '[aria-label="Compare .env"]');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent==='profile-original'");
	await checkDiffContrast();
	assert.equal(
		await run("document.querySelector('.comparison .diff-line.remove code').textContent"),
		'new local value',
	);
	assert.equal(await run("document.querySelector('.comparison').innerText.includes('shared-default')"), false);
	await key('k', true);
	assert.equal(await run("!!document.querySelector('.switcher')"), false);
	await click('Split', '.comparison button');
	await until('!!document.querySelector(".comparison .diff-pair")');
	await click('Review refresh', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent==='1 of 3 selected'");
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths input:checked'),el=>el.value)"), [
		'.env',
	]);
	assert.equal(await run('document.body.textContent.includes("profile-original")'), false);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	assert.equal(await readFile(path.join(profilePath(scratch), '.env'), 'utf8'), 'new local value\n');
	assert.equal(await readFile(path.join(shared, '.env'), 'utf8'), 'shared-default\n');
	assert.equal(await readFile(path.join(shared, 'readme.local'), 'utf8'), 'test-only-content\n');
	assert.equal(await readFile(path.join(shared, 'tracked.txt'), 'utf8'), 'superseded fixture\n');
	// A file appearing since the preview changes a creation into an overwrite.
	await click('View saved', '.file-row button');
	await until("document.querySelector('.comparison .diff-sides')?.textContent.includes('No file')");
	await writeFile(path.join(local, 'missing.txt'), 'another editor\n');
	await click('Review restore', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent==='0 of 3 selected'");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	assert.equal(await readFile(path.join(local, 'missing.txt'), 'utf8'), 'another editor\n');
	await rename(path.join(local, 'missing.txt'), path.join(scratch, 'editor-copy'));
	await run("document.querySelector('#refresh').click()");
	await until("!document.querySelector('#refresh').disabled && !!document.querySelector('.file-condition.missing')");
	await click('View saved', '.file-row button');
	await until("document.querySelector('.comparison .diff-sides')?.textContent.includes('No file')");
	assert.equal(await run("document.querySelector('.comparison').innerText.includes('Review refresh')"), false);
	await click('Review restore', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent==='1 of 3 selected'");
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths input:checked'),el=>el.value)"), [
		'missing.txt',
	]);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	assert.equal(await readFile(path.join(local, 'missing.txt'), 'utf8'), 'saved fixture\n');
	assert.equal(await readFile(path.join(local, 'readme.local'), 'utf8'), 'local change\n');
	assert.equal(await readFile(path.join(shared, 'tracked.txt'), 'utf8'), 'superseded fixture\n');
	// Replanning never broadens one file into unrelated changes or an index cleanup.
	await click('Compare', '[aria-label="Compare readme.local"]');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent==='test-only-content'");
	execFileSync('git', ['add', 'readme.local'], {cwd: local});
	await click('Review refresh', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent==='0 of 2 selected'");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	assert.equal(await run("document.querySelector('.focus-notice').textContent.includes('Nothing is checked')"), true);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	assert.equal(await readFile(path.join(shared, 'readme.local'), 'utf8'), 'test-only-content\n');
	assert.equal(await readFile(path.join(shared, 'tracked.txt'), 'utf8'), 'superseded fixture\n');
	// A removed override must never silently preselect a write to Shared.
	await writeFile(path.join(local, '.env'), 'another change\n');
	await run("document.querySelector('#refresh').click()");
	await until("!document.querySelector('#refresh').disabled && !!document.querySelector('.compare-file')");
	await click('Compare', '[aria-label="Compare .env"]');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent==='new local value'");
	await rename(path.join(profilePath(scratch), '.env'), path.join(scratch, 'old-override'));
	await click('Review refresh', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent==='0 of 3 selected'");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await ready();
	assert.equal(await readFile(path.join(shared, '.env'), 'utf8'), 'shared-default\n');
	await click('Backups', '#backups');
	assert.equal(await run("document.querySelector('#backups').getAttribute('aria-current')"), 'page');
	await click('Preferences', '.settings-tab');
	assert.equal(await run("document.querySelector('.nav-item[aria-current]').textContent.trim()"), 'Workspace details');
	await click('Session activity');
	assert.doesNotMatch(
		await run("document.querySelector('main').innerText"),
		/new local value|profile-original|saved fixture|shared-default/,
	);
	await key('k', true);
	await setInput('.switcher input', 'appearance');
	await key('Enter');
	await until('!!document.querySelector("#appearance")');
	await setInput('#appearance', 'Light', 'change');
	await until("document.documentElement.dataset.theme==='Light'");
	await fit();
	const loaded = once(win.webContents, 'did-finish-load');
	win.reload();
	await loaded;
	await ready();
	assert.equal(await run('document.documentElement.dataset.theme'), 'Light');
	await click('Compare', '[aria-label="Compare .env"]');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent==='shared-default'");
	await checkDiffContrast();
	await click('Close', '.comparison button');
	await close();
	assert.equal(await run("document.querySelector('#project-nav .side-label').textContent"), 'Pinned');
	await click('Project library');
	await chooseFilter('pinned');
	assert.equal(await run('document.querySelectorAll(".project").length'), 1);
	await run("document.querySelector('.project-entry .pin').click()");
	await until("document.querySelectorAll('.project').length===0");
	assert.equal(await run("document.activeElement.classList.contains('pinned')"), true);
	await click('Clear filters');
	assert.equal(await run('document.querySelectorAll(".project").length'), 12);
	const preferences = await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8');
	assert.doesNotMatch(
		preferences,
		/checkProject|atlas|readme\.local|find-this|\.env|saved fixture|new local value|Development/,
	);
	assert.equal(await readFile(path.join(scratch, 'config.json'), 'utf8'), config);
	console.log(
		'Verified project checks, filters, pins, switching, appearance, preview privacy and focused refresh and restore.',
	);
}
