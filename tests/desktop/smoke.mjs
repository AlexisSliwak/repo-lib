import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {app, BrowserWindow, dialog, safeStorage} from 'electron';
import {setupBrowsing, checkBrowsing} from './browsing.mjs';
import {checkDesktopControls} from './controls.mjs';
import {checkProjects} from './projects.mjs';
import {checkWorkspaces} from './workspaces.mjs';
import {checkCatalog} from './catalog.mjs';
import {checkReview} from './review.mjs';
import {checkTransferReview} from './transfer-review.mjs';
import {checkActivity} from './activity.mjs';
import {checkRecovery} from './recovery.mjs';
import {updateFixture} from './updates.mjs';

// The parent owns this temporary synthetic configuration. Never launch the harness against a user workspace.
const scratch = process.env.REPO_LIB_TEST_ROOT;
if (!scratch || process.env.REPO_LIB_CONFIG !== path.join(scratch, 'config.json'))
	throw new Error('A disposable test profile is required.');
// A developer's automation credential never belongs in the synthetic desktop scenario.
delete process.env.REPO_LIB_KEY_FILE;
app.setName('Repo Lib');
app.disableHardwareAcceleration();
// Never access a developer’s personal OS keychain from the smoke suite.
safeStorage.isAsyncEncryptionAvailable = async () => false;
const library = path.join(scratch, 'library');
const worktree = path.join(scratch, 'worktree');
const project = path.join(worktree, 'field-notes');
const filename = path.join(project, 'notes.env');
const stored = path.join(library, 'field-notes', 'notes.env');
let selection = [];
dialog.showOpenDialog = async () => ({canceled: !selection.length, filePaths: selection});
async function smoke() {
	const browsing = process.env.REPO_LIB_TEST_MODE === 'browsing';
	globalThis.fetch = async () => {
		throw new Error('Unexpected network request during a local test.');
	};
	const mode = process.env.REPO_LIB_TEST_MODE;
	if (browsing || mode === 'consent' || mode === 'recovery') await setupBrowsing(scratch);
	const updates = ['consent', 'download', 'postpone'].includes(mode) ? await updateFixture(mode, scratch) : undefined;
	const uninstall = mode === 'keep-data' || mode === 'delete-data';
	if (uninstall) {
		app.commandLine.appendSwitch('review-uninstall');
		dialog.showMessageBox = async options => {
			assert.equal(BrowserWindow.getAllWindows().length, 0);
			assert.equal(options.defaultId, 0);
			assert.equal(options.cancelId, 0);
			assert.deepEqual(options.buttons, ['Keep data', 'Delete data']);
			assert.match(options.detail, /preferences.*diagnostics.*backups/);
			await writeFile(path.join(scratch, mode), 'reviewed', {flag: 'wx'});
			return {response: mode === 'delete-data' ? 1 : 0};
		};
		dialog.showErrorBox = () => app.exit(1);
	}
	await import(pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'desktop/main.js')).href);
	if (uninstall) return;
	await app.whenReady();
	assert.equal(app.commandLine.hasSwitch('no-sandbox'), false, 'Desktop checks require the Chromium sandbox.');
	let win;
	for (let i = 0; !win && i < 100; i++) {
		win = BrowserWindow.getAllWindows()[0];
		if (!win) await delay(50);
	}
	assert.ok(win);
	const run = async expression => {
		try {
			return await win.webContents.executeJavaScript(expression, true);
		} catch (error) {
			throw new Error(`Renderer check failed: ${expression}`, {cause: error});
		}
	};
	async function until(condition) {
		for (let i = 0; i < 200; i++) {
			if (await run(condition)) return;
			await delay(40);
		}
		throw new Error(`Desktop did not reach ${condition}\n${await run('document.body.innerText.slice(-1500)')}`);
	}
	async function click(label, selector = 'button') {
		const find = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(b=>(b.textContent.trim()===${JSON.stringify(label)} || b.getAttribute('aria-label')===${JSON.stringify(label)}) && !b.disabled && b.getClientRects().length && (!document.querySelector('dialog[open]') || b.closest('dialog')))`;
		await until(`(() => {const b=${find}; if (!b) return false; b.click(); return true;})()`);
	}
	async function input(value) {
		await until("document.querySelector('#question-value')?.tagName === 'INPUT'");
		await run(
			`{const e=document.querySelector('#question-value'); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input'));}`,
		);
		await click('Continue', 'dialog button');
	}
	if (updates) {
		await updates({run, click, until, win});
		return;
	}
	if (process.env.REPO_LIB_TEST_MODE !== 'resume') {
		await until("document.querySelector('#update-consent')?.hidden===false");
		assert.match(
			await run("document.querySelector('#update-consent').innerText"),
			/GitHub.*at launch and every six hours/,
		);
		await click('No thanks');
		await until("document.querySelector('#update-consent').hidden && !document.querySelector('#refresh').disabled");
	}
	if (mode === 'projects') {
		await checkProjects({
			scratch,
			win,
			run,
			until,
			click,
			input,
			select: paths => {
				selection = paths;
			},
		});
		app.quit();
		return;
	}
	if (mode === 'workspaces') {
		await checkWorkspaces({
			scratch,
			win,
			run,
			until,
			click,
			input,
			select: folder => {
				selection = [folder];
			},
		});
		app.quit();
		return;
	}
	if (mode === 'recovery') {
		await checkRecovery({scratch, win, run, until, click, input});
		await click('Workspace details');
		await click('Help & logs');
		const file = path.join(scratch, 'profile', 'repo-lib-desktop.json');
		await writeFile(path.join(scratch, 'profile', 'other-installation'), 'untouched');
		let reviews = 0;
		// Let the renderer acknowledge the click before the native decision can close its frame.
		const deletion = Promise.withResolvers();
		dialog.showMessageBox = async (_owner, options) => {
			assert.equal(options.defaultId, 0);
			assert.equal(options.cancelId, 0);
			assert.deepEqual(options.buttons, ['Keep data', 'Delete data and quit']);
			assert.match(options.detail, /preferences.*diagnostics.*backups/);
			reviews++;
			assert.ok(reviews <= 2);
			return reviews === 1 ? {response: 0} : deletion.promise;
		};
		const before = await readFile(file);
		for (const expected of [1, 2]) {
			await click('Review deletion…');
			for (let i = 0; i < 100 && reviews < expected; i++) await delay(20);
			assert.equal(reviews, expected);
			assert.deepEqual(await readFile(file), before);
		}
		deletion.resolve({response: 1});
		return;
	}
	if (browsing) {
		await checkBrowsing({scratch, win, run, until, click});
		await checkTransferReview({run});
		await checkCatalog({scratch, win, run, until, click});
		await checkReview({scratch, win, run, until, click});
		app.quit();
		return;
	}
	if (process.env.REPO_LIB_TEST_MODE === 'resume') {
		await until(
			"document.querySelector('main h1')?.textContent==='field-notes' && document.querySelector('.profile-select')?.value==='Preview'",
		);
		assert.equal(await run("!!document.querySelector('dialog[open]')"), false);
		assert.equal(await run("document.querySelector('#update-consent').hidden"), true);
		const saved = JSON.parse(await readFile(path.join(scratch, 'bounds.json'), 'utf8'));
		const {width, height} = win.getNormalBounds();
		assert.ok(
			Math.abs(saved.width - width) < 3 && Math.abs(saved.height - height) < 3,
			'Restore the previous normal window size',
		);
		assert.equal(await readFile(filename, 'utf8'), 'STAGE=staging\n');
		console.log('Desktop restart verified from Updates with the saved project, profile and window size.');
		app.quit();
		return;
	}
	await until("document.querySelector('.setup-panel h1')?.textContent === 'Keep the files Git leaves out.'");
	assert.match(
		await run("document.querySelector('.setup-warning').innerText"),
		/unencrypted.*outside every Git checkout/,
	);
	assert.equal(await run('typeof window.require'), 'undefined');
	const {version} = JSON.parse(await readFile(path.join(process.env.REPO_LIB_TEST_APP, 'package.json'), 'utf8'));
	assert.equal(await run("document.querySelector('meta[name=repo-lib-version]').content"), version);
	assert.equal(
		await run("document.querySelector('.brand .channel')?.title ?? null"),
		version.includes('-nightly-') ? version : null,
	);
	const [width, height] = win.getSize();
	const originalViewport = await run('window.innerWidth');
	win.setSize(840, 580);
	await until('window.innerWidth <= 980');
	await run('document.fonts.ready.then(()=>true)');
	assert.equal(
		await run(`[...document.querySelectorAll('.brand, .brand span')].every(element =>
			element.scrollWidth <= element.clientWidth &&
			(!element.matches('span') || element.offsetHeight <= ['lineHeight','paddingTop','paddingBottom'].reduce((total,key)=>total+parseFloat(getComputedStyle(element)[key]),1))
		)`),
		true,
		'The app name and release channel must fit at the smallest window size.',
	);
	assert.equal(
		await run(`[...document.querySelectorAll('.setup-choice, .setup-vault, .setup-warning')].every(el => {
			const box = el.getBoundingClientRect();
			return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
		})`),
		true,
		'Setup, encrypted library options and the plaintext warning must be visible together.',
	);
	win.setSize(width, height);
	await until(`Math.abs(window.innerWidth - ${originalViewport}) < 2`);
	if (process.env.REPO_LIB_TEST_SCREENSHOT) {
		win.show();
		await run('document.fonts.ready.then(()=>true)');
		await delay(500);
		await writeFile(process.env.REPO_LIB_TEST_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
	}
	await click('Set up library');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	assert.match(await run("document.querySelector('#question-value').selectedOptions[0].textContent"), /\bencrypted\b/i);
	await run(
		"{const mode=document.querySelector('#question-value');mode.value='empty';mode.dispatchEvent(new Event('change'));}",
	);
	assert.match(await run("document.querySelector('#question-hint').innerText"), /one project at a time/u);
	await run(
		"{const mode=document.querySelector('#question-value');mode.value='existing';mode.dispatchEvent(new Event('change'));}",
	);
	assert.match(await run("document.querySelector('#question-hint').innerText"), /Scan your projects folder/u);
	await click('Continue', 'dialog button');
	await until("document.querySelector('#question-hint')?.innerText.includes('unencrypted')");
	await input(library);
	await until("document.querySelector('#question-hint')?.innerText.includes('separate from the library')");
	await input(worktree);
	await until("document.querySelector('.prompt-title')?.innerText.includes('Create your local library')");
	const preview = await run("document.querySelector('.prompt-title').textContent");
	assert.ok(preview.includes(library) && preview.includes(worktree));
	assert.equal(await run('document.activeElement.textContent'), 'No');
	await click('Edit entries', 'dialog button');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	assert.equal(await run("document.querySelector('#question-value').value"), 'create');
	await run(
		"{const mode=document.querySelector('#question-value');mode.value='existing';mode.dispatchEvent(new Event('change'));}",
	);
	await click('Continue', 'dialog button');
	for (const value of [library, worktree]) {
		await until(`document.querySelector('#question-value')?.value===${JSON.stringify(value)}`);
		await click('Continue', 'dialog button');
	}
	await until("document.querySelector('.prompt-title')?.innerText.includes('Create your local library')");
	assert.equal(await run("document.querySelector('.prompt-title').textContent"), preview);
	assert.equal(await run('document.activeElement.textContent'), 'No');
	await click('Create library', 'dialog button');
	await until("document.querySelector('dialog[open]').innerText.includes('Yes, continue')");
	assert.equal(await run("document.querySelector('dialog[open]').innerText.includes('Edit entries')"), false);
	await click('Yes, continue', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('.project h3')?.textContent==='field-notes'");
	await run("document.querySelector('.project').click()");
	await until("document.querySelector('main')?.innerText.includes('No stored files yet')");
	selection = [filename];
	await click('Add files');
	await until("document.querySelector('.review-paths li')?.textContent === 'notes.env'");
	assert.equal(await run("document.querySelector('.review-roots code:last-child')?.textContent"), project);
	assert.equal(await run("document.querySelector('.review-tally.create strong').textContent"), '1 of 1');
	assert.equal(await run("document.querySelector('.review-tally.create span').textContent"), 'New library copies');
	assert.equal(
		await run("document.querySelector('#operation-prompt').innerText.includes('original test data')"),
		false,
	);
	await click('notes.env', '.diff-file');
	await until("document.querySelector('.diff-line.add code')?.textContent === 'original test data'");
	await run('document.querySelector(\'[aria-label="Hide file contents"]\').click()');
	await until("!document.querySelector('#operation-prompt').innerText.includes('original test data')");
	assert.equal(await run('document.activeElement.textContent'), 'notes.env');
	assert.equal(await run("document.querySelector('.review-overview h3').textContent"), 'Selected changes');
	await expectMissing(stored);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await expectMissing(stored);
	await click('Add files');
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), 'original test data\n');
	await until("document.querySelector('.row .path')?.textContent==='notes.env'");
	await writeFile(filename, 'changed in worktree\n');
	await click('Refresh stored');
	await until("document.querySelector('#operation-prompt')?.innerText.includes('Overwrite')");
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), 'original test data\n');
	await click('Restore');
	await until("document.querySelector('.review-heading h3')?.textContent === 'Overwrite in worktree'");
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-root span'),el=>el.textContent)"), [
		'From library',
		'To worktree',
	]);
	await click('notes.env', '.diff-file');
	await until(
		"document.querySelector('.diff-line.remove code')?.textContent === 'changed in worktree' && document.querySelector('.diff-line.add code')?.textContent === 'original test data'",
	);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(filename, 'utf8'), 'original test data\n');
	const newFile = 'draft.md';
	await writeFile(path.join(project, newFile), 'new fixture');
	const storedSettings = '# Workspace settings\nEDITOR=code\nEXPORT_FORMAT=txt\n';
	const refreshedSettings = '# Workspace settings\nEDITOR=code\nEXPORT_FORMAT=markdown\nWRAP_LINES=true\n';
	await writeFile(stored, storedSettings);
	await writeFile(filename, refreshedSettings);
	const trackedCopy = path.join(library, 'field-notes', '.gitignore');
	await writeFile(trackedCopy, 'previously private');
	await click('Discover new');
	await until("document.querySelector('.review-paths li')?.textContent === 'draft.md'");
	assert.equal(await run('document.activeElement?.textContent'), 'Cancel');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths li'), el => el.textContent)"), [
		newFile,
	]);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), storedSettings);
	assert.equal(await readFile(trackedCopy, 'utf8'), 'previously private');
	assert.equal(await readFile(path.join(library, 'field-notes', newFile), 'utf8'), 'new fixture');
	await click('Refresh stored');
	await until("document.querySelectorAll('.review-group').length === 2");
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths li'), el => el.textContent)"), [
		'notes.env',
		'.gitignore',
	]);
	assert.equal(await readFile(trackedCopy, 'utf8'), 'previously private');
	await run('document.querySelector(\'input[aria-label="Include .gitignore"]\').click()');
	assert.equal(await run("document.querySelector('.selection-count').textContent"), '1 of 2 selected');
	assert.equal(await run("document.querySelector('.review-tally.replace strong').textContent"), '1 of 1');
	assert.equal(await run("document.querySelector('.review-tally.remove strong').textContent"), '0 of 1');
	assert.equal(await run("document.querySelector('.review-bulk input').indeterminate"), true);
	await click('.gitignore', '.diff-file');
	await until("document.querySelector('.diff-line.remove code')?.textContent.includes('previously private')");
	assert.equal(await run('document.querySelector(\'input[aria-label="Include .gitignore"]\').checked'), false);
	await click('notes.env', '.diff-file');
	await until("document.querySelector('.diff-stats')?.textContent === '+2−1'");
	await click('Split', '.diff-layout button');
	await until(
		"document.querySelector('.diff-pair .remove code')?.textContent === 'EXPORT_FORMAT=txt' && document.querySelector('.diff-pair .add code')?.textContent === 'EXPORT_FORMAT=markdown'",
	);
	if (process.env.REPO_LIB_TEST_REVIEW_SCREENSHOT) {
		await run('document.fonts.ready.then(()=>true)');
		await writeFile(process.env.REPO_LIB_TEST_REVIEW_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
	}
	await click('Unified', '.diff-layout button');
	await until("document.querySelectorAll('.diff-code.unified .diff-line').length === 5");
	await click('Apply 1 change', 'dialog button');
	await until("document.querySelector('.summary-counts')?.innerText.includes('1 left out')");
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	assert.equal(await readFile(path.join(library, 'field-notes', newFile), 'utf8'), 'new fixture');
	assert.equal(await readFile(trackedCopy, 'utf8'), 'previously private');
	await click('Refresh stored');
	await until(
		"document.querySelectorAll('.diff-file').length === 1 && document.querySelector('.diff-file').textContent === '.gitignore'",
	);
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-root span'),el=>el.textContent)"), [
		'Worktree',
		'Library',
	]);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	await expectMissing(trackedCopy);
	await click('Refresh stored');
	await until(
		"document.querySelector('.profile-feedback strong')?.textContent === 'No private-file changes' && !document.querySelector('dialog[open]')",
	);
	await click('Session activity');
	await until("document.querySelectorAll('.activity-item').length===9");
	assert.equal(await run("document.querySelector('main').innerText.includes('EXPORT_FORMAT=markdown')"), false);
	assert.ok(await run("document.querySelector('.activity-item .pill.cancelled') !== null"));
	await checkActivity({run, click, until});
	const newProject = path.join(worktree, 'second-project');
	await mkdir(newProject);
	execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: newProject});
	selection = [newProject];
	await click('Project library');
	await click('Add project');
	await click('Done', 'dialog button');
	await until(
		"document.querySelector('main h1')?.textContent==='second-project' && document.querySelector('main').innerText.includes('No stored files yet')",
	);
	const secondLibrary = path.join(library, 'second-project');
	await Promise.all(
		Array.from({length: 62}, (_, index) => writeFile(path.join(secondLibrary, `note-${index + 1}.txt`), 'fixture')),
	);
	await run("document.querySelector('#refresh').click()");
	await until(
		"document.querySelectorAll('.row').length===60 && document.querySelector('.row .path')?.textContent==='note-1.txt'",
	);
	await click('Next');
	await until(
		"document.querySelectorAll('.row').length===2 && document.querySelector('.row .path')?.textContent==='note-61.txt'",
	);
	await click('A–Z');
	await until("document.querySelector('.row .path')?.textContent==='note-62.txt'");
	await click('Next');
	await until(
		"document.querySelectorAll('.row').length===2 && document.querySelector('.row .path')?.textContent==='note-2.txt'",
	);
	await run(
		"const search=document.querySelector('input[type=search]'); search.value='NOTE-17'; search.dispatchEvent(new Event('input'))",
	);
	await until(
		"document.querySelectorAll('.row').length===1 && document.querySelector('.row .path')?.textContent==='note-17.txt'",
	);
	await click('Restore');
	await until("!!document.querySelector('.diff-filter')");
	assert.equal(await run("document.querySelector('.review-tally.create strong').textContent"), '62 of 62');
	await click('note-1.txt', '.diff-file');
	await until("document.querySelector('.diff-line.add code')?.textContent.includes('fixture')");
	await run("document.querySelector('.review-bulk input').click()");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	await click('Next', 'dialog .pager button');
	assert.equal(await run("document.querySelector('.diff-content').innerText.includes('fixture')"), false);
	assert.equal(await run("document.querySelector('.review-tally.create strong').textContent"), '0 of 62');
	const lastPageName = await run("document.querySelector('.diff-file').textContent");
	await run("document.querySelector('.review-paths input').click()");
	await run(
		"const filter=document.querySelector('.diff-filter'); filter.value='NOTE-17'; filter.dispatchEvent(new Event('input'))",
	);
	await until("document.querySelectorAll('.diff-file').length === 1");
	assert.equal(await run("document.querySelector('.review-bulk').innerText.trim()"), 'Select matching files');
	await run("document.querySelector('.review-bulk input').click()");
	await click('note-17.txt', '.diff-file');
	await until("document.querySelector('.diff-line.add code')?.textContent.includes('fixture')");
	await run(
		"document.querySelector('.diff-filter').value='no such file'; document.querySelector('.diff-filter').dispatchEvent(new Event('input'))",
	);
	await until(
		"document.querySelector('.review-bulk input').disabled && document.querySelectorAll('.diff-file').length === 0",
	);
	assert.equal(await run("document.querySelector('.selection-count').textContent"), '2 of 62 selected');
	assert.equal(await run("document.querySelector('.hidden-selection').textContent"), '2 selected out of view');
	assert.equal(await run("document.querySelector('.review-tally.create strong').textContent"), '2 of 62');
	assert.equal(await run("document.querySelector('#operation-prompt').textContent.includes('fixture')"), false);
	await click('Show selected', 'dialog button');
	assert.deepEqual(
		await run("Array.from(document.querySelectorAll('.review-paths input'),box=>[box.value,box.checked])"),
		[
			['note-17.txt', true],
			[lastPageName, true],
		],
	);
	assert.equal(await run("document.querySelector('.hidden-selection').textContent"), '');
	await click('Show all', 'dialog button');
	assert.equal(await run("document.querySelector('.hidden-selection').textContent"), '1 selected out of view');
	await click('Apply 2 changes', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(path.join(newProject, 'note-17.txt'), 'utf8'), 'fixture');
	assert.equal(await readFile(path.join(newProject, lastPageName), 'utf8'), 'fixture');
	await expectMissing(path.join(newProject, 'note-1.txt'));
	const child = path.join(newProject, 'child');
	await mkdir(child);
	execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: child});
	const childFile = path.join(child, 'private.md');
	const childCopy = path.join(secondLibrary, 'child', 'private.md');
	await writeFile(childFile, 'child-owned document');
	selection = [child];
	await click('Add folder');
	await until("document.querySelector('#operation-state')?.textContent === 'No private-file changes'");
	await click('Done', 'dialog button');
	await expectMissing(childCopy);
	await click('Project library');
	await click('Add project');
	await click('Done', 'dialog button');
	await until("document.querySelector('main h1')?.textContent === 'child'");
	selection = [childFile];
	await click('Add files');
	await until("document.querySelector('.review-paths li')?.textContent === 'private.md'");
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(childCopy, 'utf8'), 'child-owned document');
	await click('second-project', '#project-nav button');
	await until(
		"document.querySelector('main h1')?.textContent === 'second-project' && !!document.querySelector('main input[type=search]')",
	);
	await run(
		"const paths=document.querySelector('main input[type=search]'); paths.value='private.md'; paths.dispatchEvent(new Event('input'))",
	);
	await until("document.querySelector('main')?.innerText.includes('No matches')");
	await click('Workspace details');
	for (const [id, value] of [
		['review-selection', 'none'],
		['review-layout', 'Split'],
	]) {
		await run(
			`{const el=document.getElementById(${JSON.stringify(id)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change'));}`,
		);
	}
	await until("document.querySelector('.preference-status')?.textContent==='Saved on this device'");
	win.reload();
	await until(
		"document.querySelector('main h1')?.textContent==='second-project' && document.querySelector('main input[type=search]')?.value===''",
	);
	assert.equal(await run("!!document.querySelector('dialog[open]')"), false);
	await click('Restore');
	await until("document.querySelector('.selection-count')?.textContent === '0 of 60 selected'");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	await run("document.querySelector('.diff-file').click()");
	await until("!!document.querySelector('.diff-code.split')");
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');

	const fixtureGit = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', windowsHide: true}).trim();
	const fixture = path.join(scratch, 'fixture-source');
	const upstream = path.join(scratch, 'source.git');
	const backup = path.join(scratch, 'mirror.git');
	await mkdir(fixture);
	fixtureGit(fixture, 'init', '-q', '-b', 'main');
	fixtureGit(
		fixture,
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=test@example.invalid',
		'commit',
		'-qm',
		'initial',
		'--allow-empty',
	);
	for (const repo of [upstream, backup]) fixtureGit(scratch, 'clone', '-q', '--bare', fixture, repo);

	await click('Project library');
	await click('Clone repository');
	await until("document.querySelector('#question-hint')?.innerText.includes('local Git repository')");
	selection = [];
	await click('Browse…', '#operation button');
	assert.equal(await run("document.querySelector('#question-value').value"), '');
	selection = [upstream];
	await click('Browse…', '#operation button');
	await until("document.querySelector('#question-value').value === " + JSON.stringify(upstream));
	await input(pathToFileURL(upstream).href);
	await until("document.querySelector('#question-hint')?.innerText.includes('new folder')");
	assert.equal(await run("document.querySelector('#operation-prompt .input-row') === null"), true);
	await input('remote-project');
	await click('Clone repository', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main h1')?.textContent === 'remote-project'");
	await click('Repository settings');
	await until("document.querySelector('main').innerText.includes('origin/main')");
	assert.match(await run("document.querySelector('.branch-distance').textContent"), /Up to date.*No fetch/);
	const cloned = path.join(worktree, 'remote-project');
	for (let i = 0; i < 6; i++)
		fixtureGit(cloned, 'remote', 'add', 'team-' + i, pathToFileURL(path.join(scratch, 'team-' + i + '.git')).href);
	await click('Add remote');
	await input('backup');
	await input(pathToFileURL(backup).href);
	await click('Add remote', 'dialog button');
	await click('Done', 'dialog button');
	await until("!!document.querySelector('.remote-filter input')");
	const shownRemotes = () => run("Array.from(document.querySelectorAll('.fetch-url strong'), e=>e.textContent)");
	const filterRemotes = value =>
		run(`{
		const filter = document.querySelector('.remote-filter select');
		filter.value = ${JSON.stringify(value)};
		filter.dispatchEvent(new Event('change'));
	}`);
	await filterRemotes('branch');
	assert.deepEqual(await shownRemotes(), ['origin']);
	assert.equal(await run("document.querySelector('.branch-remote').textContent"), 'Branch remote');
	await click('Clear filters', '.remote-filter button');
	await run(`{
		const search = document.querySelector('.remote-filter input');
		search.value='TEAM-5 .git';
		search.dispatchEvent(new Event('input'));
	}`);
	assert.deepEqual(await shownRemotes(), ['team-5']);
	await run(
		"document.querySelector('.remote-filter input').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'}))",
	);
	assert.equal(await run("document.activeElement.querySelector('strong')?.textContent"), 'team-5');
	await run("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
	assert.equal(await run("document.activeElement.matches('.remote-filter input')"), true);
	await click('Check again');
	await until("document.querySelector('.remote-filter input')?.value==='TEAM-5 .git'");
	assert.deepEqual(await shownRemotes(), ['team-5']);
	await filterRemotes('source');
	assert.deepEqual(await shownRemotes(), []);
	assert.match(await run("document.querySelector('.remote-filter').textContent"), /No matching/);
	await run(
		"document.querySelector('.remote-filter input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))",
	);
	assert.deepEqual(await shownRemotes(), ['origin']);
	await run(
		"document.querySelector('.remote-filter input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))",
	);
	assert.equal(await run("document.querySelectorAll('.fetch-url:not([hidden])').length"), 8);
	await click('Use as source', '.fetch-url button');
	await until("document.querySelector('#operation-prompt')?.innerText.includes('backup')");
	await click('No', 'dialog button');
	await until("!!document.querySelector('#operation-state .cancelled')");
	await click('Done', 'dialog button');
	await until(
		"document.querySelector('.fetch-url .remote-source')?.closest('.fetch-url').innerText.includes('origin')",
	);
	await click('Choose restore source');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	assert.equal(await run('document.activeElement.id'), 'question-filter');
	assert.ok(
		await run(`document.activeElement.getAttribute('aria-describedby').split(' ').some(id =>
		document.getElementById(id)?.matches('.prompt-title'))`),
	);
	await run(`{
		const field = document.querySelector('#question-filter');
		field.value = 'unmatched';
		field.dispatchEvent(new Event('input'));
	}`);
	assert.ok(
		await run(
			"document.querySelector('#question-value').disabled && document.querySelector('#operation-actions .primary').disabled",
		),
	);
	await run(`{
		const field = document.querySelector('#question-filter');
		field.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
	}`);
	assert.equal(await run("document.querySelector('#question-value').options.length"), 8);
	await run(`{
		const field = document.querySelector('#question-filter');
		field.value = 'BACKUP mirror';
		field.dispatchEvent(new Event('input'));
		field.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'}));
	}`);
	assert.equal(await run('document.activeElement.id'), 'question-value');
	assert.equal(await run("document.querySelector('#question-value').selectedIndex"), -1);
	assert.ok(await run("document.querySelector('#operation-actions .primary').disabled"));
	assert.equal(await run("document.querySelector('#question-value').options.length"), 1);
	await run(`{
		const select = document.querySelector('#question-value');
		select.selectedIndex=0;
		select.dispatchEvent(new Event('input'));
		select.dispatchEvent(new Event('change'));
	}`);
	await click('Continue', 'dialog button');
	await until("document.querySelector('.prompt-title')?.textContent.includes('backup')");
	await click('Use this source', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main').innerText.includes('does not match')");
	assert.match(await run("document.querySelector('main').innerText"), /Branch fetch URL/);
	assert.equal(await run("document.querySelector('main').innerText.includes('Check and restore')"), false);
	await filterRemotes('branch');
	assert.deepEqual(await shownRemotes(), ['origin']);
	await filterRemotes('source');
	assert.deepEqual(await shownRemotes(), ['backup']);
	await click('Clear filters', '.remote-filter button');
	await click('Set upstream');
	await input('main');
	await click('Set upstream', 'dialog button');
	await click('Done', 'dialog button');
	await until(
		"document.querySelector('main').innerText.includes('backup/main') && document.querySelector('main').innerText.includes('Local checks passed')",
	);
	assert.equal(fixtureGit(path.join(worktree, 'remote-project'), 'config', 'branch.main.remote'), 'backup');
	if (process.env.REPO_LIB_TEST_REMOTES_SCREENSHOT) {
		await run('document.fonts.ready.then(()=>true)');
		await writeFile(process.env.REPO_LIB_TEST_REMOTES_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
	}
	await click('Project files');
	await until(
		"document.querySelector('main h1')?.textContent==='remote-project' && !!document.querySelector('.sync-tools')",
	);
	await click('Restore');
	await until(
		"document.querySelector('.profile-feedback')?.innerText.includes('already up to date') && !document.querySelector('dialog[open]')",
	);
	assert.equal(
		fixtureGit(path.join(worktree, 'remote-project'), 'rev-parse', 'HEAD'),
		fixtureGit(fixture, 'rev-parse', 'HEAD'),
	);

	await writeFile(path.join(fixture, 'team.md'), 'tracked change');
	await click('Repository settings');
	await until("document.querySelector('main').innerText.includes('Check and restore')");
	assert.doesNotMatch(await run("document.querySelector('main').innerText"), /Branch fetch URL/);
	assert.equal(
		await run("document.querySelector('.branch-remote').closest('.fetch-url').querySelector('strong').textContent"),
		'backup',
	);
	fixtureGit(fixture, 'add', 'team.md');
	fixtureGit(
		fixture,
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=test@example.invalid',
		'commit',
		'-qm',
		'remote change',
	);
	fixtureGit(fixture, 'push', '-q', backup, 'main');
	const remoteProject = path.join(worktree, 'remote-project');
	// The remote advanced after the local settings check. A fresh live check must still require approval.
	await click('Check and restore…');
	await until("document.querySelector('.prompt-title')?.innerText.includes('1 incoming commit')");
	assert.equal(await run("document.querySelector('.prompt-title').innerText.includes('team.md')"), true);
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	await expectMissing(path.join(remoteProject, 'team.md'));
	await click('Restore');
	await click('Update tracked source', 'dialog button');
	await until(
		"document.querySelector('.profile-feedback')?.innerText.includes('Updated main') && !document.querySelector('dialog[open]')",
	);
	assert.equal(await readFile(path.join(remoteProject, 'team.md'), 'utf8'), 'tracked change');
	assert.equal(fixtureGit(remoteProject, 'rev-parse', 'HEAD'), fixtureGit(fixture, 'rev-parse', 'HEAD'));
	await click('Restore');
	await until(
		"document.querySelector('.profile-feedback')?.innerText.includes('already up to date') && !document.querySelector('dialog[open]')",
	);

	await click('field-notes', '#project-nav button');
	await click('New profile');
	await input('Staging');
	await click('Create profile', 'dialog button');
	await until(
		"document.querySelector('.profile-select')?.value==='Staging' && !document.querySelector('dialog[open]')",
	);
	await writeFile(filename, 'STAGE=staging\n');
	await click('notes.env', '.file-name');
	await click('Customize', 'button[aria-label="Customize notes.env"]');
	await until("document.querySelector('.profile-review')?.innerText.includes('Staging')");
	await click('Save profile copy', 'dialog button');
	await until(
		"document.querySelector('.file-row .personal')?.textContent==='Staging' && !document.querySelector('dialog[open]')",
	);
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	assert.equal(await run("document.querySelector('.file-row .scope:not(.personal)')?.textContent"), 'Shared');
	assert.equal(
		await run("document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth"),
		true,
	);
	if (process.env.REPO_LIB_TEST_PROFILES_SCREENSHOT) {
		await run('document.fonts.ready.then(()=>true)');
		await writeFile(process.env.REPO_LIB_TEST_PROFILES_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
	}
	const chooseProfile = async name => {
		await run(
			`{const select=document.querySelector('.profile-select'); select.value=${JSON.stringify(name)};select.dispatchEvent(new Event('change'));}`,
		);
		await until("!!document.querySelector('.profile-review')");
	};
	await run("document.querySelector('#quick').click()");
	await run(
		"{const e=document.querySelector('.switcher input');e.value='switch profile shared';e.dispatchEvent(new Event('input'));}",
	);
	await click('Switch profile to Shared', '.quick-option .option-title');
	await until("!!document.querySelector('.profile-review')");
	assert.equal(await run("document.querySelector('.review-overview h3').textContent"), 'Changes to apply together');
	assert.equal(await run("document.querySelector('.review-tally.replace strong').textContent"), '1');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-root span'),el=>el.textContent)"), [
		'Worktree',
		'Library',
	]);
	await click('notes.env', '.diff-file');
	await until("document.querySelector('.diff-code')?.innerText.includes('STAGE=staging')");
	assert.equal(await run("document.querySelectorAll('.review-paths input').length"), 0);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(filename, 'utf8'), 'STAGE=staging\n');
	await until(
		"document.querySelector('.profile-select')?.value==='Staging' && !document.querySelector('dialog[open]')",
	);
	await chooseProfile('Shared');
	await click('Switch to Shared', 'dialog button');
	await until("document.querySelector('.profile-select')?.value==='Shared' && !document.querySelector('dialog[open]')");
	assert.equal(await readFile(filename, 'utf8'), refreshedSettings);
	await chooseProfile('Staging');
	await click('Switch to Staging', 'dialog button');
	await until(
		"document.querySelector('.profile-select')?.value==='Staging' && !document.querySelector('dialog[open]')",
	);
	assert.equal(await readFile(filename, 'utf8'), 'STAGE=staging\n');
	await click('notes.env', '.file-name');
	await click('Replace shared');
	await until("document.querySelector('.profile-review')?.innerText.includes('every profile')");
	await click('notes.env', '.diff-file');
	await until("document.querySelector('.diff-code')?.innerText.includes('STAGE=staging')");
	assert.equal(await run("document.querySelector('.diff-sides').innerText.includes('Shared before')"), true);
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	await click('Manage');
	await click('Rename');
	await input('Preview');
	await click('Rename profile', 'dialog button');
	await until(
		"document.querySelector('.profile-select')?.value==='Preview' && !document.querySelector('dialog[open]')",
	);
	await click('Session activity');
	assert.equal(await run("document.querySelector('main').innerText.includes('STAGE=staging')"), false);
	await checkDesktopControls({
		win,
		scratch,
		run,
		until,
		click,
		input,
		version,
		backup,
		selectFolder: folder => {
			selection = [folder];
		},
	});
	win.setSize(900, 620);
	await until('window.innerWidth <= 905');
	await writeFile(path.join(scratch, 'bounds.json'), JSON.stringify(win.getNormalBounds()));
	console.log(
		'Electron window verified: profiles, shared and private files, protected switching, current branch, reviewed fast-forward, clone, multiple remotes, upstream switching, saved review defaults, registration, nested isolation, unified and split diffs, partial approval, filtered and paginated selections, cancellation, restore, no-op, history, search and sort.',
	);
	app.quit();
}
async function expectMissing(file) {
	await assert.rejects(readFile(file), {code: 'ENOENT'});
}
smoke().catch(error => {
	console.error(error);
	app.exit(1);
});
