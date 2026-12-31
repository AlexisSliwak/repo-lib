import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, readFile, rename, rmdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Menu, clipboard, shell, dialog} from 'electron';

export async function checkProjects({scratch, win, run, until, click, select}) {
	const worktreeRoot = path.join(scratch, 'worktree');
	const libraryRoot = path.join(scratch, 'library');
	const project = path.join(worktreeRoot, 'field-notes');
	const filename = path.join(project, 'notes.env');
	const stored = path.join(libraryRoot, 'field-notes', 'notes.env');
	const refreshedSettings = 'saved settings\n';
	const config = path.join(scratch, 'config.json');
	await mkdir(project, {recursive: true});
	await mkdir(path.dirname(stored), {recursive: true});
	execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: project});
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	execFileSync('git', ['add', '.gitignore'], {cwd: project});
	await writeFile(stored, refreshedSettings);
	await writeFile(filename, refreshedSettings);
	await writeFile(config, JSON.stringify({schemaVersion: 1, worktreeRoot, libraryRoot, projects: ['field-notes']}));
	select([filename]);
	await click('Reload workspace');
	await click('field-notes', '#project-nav button');
	await until(
		"document.querySelector('main h1')?.textContent==='field-notes' && !!document.querySelector('.file-row')",
	);
	const roles = Menu.getApplicationMenu()
		.items.find(item => item.label === 'View')
		.submenu.items.map(item => item.role.toLowerCase());
	assert.deepEqual(roles, ['zoomin', 'zoomout', 'resetzoom']);
	const observed = async fn => {
		for (let i = 0; i < 160; i++) {
			if (fn()) return;
			await delay(25);
		}
		assert.fail('Missing native action');
	};
	let menu, copied, shown, warning;
	Menu.prototype.popup = function () {
		menu = this;
	};
	clipboard.writeText = text => {
		copied = text;
	};
	shell.showItemInFolder = target => {
		shown = target;
	};
	dialog.showMessageBox = async (_owner, options) => {
		warning = options.message;
		return {response: 0};
	};
	await run(
		"document.querySelector('.file-row').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))",
	);
	await observed(() => menu);
	const choose = label => menu.items.find(item => item.label === label).click();
	choose('Copy relative path');
	await observed(() => copied === 'notes.env');
	choose('Show in folder');
	await observed(() => shown === filename);
	choose('Copy checkout path');
	await observed(() => copied === filename);
	shown = undefined;
	await rename(filename, filename + '.old');
	await mkdir(filename);
	choose('Show in folder');
	await observed(() => warning?.includes('unavailable'));
	assert.equal(shown, undefined);
	await rmdir(filename);
	await rename(filename + '.old', filename);
	menu = undefined;
	await run("window.repoLib.checkoutMenu('field-notes','../hidden')");
	await run("window.repoLib.checkoutMenu('other','notes.env')");
	assert.equal(menu, undefined);
	await click('Project location…');
	await observed(() => menu);
	choose('Show in folder');
	await observed(() => shown === project);
	// A short focus bounce and an active search must not replace the browser.
	await run("document.querySelector('main input[type=search]').focus(); window.dispatchEvent(new Event('blur'))");
	await writeFile(filename, 'local change\n');
	await delay(1050);
	await run("window.dispatchEvent(new Event('focus'))");
	await delay(350);
	assert.ok(
		await run(
			"document.activeElement.matches('input[type=search]') && !!document.querySelector('.file-condition.same')",
		),
	);
	await run(
		"document.activeElement.blur(); window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus'))",
	);
	await delay(350);
	assert.ok(await run("!!document.querySelector('.file-condition.same')"));
	await run("window.dispatchEvent(new Event('blur'))");
	await delay(1050);
	await run("window.dispatchEvent(new Event('focus'))");
	await until("!!document.querySelector('.file-condition.different')");
	assert.equal(await run("document.querySelectorAll('.file-details button').length"), 0);
	await click('Details for notes.env');
	menu = undefined;
	await click('Location of notes.env');
	await observed(() => menu?.items.some(item => item.label === 'Copy relative path'));
	await click('Details for notes.env');
	await click('Details for notes.env');
	assert.equal(await run('document.querySelectorAll(\'[aria-label="Restore file notes.env"]\').length'), 1);
	const [width, height] = win.getSize();
	win.setSize(840, 580);
	await until('innerWidth<=850');
	assert.ok(await run("document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth"));
	win.setSize(width, height);
	await click('Details for notes.env');
	// A separate review restores only the chosen file, even with a staged tracked edit.
	await click('Restore files only');
	await until("document.querySelector('.review-panel')?.innerText.includes('Git and tracked copies stay unchanged')");
	await click('Cancel', '#operation button');
	await click('Done', '#operation button');
	await click('Details for notes.env');
	await click('Restore file notes.env');
	await click('Apply 1 change', '#operation button');
	await click('Done', '#operation button');
	assert.equal(await readFile(filename, 'utf8'), refreshedSettings);
	await click('Details for notes.env');
	await click('Remove saved copy of notes.env');
	await until("document.querySelector('#operation-prompt')?.innerText.includes('matching checkout')");
	assert.equal(await run('document.activeElement.textContent'), 'No');
	await click('No', '#operation button');
	await click('Done', '#operation button');
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	await click('Details for notes.env');
	await click('Remove saved copy of notes.env');
	await click('Remove saved copy', '#operation button');
	await click('Done', '#operation button');
	await assert.rejects(readFile(stored), {code: 'ENOENT'});
	assert.equal(await readFile(filename, 'utf8'), refreshedSettings);
	await click('Add files');
	await click('Apply 1 change', '#operation button');
	await click('Done', '#operation button');
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	const state = async () => JSON.parse(await readFile(config, 'utf8'));
	await click('Archive project…');
	await until("document.querySelector('#operation-prompt')?.innerText.includes('version 3')");
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal((await state()).schemaVersion, 1);
	await click('Archive project…');
	await click('Archive project', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main').innerText.includes('No active projects')");
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	assert.deepEqual((await state()).projects, []);
	await click('Archived projects (1)');
	await click('Continue', 'dialog button');
	await click('Unarchive project', 'dialog button');
	await click('Done', 'dialog button');
	await until("!!document.querySelector('.file-row')");
	assert.equal((await state()).schemaVersion, 1);
	const moved = path.join(worktreeRoot, 'moved');
	await rename(project, moved);
	await click('Reload workspace');
	await until("document.querySelector('main')?.innerText.includes('Missing checkout?')");
	win.setSize(840, 580);
	await until('innerWidth<=850');
	assert.ok(await run("document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth"));
	win.setSize(width, height);
	await click('Re-clone project…');
	await until("document.querySelector('#operation')?.innerText.includes('no saved restore address')");
	await click('Done', 'dialog button');
	select([]);
	await click('Reconnect moved project…');
	await click('Done', 'dialog button');
	assert.deepEqual((await state()).projects, ['field-notes']);
	select([moved]);
	await click('Reconnect moved project…');
	await click('Reconnect project', 'dialog button');
	await click('Done', 'dialog button');
	await until("document.querySelector('main h1')?.textContent==='moved' && !!document.querySelector('.file-row')");
	assert.equal(await readFile(stored, 'utf8'), refreshedSettings);
	assert.equal(await readFile(path.join(libraryRoot, 'moved', 'notes.env'), 'utf8'), refreshedSettings);
	assert.deepEqual((await state()).archivedProjects, ['field-notes']);
	await click('Project library');
	const selected = ['first', 'second'].map(id => path.join(worktreeRoot, id));
	for (const cwd of selected) {
		await mkdir(cwd);
		execFileSync('git', ['init', '-q', '-b', 'main'], {cwd});
	}
	select(selected);
	await click('Add project');
	await click('Done', 'dialog button');
	await until("document.querySelectorAll('#project-nav button').length===3");
	assert.deepEqual((await state()).projects, ['first', 'moved', 'second']);
	assert.deepEqual((await state()).archivedProjects, ['field-notes']);
	console.log(
		'Verified separate file restore, saved copy removal, project archive, reconnect and multi-folder registration.',
	);
}
