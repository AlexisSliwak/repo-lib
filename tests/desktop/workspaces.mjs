import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export async function checkWorkspaces({scratch, win, run, until, click, input, select}) {
	const configPath = path.join(scratch, 'config.json');
	const worktreeRoot = path.join(scratch, 'personal');
	const libraryRoot = path.join(scratch, 'personal-files');
	const work = path.join(scratch, 'work');
	const saved = path.join(scratch, 'saved');
	const app = root => path.join(root, 'app');
	const personalSearch = async () => {
		await run("document.querySelector('#quick').click()");
		await run(`{
			const input = document.querySelector('.switcher input');
			input.value = 'personal-only';
			input.dispatchEvent(new Event('input'));
		}`);
		const count = await run("document.querySelectorAll('.switcher .quick-option').length");
		await click('Close quick switcher');
		return count;
	};
	const ready = name =>
		until(
			"!document.querySelector('dialog[open]') && !document.querySelector('#refresh').disabled && document.querySelector('#workspace-name').textContent===" +
				JSON.stringify(name),
		);
	await until("!!document.querySelector('.setup-panel')");
	assert.equal(await run("document.querySelector('#workspaces').hidden"), true);
	for (const root of [worktreeRoot, work]) {
		await mkdir(app(root), {recursive: true});
		execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: app(root)});
	}
	await mkdir(app(libraryRoot), {recursive: true});
	await writeFile(path.join(app(libraryRoot), 'personal-only'), 'private');
	await writeFile(path.join(app(work), 'new.env'), 'work');
	const original = JSON.stringify({schemaVersion: 1, worktreeRoot, libraryRoot, projects: ['app']});
	await writeFile(configPath, original);
	await click('Reload workspace');
	await ready('Default');
	await click('Switch workspace');
	await click('Add workspace');
	await input('Default');
	await click('Edit and retry', '#operation button');
	await until("document.querySelector('#question-value')?.value === 'Default'");
	await click('Cancel operation', '#operation button');
	await click('Done', '#operation button');
	await ready('Default');
	assert.equal(await readFile(configPath, 'utf8'), original);
	win.setSize(840, 580);
	await until('innerWidth <= 980');
	await click('Pin app');
	await until("document.querySelector('#project-nav .side-label').textContent==='Pinned'");
	await click('app', '#project-nav button');
	await until("document.querySelector('.file-row .path')?.textContent==='personal-only'");
	assert.equal(await personalSearch(), 1);
	const setup = async () => {
		await click('Switch workspace');
		await click('Add workspace');
		await input('Client work');
		await until("document.querySelector('#question-value')?.tagName==='SELECT'");
		await run("document.querySelector('#question-value').value='existing'");
		await click('Continue', 'dialog button');
		await input(saved);
		await input(work);
		await until("document.querySelector('.prompt-title')?.innerText.includes('Older versions')");
	};
	await setup();
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	await ready('Default');
	assert.equal(await readFile(configPath, 'utf8'), original);
	await assert.rejects(readdir(saved), {code: 'ENOENT'});
	await setup();
	await click('Add workspace', '#operation button');
	await click('Yes, continue', '#operation button');
	await ready('Client work');
	assert.equal(await run("document.querySelector('#go-back')?.hidden"), true);
	assert.deepEqual(await readdir(app(saved)), []);
	assert.equal(await run("!!document.querySelector('.project-result.unchecked')"), true);
	assert.equal(await run("document.querySelector('.pin').getAttribute('aria-pressed')"), 'false');
	await click('Session activity');
	assert.equal(await run("document.querySelectorAll('.activity-item').length"), 0);
	assert.equal(await personalSearch(), 0);
	assert.equal(await run("document.querySelector('#operation .dialog-body').textContent.trim()"), '');
	await click('app', '#project-nav button');
	await until("document.querySelector('main').innerText.includes('No stored files yet')");
	select(path.join(app(work), 'new.env'));
	await click('Add files');
	await click('Apply 1 change', '#operation button');
	await click('Done', '#operation button');
	await ready('Client work');
	assert.equal(await readFile(path.join(app(saved), 'new.env'), 'utf8'), 'work');
	assert.deepEqual(await readdir(app(libraryRoot)), ['personal-only']);
	await click('Workspace details');
	await click('Manage workspaces');
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.workspace-roots .path'), e => e.textContent)"), [
		worktreeRoot,
		libraryRoot,
		work,
		saved,
	]);
	assert.equal(
		await run(
			"['.workspace-switcher','.workspace-switcher .dialog-body','.sidebar'].every(s=>{const el=document.querySelector(s);return el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().bottom<=innerHeight+1})",
		),
		true,
	);
	await click('Rename Default');
	await input('Personal');
	await ready('Client work');
	await click('Switch workspace');
	await click('Archive Personal');
	await ready('Client work');
	await click('Switch workspace');
	assert.equal(await run('!!document.querySelector(\'[aria-label="Switch to Personal"]\')'), false);
	await run("document.querySelector('.workspace-switcher summary').click()");
	await click('Unarchive Personal');
	await ready('Client work');
	await run("document.querySelector('#quick').click()");
	await click('Switch to Personal', '.quick-option');
	await ready('Personal');
	assert.equal(await run("document.querySelector('.pin').getAttribute('aria-pressed')"), 'true');
	await click('app', '#project-nav button');
	await until("document.querySelector('.file-row .path')?.textContent==='personal-only'");

	// Use the staged CLI workflow while a same-named desktop project is open.
	const {workspaceWorkflow} = await import(
		pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'src/core/workflows.js')).href
	);
	await workspaceWorkflow({success() {}}, {action: 'switch', target: 'Client work'}, {configPath});
	await click('Refresh stored');
	await until("!!document.querySelector('#operation-state .failed')");
	assert.match(await run("document.querySelector('#operation-prompt').innerText"), /workspace changed/);
	await click('Done', '#operation button');
	await ready('Client work');
	assert.equal(await run("document.querySelector('main h1').textContent"), 'Project library');
	assert.equal(await run("document.body.innerText.includes('personal-only')"), false);
	const invalid = await run("window.repoLib.run('workspace',undefined,{workspace:'switch',target:'unknown'})");
	assert.equal(invalid.status, 'failed');
	await click('Switch workspace');
	await click('Switch to Personal');
	await ready('Personal');
	const loaded = once(win.webContents, 'did-finish-load');
	win.reload();
	await loaded;
	await ready('Personal');
	assert.equal(JSON.parse(await readFile(configPath, 'utf8')).active, 'Personal');

	// Create a third pair from a backup through the same questions as the CLI.
	const backups = path.join(scratch, 'backups');
	const copy = path.join(scratch, 'copy');
	await mkdir(backups);
	await mkdir(app(copy), {recursive: true});
	execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: app(copy)});
	await writeFile(path.join(app(copy), 'personal-only'), 'local edit');
	await click('Backups');
	await click('Export backup…');
	await input(backups);
	await until("document.querySelector('.prompt-title')?.innerText.includes('only the active workspace')");
	await click('Export backup', '#operation button');
	await until("!!document.querySelector('#operation-state .completed')");
	await click('Done', '#operation button');
	await ready('Personal');
	const [backup] = await readdir(backups);
	await run("document.querySelector('#quick').click()");
	await click('Add workspace', '.quick-option');
	await input('Restored');
	await until("document.querySelector('#question-value')?.tagName==='SELECT'");
	await run("document.querySelector('#question-value').value='backup'");
	await click('Continue', '#operation button');
	await input(path.join(backups, backup));
	await input(copy);
	await input(scratch);
	await until("document.querySelector('.prompt-title')?.innerText.includes('Existing workspaces stay intact')");
	await click('Import workspace', '#operation button');
	await ready('Restored');
	const registry = JSON.parse(await readFile(configPath, 'utf8'));
	assert.deepEqual(
		registry.workspaces.map(entry => entry.name),
		['Personal', 'Client work', 'Restored'],
	);
	assert.equal(
		await readFile(path.join(app(registry.workspaces[2].config.libraryRoot), 'personal-only'), 'utf8'),
		'private',
	);
	assert.equal(await readFile(path.join(app(copy), 'personal-only'), 'utf8'), 'local edit');
	await click('Switch workspace');
	await click('Switch to Personal');
	await ready('Personal');
	assert.doesNotMatch(
		await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8'),
		/Client work|Personal|Restored|new\.env|personal-only/,
	);
	const many = JSON.parse(await readFile(configPath, 'utf8'));
	for (let i = 0; i < 40; i++)
		many.workspaces.push({
			name: 'Example ' + i,
			archived: i >= 20,
			config: {
				schemaVersion: 1,
				worktreeRoot: path.join(scratch, 'dev-' + i),
				libraryRoot: path.join(scratch, 'vault-' + i),
				projects: [],
			},
		});
	await writeFile(configPath, JSON.stringify(many));
	await click('Reload workspace');
	await ready('Personal');
	await click('Switch workspace');
	assert.ok(await run("document.querySelectorAll('.workspace-entry').length < 20"));
	await click('Next', '.workspace-switcher .pager button');
	assert.ok(await run('!!document.querySelector(\'[aria-label="Switch to Example 8"]\')'));
	const filterWorkspace = term =>
		run(`{
			const field = document.querySelector('.workspace-switcher input');
			field.focus();
			field.value = ${JSON.stringify(term)};
			field.dispatchEvent(new Event('input'));
			field === document.activeElement;
		}`);
	assert.ok(await filterWorkspace('No such pair'));
	assert.match(await run("document.querySelector('.workspace-switcher').innerText"), /No matching workspaces/);
	await filterWorkspace('VAuLT-19');
	assert.equal(await run("document.querySelectorAll('.workspace-entry').length"), 1);
	assert.ok(await run('!!document.querySelector(\'[aria-label="Switch to Example 19"]\')'));
	await filterWorkspace('example 39');
	await click('Unarchive Example 39');
	await ready('Personal');
	const edited = JSON.parse(await readFile(configPath, 'utf8'));
	assert.equal(edited.workspaces.at(-1).archived, false);
	assert.equal(edited.active, 'Personal');

	// A long list of profiles must not create controls for every row at startup.
	const personal = edited.workspaces.find(entry => entry.name === 'Personal').config;
	personal.schemaVersion = 2;
	personal.profiles = Array.from({length: 12}, (_, i) => ({
		id: randomUUID(),
		project: 'app',
		name: 'Build ' + i,
		archived: i >= 9,
		active: false,
	}));
	await writeFile(configPath, JSON.stringify(edited));
	await click('Reload workspace');
	await ready('Personal');
	await click('app', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value === 'Shared'");
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 0);
	await click('Manage');
	await until("document.activeElement.matches('.profile-manager input')");
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 5);
	await click('Next', '.profile-manager .pager button');
	assert.equal(await run("document.querySelector('.profile-entry strong').textContent"), 'Build 5');
	await run(
		"{const e=document.querySelector('.profile-manager input');e.focus();e.value='11 archived';e.dispatchEvent(new Event('input'));}",
	);
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 1);
	assert.equal(
		await run("document.querySelector('.profile-entry button').getAttribute('aria-label')"),
		'Unarchive Build 11',
	);
	await run(
		"document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
	);
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 5);
	assert.equal(
		await run(
			"document.querySelector('.profile-manager').scrollWidth<=document.querySelector('.profile-manager').clientWidth+1",
		),
		true,
	);
	await click('Manage');
	await run("document.querySelector('#quick').click()");
	await run(
		"{const e=document.querySelector('.switcher input');e.value='switch profile build';e.dispatchEvent(new Event('input'));}",
	);
	assert.equal(await run("document.querySelectorAll('.quick-option').length"), 9);
	assert.doesNotMatch(await run("document.querySelector('.switcher').innerText"), /Build 11/);
	await click('Close quick switcher');
	assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), edited);
	assert.doesNotMatch(
		await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8'),
		/Build 11|archived|switch profile build/,
	);
	console.log(
		'Verified workspace setup, cancellation, switching, archiving, restart, stale desktop actions and project isolation.',
	);
}
