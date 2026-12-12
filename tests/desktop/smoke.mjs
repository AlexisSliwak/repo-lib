import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {app, BrowserWindow, dialog} from 'electron';

// The parent owns this temporary synthetic configuration. Never launch the harness against a user workspace.
const scratch = process.env.REPO_LIB_TEST_ROOT;
if (!scratch || process.env.REPO_LIB_CONFIG !== path.join(scratch, 'config.json'))
	throw new Error('A disposable test profile is required.');
app.disableHardwareAcceleration();
const library = path.join(scratch, 'library');
const worktree = path.join(scratch, 'worktree');
const project = path.join(worktree, 'field-notes');
const filename = path.join(project, 'notes.env');
const stored = path.join(library, 'field-notes', 'notes.env');
let selection = [];
dialog.showOpenDialog = async () => ({canceled: !selection.length, filePaths: selection});
async function smoke() {
	await import(pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'desktop/main.js')).href);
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
		const find = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(b=>b.textContent.trim()===${JSON.stringify(label)} && !b.disabled && b.getClientRects().length && (!document.querySelector('dialog[open]') || b.closest('dialog')))`;
		await until(`(() => {const b=${find}; if (!b) return false; b.click(); return true;})()`);
	}
	async function input(value) {
		await until("document.querySelector('#question-value')?.tagName === 'INPUT'");
		await run(
			`{const e=document.querySelector('#question-value'); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input'));}`,
		);
		await click('Continue', 'dialog button');
	}
	await until(
		"document.querySelector('main h1')?.textContent === 'Project library' && !!document.querySelector('.setup-panel')",
	);
	assert.equal(await run('typeof window.require'), 'undefined');
	if (process.env.REPO_LIB_TEST_SCREENSHOT) {
		win.show();
		await run('document.fonts.ready.then(()=>true)');
		await delay(500);
		await writeFile(process.env.REPO_LIB_TEST_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
	}
	await click('Set up library');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	await run("document.querySelector('#question-value').value='existing'");
	await click('Continue', 'dialog button');
	await input(library);
	await input(worktree);
	await click('Yes, continue', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('.project h3')?.textContent==='field-notes'");
	await run("document.querySelector('.project').click()");
	await until("document.querySelector('main')?.innerText.includes('No stored files yet')");
	selection = [filename];
	await click('Add files');
	await until("document.querySelector('.review-paths li')?.textContent === 'notes.env'");
	assert.equal(await run("document.querySelector('.review-roots code:last-child')?.textContent"), project);
	assert.equal(
		await run("document.querySelector('#operation-prompt').innerText.includes('original test data')"),
		false,
	);
	await click('notes.env', '.diff-file');
	await until("document.querySelector('.diff-line.add code')?.textContent === 'original test data'");
	await run('document.querySelector(\'[aria-label="Hide file contents"]\').click()');
	await until("!document.querySelector('#operation-prompt').innerText.includes('original test data')");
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
	await until("document.querySelectorAll('.review-group').length === 3");
	assert.equal(await run('document.activeElement?.textContent'), 'Cancel');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.review-paths li'), el => el.textContent)"), [
		newFile,
		'notes.env',
		'.gitignore',
	]);
	assert.equal(await readFile(trackedCopy, 'utf8'), 'previously private');
	await run('document.querySelector(\'input[aria-label="Include .gitignore"]\').click()');
	assert.equal(await run("document.querySelector('.selection-count').textContent"), '2 of 3 selected');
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
	await click('Apply 2 changes', 'dialog button');
	await until("document.querySelector('.summary-counts')?.innerText.includes('1 left out')");
	await click('Done', 'dialog button');
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	assert.equal(await readFile(path.join(library, 'field-notes', newFile), 'utf8'), 'new fixture');
	assert.equal(await readFile(trackedCopy, 'utf8'), 'previously private');
	await click('Refresh stored');
	await until(
		"document.querySelectorAll('.diff-file').length === 1 && document.querySelector('.diff-file').textContent === '.gitignore'",
	);
	await click('Apply 1 change', 'dialog button');
	await click('Done', 'dialog button');
	await expectMissing(trackedCopy);
	await click('Refresh stored');
	await until("document.querySelector('#operation-state')?.textContent === 'No private-file changes'");
	await click('Done', 'dialog button');
	await click('Session activity');
	await until("document.querySelectorAll('.activity-item').length===8");
	assert.equal(await run("document.querySelector('main').innerText.includes('EXPORT_FORMAT=markdown')"), false);
	assert.ok(await run("document.querySelector('.activity-item .pill.cancelled') !== null"));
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
	await run("document.querySelector('.review-bulk input').click()");
	assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), true);
	await click('Next', 'dialog .pager button');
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
	win.reload();
	await until("document.querySelector('main h1')?.textContent === 'Project library'");
	await click('second-project', '#project-nav button');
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
	await input(pathToFileURL(upstream).href);
	await input('remote-project');
	await click('Clone repository', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main h1')?.textContent === 'remote-project'");
	await click('Repository settings');
	await until("document.querySelector('main').innerText.includes('origin/main')");
	await click('Add remote');
	await input('backup');
	await input(pathToFileURL(backup).href);
	await click('Add remote', 'dialog button');
	await click('Done', 'dialog button');
	await click('Choose restore source');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	await run(
		"document.querySelector('#question-value').value = Array.from(document.querySelector('#question-value').options).find(o=>o.textContent.startsWith('backup —')).value",
	);
	await click('Continue', 'dialog button');
	await click('Use this source', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main').innerText.includes('does not match')");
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
	console.log(
		'Electron window verified: clone, multiple remotes, upstream switching, saved review defaults, registration, nested isolation, unified and split diffs, partial approval, filtered and paginated selections, cancellation, restore, no-op, history, search and sort.',
	);
	app.exit(0);
}
async function expectMissing(file) {
	await assert.rejects(readFile(file), {code: 'ENOENT'});
}
smoke().catch(error => {
	console.error(error);
	app.exit(1);
});
