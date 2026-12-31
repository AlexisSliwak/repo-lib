import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {clipboard, dialog, shell} from 'electron';

import {checkSettings, checkDiagnostics} from './settings.mjs';
import {release} from './release.mjs';

export async function checkDesktopControls({win, scratch, run, until, click, input, version, backup, selectFolder}) {
	const worktree = path.join(scratch, 'worktree');
	const config = path.join(scratch, 'config.json');
	const original = await readFile(config, 'utf8');
	const files = path.join(scratch, 'transfers');
	await mkdir(files);
	const saved = () => until("document.querySelector('.preference-status')?.textContent==='Saved on this device'");
	const select = async (id, value) => {
		await run(
			`{ const e=document.getElementById(${JSON.stringify(id)}); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('change')); }`,
		);
		await saved();
	};
	const reload = async () => {
		const loaded = once(win.webContents, 'did-finish-load');
		win.reload();
		await loaded;
	};
	const key = (key, shiftKey = false) =>
		run(
			`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({
				key,
				shiftKey,
				bubbles: true,
				cancelable: true,
				ctrlKey: process.platform !== 'darwin',
				metaKey: process.platform === 'darwin',
			})}))`,
		);
	const shot = async name => {
		await run('document.fonts.ready.then(()=>true)');
		if (process.env.REPO_LIB_TEST_CONTROLS)
			await run('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
		assert.equal(
			await run(`document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth`),
			true,
			name,
		);
		if (process.env.REPO_LIB_TEST_CONTROLS)
			await writeFile(
				path.join(process.env.REPO_LIB_TEST_CONTROLS, name + '.png'),
				(await win.webContents.capturePage()).toPNG(),
			);
	};
	let proceed = false,
		confirmation = '',
		copied = '';
	const opened = [],
		requests = [];
	dialog.showMessageBox = async (_owner, {message, defaultId}) => {
		assert.equal(defaultId, 0);
		confirmation = message;
		return {response: proceed ? 1 : 0, checkboxChecked: false};
	};
	shell.openExternal = async url => {
		opened.push(new URL(url));
	};
	clipboard.writeText = value => {
		copied = value;
	};
	globalThis.fetch = async url => {
		requests.push(url);
		if (requests.length === 1) throw new Error('https://name:secret@example.invalid');
		if (url.endsWith('/latest')) return Response.json(release(false));
		if (url.endsWith('?per_page=100&page=1')) return Response.json([release(false), release(true)]);
		throw new Error('Unexpected update request');
	};
	// Drop the synthetic local remote, then restore it. Retry must recheck
	// the branch without reusing an earlier approval or showing Git stderr.
	await click('remote-project', '#project-nav button');
	await until("!!document.querySelector('.sync-tools')");
	const head = path.join(backup, 'HEAD');
	await rename(head, head + '.offline');
	await click('Restore');
	await until("document.querySelector('#operation-actions')?.innerText.includes('Retry Restore')");
	assert.equal(await run("document.querySelector('#operation-prompt').innerText.includes('mirror.git')"), false);
	await click('Repository settings', 'dialog button');
	await until("document.querySelector('main')?.innerText.includes('backup/main')");
	await click('Check again');
	await until("document.querySelector('main')?.innerText.includes('Local checks passed')");
	await click('Project files');
	await until("!!document.querySelector('.sync-tools')");
	await click('Restore');
	await until("document.querySelector('#operation-actions')?.innerText.includes('Retry Restore')");
	await rename(head + '.offline', head);
	await click('Retry Restore', 'dialog button');
	await until(
		"document.querySelector('.profile-feedback')?.innerText.includes('already up to date') && !document.querySelector('dialog[open]')",
	);
	// Dismiss after another client unregisters the open project.
	await click('New profile');
	await until("!!document.querySelector('#question-value')");
	await click('Cancel operation', 'dialog button');
	await until("!!document.querySelector('#operation-state .cancelled')");
	const changed = JSON.parse(original);
	changed.projects = changed.projects.filter(id => id !== 'remote-project');
	await writeFile(config, JSON.stringify(changed));
	await click('Done', 'dialog button');
	await until(
		"document.querySelector('main h1')?.textContent==='Project library' && !document.querySelector('dialog[open]')",
	);
	assert.equal(await run("document.querySelector('#project-nav').innerText.includes('remote-project')"), false);
	await writeFile(config, original);
	await run("document.querySelector('#refresh').click()");
	await until("document.querySelector('#project-nav')?.innerText.includes('remote-project')");
	for (const online of [false, true]) {
		await run(
			`Object.defineProperty(navigator,'onLine',{configurable:true,value:${online}});window.dispatchEvent(new Event('${online ? 'online' : 'offline'}'));`,
		);
		assert.equal(await run("document.querySelector('#connection').textContent"), online ? 'Online' : 'Offline');
	}
	await click('second-project', '#project-nav button');
	await click('Review defaults');
	assert.equal(await run("document.querySelector('#review-scope').value"), 'second-project');
	await select('review-selection', 'all');
	await shot('preferences');
	await checkSettings({run, click, until, key, select, saved, shot});
	await click('Shortcuts');
	await run("document.querySelector('#key-find').click()");
	await key('1');
	await until("document.querySelector('.save-error')?.innerText.includes('Already assigned')");
	await key('g');
	await saved();
	assert.equal(await run("document.querySelector('.shortcuts').innerText.includes('Also available with /')"), false);
	await shot('keys');
	await click('second-project', '#project-nav button');
	await click('A–Z');
	await click('Next');
	await until("document.querySelector('.row .path')?.textContent==='note-2.txt'");
	await click('Session activity');
	await reload();
	await until("document.querySelector('.row .path')?.textContent==='note-2.txt'");
	await key('g');
	assert.equal(await run('document.activeElement.type'), 'search');
	await run('document.activeElement.blur()');
	await key('R', true);
	await until("document.querySelector('.selection-count')?.textContent==='60 of 60 selected'");
	await run("document.querySelector('.diff-file').click()");
	await until("!!document.querySelector('.diff-code.split')");
	await click('Cancel', 'dialog button');
	await click('Done', 'dialog button');
	await click('Workspace details');
	await click('Updates');
	assert.equal(await run("document.querySelector('.running-build .path').textContent"), 'Repo Lib ' + version);
	assert.equal(await run("document.querySelector('#update-channel').value"), 'Stable');
	await click('What’s New · ' + version, 'summary').catch(() => {
		throw new Error('Missing offline release notes');
	});
	assert.match(await run("document.querySelector('.release-notes').innerText"), /profiles/);
	await click('Check now');
	await until("document.querySelector('#release-check').innerText.includes('Try again')");
	assert.ok(!(await run("document.body.innerText.includes('secret')")));
	await click('Try again');
	await until("document.querySelector('#release-check').innerText.includes('Stable 99.0.0 available')");
	await click('What’s New · 99.0.0', 'summary');
	assert.match(await run("document.querySelector('#release-check').innerText"), /Review faster/);
	assert.equal(await run("!!document.querySelector('#release-check img')"), false);
	await run("document.querySelector('.installer-actions button').click()");
	await until("document.querySelector('.preference-status')?.innerText.includes('Download requested')");
	const installer = opened.pop();
	assert.equal(installer.origin, 'https://github.com');
	assert.ok(
		installer.pathname.endsWith(
			'/releases/download/v99.0.0/repo-lib-99.0.0-' +
				{linux: 'linux', darwin: 'macos', win32: 'windows'}[process.platform] +
				'-' +
				process.arch +
				'.' +
				{linux: 'deb', darwin: 'pkg', win32: 'exe'}[process.platform],
		),
	);
	await select('update-channel', 'Nightly');
	await run("document.querySelector('#notifications').click()");
	await saved();
	await reload();
	await until("document.querySelector('.row .path')?.textContent==='note-2.txt'");
	await click('Workspace details');
	await click('Updates');
	assert.equal(await run("document.querySelector('#update-channel').value"), 'Nightly');
	assert.equal(await run("document.querySelector('#notifications').checked"), false);
	assert.equal(await run("!!document.querySelector('.pending')"), !version.includes('-nightly-'));
	await click('Check now');
	await until("document.querySelector('#release-check').innerText.includes('Nightly 99.0.0-nightly-')");
	assert.deepEqual(
		requests.map(url => new URL(url).pathname.endsWith('/latest')),
		[true, true, false],
	);
	await shot('updates');
	const [width, height] = win.getSize();
	win.setSize(840, 580);
	await until('window.innerWidth<=980');
	await shot('compact');
	selectFolder(files);
	await click('Install in new folder…');
	await until("document.querySelector('.prompt-title')?.innerText.includes('shortcuts stay unchanged')");
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	await until("!document.querySelector('dialog[open]')");
	assert.deepEqual(await readdir(files), []);
	assert.equal(requests.length, 3);
	// The other channel may legitimately offer an earlier build. Exercise
	// both the visible controls and the main-process guard with a v2 workspace.
	const legacyNightly = !version.includes('-nightly-');
	if (!legacyNightly) await select('update-channel', 'Stable');
	const legacy = release(legacyNightly, legacyNightly ? '0.2.0-nightly-202607101030-gdddddddddd' : '0.2.0');
	const previousFetch = globalThis.fetch;
	let metadataOnly = 0;
	globalThis.fetch = async url => {
		metadataOnly++;
		assert.match(url, /api\.github\.com/);
		return Response.json(legacyNightly ? [legacy] : legacy);
	};
	await click('Check now');
	await until("document.querySelector('#release-check').innerText.includes('cannot read your profiles')");
	assert.equal(await run("document.querySelectorAll('.installer-actions button,.portable-update').length"), 0);
	const blocked = await run(`(async()=>{
		const {version,installers}=await window.repoLib.updateStatus();
		const installer=installers[0];
		const error=await window.repoLib.downloadInstaller(version,installer.name,installer.digest).then(()=>'',e=>e.message);
		await window.repoLib.backgroundDownload(version,'start');
		const result=await window.repoLib.run('installUpdate');
		return [error,result.status,result.message];
	})()`);
	assert.match(blocked[0], /cannot read your profiles/);
	assert.equal(blocked[1], 'failed');
	assert.match(blocked[2], /cannot read your profiles/);
	await until("window.repoLib.updateStatus().then(s=>s.download?.phase==='error')");
	assert.equal(metadataOnly, 1);
	if (legacyNightly) {
		const unsafe = release(true, '0.3.0-nightly-202612210950-g8bd6eff32e');
		unsafe.target_commitish = '8bd6eff32e' + '0'.repeat(30);
		globalThis.fetch = async url => {
			assert.match(url, /api\.github\.com/);
			metadataOnly++;
			return Response.json([unsafe]);
		};
		await click('Check now');
		await until("document.querySelector('#release-check').innerText.includes('erase unfinished drafts')");
		assert.equal(await run("document.querySelectorAll('.installer-actions button,.portable-update').length"), 0);
		const errors = await run(`(async()=>{
			const {version,installers:[item]}=await window.repoLib.updateStatus();
			const native = await window.repoLib.downloadInstaller(version,item.name,item.digest).then(()=>'',e=>e.message);
			const portable = await window.repoLib.run('installUpdate');
			return [native, portable.message];
		})()`);
		for (const error of errors) assert.match(error, /newer Nightly/);
		assert.equal(metadataOnly, 2);
	}
	assert.equal(opened.length, 0);
	assert.equal(await readFile(config, 'utf8'), original);
	globalThis.fetch = previousFetch;
	await select('update-channel', 'Stable');
	await click('Help & logs');
	await until("document.querySelector('.diagnostic-log').innerText.includes('pull  failed')");
	await shot('help');
	await checkDiagnostics({run, click, until});
	win.setSize(width, height);
	await click('Copy diagnostics');
	await until("document.querySelector('.preference-status')?.innerText.includes('copied')");
	assert.match(copied, /pull  failed  network or ref/);
	assert.doesNotMatch(copied, /field-notes|staging|secret|\.git|\.env|https?:|file:|Preview/iu);
	await click('Clear log');
	await run('window.repoLib.updateStatus()');
	assert.match(confirmation, /Clear local diagnostics/);
	assert.equal(await run("document.querySelector('.diagnostic-log').innerText.includes('pull  failed')"), true);
	proceed = true;
	await click('Clear log');
	await until("!document.querySelector('.diagnostic-log').innerText.includes('pull  failed')");
	proceed = false;
	await click('Report a bug');
	await click('Suggest an improvement');
	await click('Read the guide');
	await click('Preferences');
	await click('Restore defaults');
	await run('window.repoLib.updateStatus()');
	assert.match(confirmation, /Restore default preferences/);
	assert.equal(await run("document.querySelector('#review-selection').value"), 'none');
	assert.deepEqual(
		opened.map(url => url.origin + url.pathname),
		['/issues/new', '/issues/new', ''].map(s => 'https://github.com/AlexisSliwak/repo-lib' + s),
	);
	proceed = true;
	await click('Restore defaults');
	await until("document.querySelector('#review-selection')?.value==='all'");
	await click('Shortcuts');
	assert.match(await run("document.querySelector('#key-find').textContent"), /F$/u);
	assert.equal(await readFile(config, 'utf8'), original);
	await click('Backups');
	await shot('backups');
	assert.match(await run("document.querySelector('main').innerText"), /No verified backup recorded/);
	await click('Export backup…');
	await input(files);
	await until("document.querySelector('.prompt-title')?.innerText.includes('Repo Lib backup')");
	const firstDestination = await run("document.querySelector('.prompt-title').textContent");
	await click('Edit entries', 'dialog button');
	await until(`document.querySelector('#question-value')?.value===${JSON.stringify(files)}`);
	assert.deepEqual(await readdir(files), []);
	await click('Continue', 'dialog button');
	await until("document.querySelector('.prompt-title')?.innerText.includes('Repo Lib backup')");
	assert.notEqual(await run("document.querySelector('.prompt-title').textContent"), firstDestination);
	assert.equal(await run('document.activeElement.textContent'), 'No');
	await click('Export backup', 'dialog button');
	await until("!!document.querySelector('#operation-state .completed')");
	await click('Done', 'dialog button');
	await until("document.querySelector('main').innerText.includes('Last verified backup from this app')");
	const [folder] = await readdir(files);
	const startImport = async () => {
		await click('Import backup…');
		await input(path.join(files, folder));
		await input(worktree);
		await input(files);
		await until("document.querySelector('.prompt-title')?.innerText.includes('previous-config.json')");
	};
	await startImport();
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	assert.equal(await readFile(config, 'utf8'), original);
	assert.deepEqual(await readdir(files), [folder]);
	await startImport();
	await click('Import workspace', 'dialog button');
	await until("!!document.querySelector('#operation-state .completed')");
	await click('Done', 'dialog button');
	await click('field-notes', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value==='Preview'");
	const active = JSON.parse(await readFile(config, 'utf8'));
	assert.notEqual(active.libraryRoot, JSON.parse(original).libraryRoot);
	assert.equal(await readFile(path.join(active.libraryRoot, '..', 'previous-config.json'), 'utf8'), original);
	assert.equal(await readFile(path.join(worktree, 'field-notes', 'notes.env'), 'utf8'), 'STAGE=staging\n');
	// Disabling resume clears the location immediately, including while a project is open.
	const resume = async () => {
		await run("document.querySelector('#restoreSession').click()");
		await saved();
	};
	await click('Workspace details');
	await resume();
	await click('field-notes', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value==='Preview'");
	await reload();
	await until("document.querySelector('main h1')?.textContent==='Project library'");
	await click('Workspace details');
	assert.equal(await run("document.querySelector('#restoreSession').checked"), false);
	await resume();
	await click('field-notes', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value==='Preview'");

	// Re-enable without reloading, then select the same project. Closing from
	// Updates must reopen that project in the next process, with no dialog.
	await click('Workspace details');
	await resume();
	await resume();
	await click('field-notes', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value==='Preview'");
	await click('Workspace details');
	await click('Updates');
	console.log(
		'Desktop controls verified across reload, remote retry, settings, update channels, diagnostics and backup round trip.',
	);
}
