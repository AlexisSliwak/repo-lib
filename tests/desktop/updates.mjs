import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {app, dialog} from 'electron';
import {release} from './release.mjs';

const workspaceFormat = 'repo-lib-workspaces-1';
const digest = data => createHash('sha256').update(data).digest('hex');

async function testBundle(root, version, binary) {
	const resources = path.join(root, 'resources', 'app');
	await mkdir(path.join(resources, 'desktop'), {recursive: true});
	await writeFile(path.join(root, 'Repo Lib'), binary, {mode: 0o700});
	await writeFile(
		path.join(resources, 'package.json'),
		JSON.stringify({name: 'repo-lib-desktop', version, workspaceFormat, main: 'desktop/main.js'}),
	);
	await writeFile(path.join(resources, 'desktop', 'main.js'), '// synthetic fixture');
	await writeFile(
		path.join(root, 'repo-lib-files.json'),
		JSON.stringify((await readdir(root, {recursive: true})).sort()),
	);
}
async function testArchive(scratch, version) {
	if (process.platform !== 'linux') return Buffer.from('Synthetic download for cancellation and verification');
	const folder = 'Repo Lib-linux-' + process.arch;
	const root = path.join(scratch, folder);
	// The helper really replaces and launches this disposable executable. Fail
	// unless the original shortcut and custom profile are still in effect.
	await testBundle(
		root,
		version,
		[
			'#!/usr/bin/env node',
			"const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');",
			'const scratch=process.env.REPO_LIB_TEST_ROOT;',
			"assert.equal(__filename,path.join(scratch,'installed','Repo Lib'));",
			"assert.deepEqual(process.argv.slice(2),['--update-restart','--user-data-dir='+path.join(scratch,'profile')]);",
			'assert.equal(process.env.ELECTRON_RUN_AS_NODE,undefined);',
			"process.once('disconnect',()=>fs.writeFileSync(path.join(scratch,'relaunch'),'verified',{flag:'wx'}));",
			"process.send('repo-lib-ready');",
		].join('\n'),
	);
	return execFileSync('/usr/bin/tar', ['-czf', '-', '-C', scratch, folder]);
}

// Set up offline responses before main starts. No consent or test hooks in the application.
export async function updateFixture(mode, scratch) {
	const version = mode === 'consent' ? '99.1.0' : '99.1.1';
	const releaseInfo = release(false, version);
	if (mode === 'consent') releaseInfo.body += '\n- New backup flow' + '\n- Open a review faster.'.repeat(18);
	const file = path.join(scratch, 'config.json');
	const asRegistry = config =>
		JSON.stringify({
			format: workspaceFormat,
			active: 'Default',
			workspaces: [{name: 'Default', archived: false, config: JSON.parse(config)}],
		});
	if (mode !== 'consent') releaseInfo.body += '\n<!-- repo-lib-workspaces-1 -->';
	if (mode === 'download') await writeFile(file, asRegistry(await readFile(file, 'utf8')));
	const requests = [];
	let finishCheck, finishDownload;
	let aborted = 0;
	const archive = mode === 'download' ? await testArchive(scratch, version) : Buffer.from('pending download fixture');
	const [asset, sums] = releaseInfo.assets;
	const manifest = Buffer.from(digest(archive) + ' *' + asset.name + '\n');
	for (const [entry, data] of [
		[asset, archive],
		[sums, manifest],
	]) {
		entry.digest = 'sha256:' + digest(data);
		entry.size = data.length;
	}
	globalThis.fetch = async (url, {signal}) => {
		requests.push(url);
		if (url.endsWith('/latest')) {
			if (mode === 'consent')
				await new Promise(resolve => {
					finishCheck = resolve;
				});
			return Response.json(releaseInfo);
		}
		if (url === sums.browser_download_url) return new Response(manifest);
		if (url !== asset.browser_download_url) throw new Error('Unexpected download');
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(archive.subarray(0, 10));
					signal.addEventListener(
						'abort',
						() => {
							aborted++;
							controller.error(signal.reason);
						},
						{once: true},
					);
					finishDownload = () => {
						controller.enqueue(archive.subarray(10));
						controller.close();
					};
				},
			}),
		);
	};
	const destination = path.join(scratch, 'installed');
	const {version: runningVersion} = JSON.parse(
		await readFile(path.join(process.env.REPO_LIB_TEST_APP, 'package.json'), 'utf8'),
	);
	if (process.platform === 'linux' && mode !== 'consent') {
		if (mode === 'download') await testBundle(destination, runningVersion, 'Original app');
		const getPath = app.getPath.bind(app);
		app.getPath = name => (name === 'exe' ? path.join(destination, 'Repo Lib') : getPath(name));
		Object.defineProperty(app, 'isPackaged', {value: true});
	}
	const config = await readFile(path.join(scratch, 'config.json'), 'utf8');
	return async ({run, click, until, win}) => {
		const saved = () => until("document.querySelector('.preference-status')?.textContent==='Saved on this device'");
		const typing = async () => {
			await run(
				`{const e=document.querySelector('main input[type=search]');e.focus();e.value='atlas';e.dispatchEvent(new Event('input'));e.setSelectionRange(1,4);}`,
			);
		};
		const verifyTyping = async () => {
			assert.deepEqual(
				await run(
					'[document.activeElement.value,document.activeElement.selectionStart,document.activeElement.selectionEnd]',
				),
				['atlas', 1, 4],
			);
		};
		const search = async term => {
			await run(`{
				const input=document.getElementById('find-setting');
				input.focus();
				input.value=${JSON.stringify(term)};
				input.dispatchEvent(new Event('input'));
				input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
			}`);
		};
		const screen = async name => {
			if (!process.env.REPO_LIB_TEST_CONTROLS) return;
			await run(
				'document.fonts.ready.then(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))',
			);
			await writeFile(
				path.join(process.env.REPO_LIB_TEST_CONTROLS, name + '.png'),
				(await win.webContents.capturePage()).toPNG(),
			);
		};
		await until("!!document.querySelector('main input[type=search]') && !document.querySelector('#refresh').disabled");
		if (mode === 'consent') {
			await run('document.fonts.ready.then(()=>true)');
			const changes = await run(`new Promise(done => {
				let count = 0;
				const observer = new MutationObserver(records => {count += records.length;});
				observer.observe(document.body, {childList:true,subtree:true,characterData:true});
				setTimeout(() => {observer.disconnect();done(count);}, 300);
			})`);
			assert.equal(changes, 0, 'An idle workspace should not keep rerendering');
			assert.deepEqual(requests, []);
			win.setSize(840, 580);
			await until('innerWidth<=980');
			await screen('consent');
			// Built-in notes, searching and keyboard navigation require no decision or GitHub request.
			await click('Workspace details');
			await search('find project overrides');
			await until("!!document.querySelector('#review-project-matches .setting-match')");
			const project = await run(`(() => {
				const input=document.getElementById('review-project-filter');
				const scope=document.getElementById('review-scope');
				const list=document.getElementById('review-project-matches');
				const press=key=>input.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
				press('PageDown');
				const paged=list.contains(document.activeElement) && list.innerText.includes('dashboard');
				const fits=list.scrollWidth<=list.clientWidth;
				input.focus();
				input.value='TOOLS\\\\ATLAS';
				input.dispatchEvent(new Event('input'));
				const before=scope.value;
				press('Enter');
				return {paged,fits,before,after:document.getElementById('review-scope').value};
			})()`);
			assert.deepEqual(project, {paged: true, fits: true, before: '', after: 'tools/atlas'});
			assert.equal(await run("document.querySelector('#update-consent').hidden"), false);
			assert.deepEqual(requests, []);
			await search('running release notes');
			assert.equal(await run('document.activeElement.id'), 'running-notes');
			assert.equal(await run("document.querySelector('#running-notes').parentElement.open"), true);
			assert.equal(await run("document.querySelector('#update-consent').hidden"), false);
			assert.equal(await run("document.querySelector('#automaticChecks').checked"), false);
			assert.equal(await run("document.querySelector('#reset-automaticChecks').hidden"), true);
			assert.equal(
				await run(`(() => {
				const box = document.querySelector('#find-setting').getBoundingClientRect();
				const toggle = document.querySelector('#changed-settings').getBoundingClientRect();
				return toggle.top < box.bottom && toggle.bottom > box.top;
			})()`),
				true,
				'Keep the filter next to search at compact widths',
			);
			await click('Project library');
			assert.deepEqual(requests, []);
			await click('Allow checks');
			await until("window.repoLib.updateStatus().then(s=>s.phase==='checking')");
			await typing();
			finishCheck();
			await until("!document.querySelector('#update-notice').hidden");
			await verifyTyping();
			assert.match(await run("document.querySelector('#update-label').textContent"), /Stable 99\.1\.0/);
			await screen('alert');
			await click('Dismiss');
			await until("document.querySelector('#update-notice').hidden");
			assert.equal(requests.length, 1);
			// An offer can become incompatible after checks finish, without another network request.
			await writeFile(file, asRegistry(config));
			await click('Reload workspace');
			await until("!document.querySelector('#refresh').disabled");
			await click('Workspace details');
			await click('Updates');
			await until("document.querySelector('#release-check').innerText.includes('multiple workspaces')");
			assert.equal(await run("document.querySelectorAll('.installer-actions button, .app-update').length"), 0);
			assert.equal(requests.length, 1);
			// A blocked offer can still be read. The offer body never enters the settings search index.
			await search('Review faster');
			assert.match(await run("document.querySelector('#setting-matches').innerText"), /No matching settings/u);
			await search('offered 99.1.0');
			assert.equal(await run('document.activeElement.id'), 'offered-notes');
			assert.equal(await run("document.querySelector('#running-notes').parentElement.open"), false);
			assert.equal(await run("document.querySelector('#offered-notes').parentElement.open"), true);
			assert.equal(await run("!!document.querySelector('#offered-notes-content img')"), false);
			assert.match(await run("document.querySelector('#offered-notes-content').textContent"), /<img src=/u);
			assert.equal(requests.length, 1);
			await run(`{
				const field=document.querySelector('#offered-notes-filter');
				field.focus();field.value='faster';field.dispatchEvent(new Event('input'));field.setSelectionRange(1,4);
				document.querySelector('#offered-notes-content').scrollTop=41;
			}`);
			const scroll = await run("document.querySelector('#offered-notes-content').scrollTop");
			assert.ok(scroll > 0);
			const verifyNotes = async () => {
				assert.deepEqual(
					await run(
						'[document.activeElement.id,document.activeElement.value,document.activeElement.selectionStart,document.activeElement.selectionEnd]',
					),
					['offered-notes-filter', 'faster', 1, 4],
				);
				assert.equal(await run("document.querySelector('#offered-notes-content').scrollTop"), scroll);
				assert.doesNotMatch(await run("document.querySelector('#offered-notes-content').textContent"), /backup flow/u);
				assert.equal(await run("document.querySelectorAll('.installer-actions button,.app-update').length"), 0);
			};
			await click('Check now');
			await until("window.repoLib.updateStatus().then(s=>s.phase==='checking')");
			await verifyNotes();
			// A publisher can edit the text without changing the version.
			releaseInfo.body += '\n- Updated backup instructions.';
			finishCheck();
			await until("document.querySelector('#release-check').innerText.includes('multiple workspaces')");
			await verifyNotes();
			assert.equal(requests.length, 2);
			await screen('release-filter');
			// Context navigation shows the original text with plain, non-executable matches.
			const move = backwards =>
				run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{
					key:'Enter', shiftKey:${backwards}, bubbles:true, cancelable:true
				}))`);
			const position = () =>
				run(`[...document.querySelectorAll('#offered-notes-content mark')]
				.findIndex(mark=>mark.getAttribute('aria-current')==='true')`);
			await move(false);
			assert.equal(await position(), 0);
			assert.match(await run("document.querySelector('#offered-notes-content').innerText"), /backup flow/u);
			assert.match(
				await run("document.querySelector('#offered-notes-content').innerText"),
				/Updated backup instructions/u,
			);
			assert.equal(await run("!!document.querySelector('#offered-notes-content img')"), false);
			await move(true);
			assert.equal(await position(), 18);
			await click('Next matching note');
			assert.equal(await position(), 0);
			await click('Previous matching note');
			assert.equal(await position(), 18);
			assert.equal(await run('document.activeElement.id'), 'offered-notes-filter');
			const noteScroll = await run("document.querySelector('#offered-notes-content').scrollTop");
			assert.ok(noteScroll > 0);
			await click('Check now');
			await until("window.repoLib.updateStatus().then(s=>s.phase==='checking')");
			assert.equal(await position(), 18);
			finishCheck();
			await until("document.querySelector('#release-check').innerText.includes('multiple workspaces')");
			assert.equal(await position(), 18);
			assert.equal(await run('document.activeElement.id'), 'offered-notes-filter');
			assert.equal(await run("document.querySelector('#offered-notes-content').scrollTop"), noteScroll);
			assert.equal(await run("document.querySelector('#running-notes-filter').value"), '');
			assert.equal(requests.length, 3);
			await screen('release-context');
			await click('Show context');
			await run("document.querySelector('#offered-notes-content').scrollTop=" + scroll);
			await verifyNotes();
			// A replacement release gets its own disclosure, query and keyboard focus.
			Object.assign(releaseInfo, release(false, '99.1.2'));
			await click('Check now');
			await until("window.repoLib.updateStatus().then(s=>s.phase==='checking')");
			await verifyNotes();
			finishCheck();
			await until("document.querySelector('#offered-notes')?.textContent.includes('99.1.2')");
			assert.equal(await run("document.querySelector('#offered-notes-filter').value"), '');
			assert.equal(await run("document.querySelector('#offered-notes').parentElement.open"), false);
			assert.equal(await run("document.querySelectorAll('#offered-notes-content mark').length"), 0);
			assert.equal(await run('document.activeElement.id'), 'release-check');
			assert.equal(requests.length, 4);
			await writeFile(file, config);
			console.log('Confirmed no traffic before consent, dismissal and live workspace compatibility.');
			app.quit();
			return;
		}
		assert.equal(await run("document.querySelector('#update-consent').hidden"), true);
		if (mode === 'download') {
			// A hidden progress bar can still hold the cancelled transfer's value.
			const started = () => until("document.querySelector('.app-update progress:not([hidden])')?.value>0");
			await until("!document.querySelector('#update-notice').hidden");
			assert.equal(requests.length, 1);
			await click('Review update');
			assert.equal(await run('document.activeElement.id'), 'release-check');
			assert.equal(await run('window.repoLib.updateStatus().then(s=>s.workspaceFormat)'), workspaceFormat);
			assert.equal(await run("document.querySelector('#automaticChecks').checked"), true);
			assert.equal(await run("document.querySelector('#automaticDownloads').checked"), false);
			await run("document.querySelector('#automaticDownloads').click()");
			await started();
			await click('Reset Download updates automatically to Off');
			await saved();
			assert.equal(await run('document.activeElement.id'), 'automaticDownloads');
			assert.equal(await run("document.querySelector('#automaticChecks').checked"), true);
			await until("!document.querySelector('.start-download').hidden");
			assert.equal(aborted, 1);
			assert.equal(requests.length, 3);
			await run("document.querySelector('#automaticDownloads').click()");
			await started();
			assert.equal(requests.length, 5);
			await click('Project library');
			await typing();
			finishDownload();
			await until("window.repoLib.updateStatus().then(s=>s.download?.phase==='ready')");
			await verifyTyping();
			await click('Workspace details');
			await click('Updates');
			assert.match(await run("document.querySelector('.download-status').textContent"), /verified/);
			await screen('download');
			assert.equal(requests.length, 5);
			if (process.platform === 'linux') {
				const staged = async () =>
					(await readdir(app.getPath('userData'))).filter(name => name.startsWith('Repo Lib ' + version + '-'));
				dialog.showOpenDialog = async () => assert.fail('An update must not prompt for a folder.');
				await click('Update', '#release-check button');
				await until("document.querySelector('#operation-prompt').innerText.includes('Prepare the downloaded')");
				// Swapping the running app during approval must invalidate that approval.
				await rename(destination, destination + '-original');
				await testBundle(destination, runningVersion, 'Unapproved app');
				await click('Prepare update', 'dialog button');
				await until("!!document.querySelector('#operation-state .failed')");
				assert.match(
					await run("document.querySelector('#operation-prompt').innerText"),
					/app, workspace or update changed/,
				);
				await screen('install-failure');
				assert.equal(await readFile(path.join(destination, 'Repo Lib'), 'utf8'), 'Unapproved app');
				assert.equal(await readFile(file, 'utf8'), config);
				assert.equal(requests.length, 5);
				await rename(destination, destination + '-unapproved');
				await rename(destination + '-original', destination);
				await click('Done', 'dialog button');
				// Simulate a config change after the final approval and before extraction finishes.
				const send = win.webContents.send;
				win.webContents.send = function (channel, event, ...rest) {
					if (channel === 'repo:progress' && event.kind === 'busy' && event.message.includes('Unpacking'))
						writeFileSync(file, '{invalid');
					return send.call(this, channel, event, ...rest);
				};
				try {
					await click('Update', '#release-check button');
					await click('Prepare update', 'dialog button');
					await until("!!document.querySelector('#operation-state .failed')");
					const folders = await staged();
					const notice = await run("document.querySelector('#operation-prompt').innerText");
					assert.equal(folders.length, 2);
					assert.ok(
						folders.some(name => notice.includes(path.join(app.getPath('userData'), name))),
						'Report the unfinished update if its workspace is unreadable',
					);
					assert.equal(await run('window.repoLib.updateStatus().then(s=>s.installed)'), undefined);
					assert.equal(requests.length, 5);
				} finally {
					win.webContents.send = send;
					await writeFile(file, config);
				}
				await click('Done', 'dialog button');
				await click('Update', '#release-check button');
				await click('Prepare update', 'dialog button');
				await until("!!document.querySelector('#operation-state .completed')");
				await click('Later', 'dialog button');
				await until("!document.querySelector('dialog[open]') && !document.querySelector('#ready-update').hidden");
				assert.equal(await readFile(path.join(destination, 'Repo Lib'), 'utf8'), 'Original app');
				assert.equal(requests.length, 5);
			}
			await run("document.querySelector('#notifications').click()");
			await saved();
			console.log(
				'Confirmed startup check, automatic download opt-out, focus retention, verified reuse and postponement.',
			);
			app.quit();
			return;
		}
		await until("window.repoLib.updateStatus().then(s=>s.phase==='available')");
		assert.equal(await run("document.querySelector('#update-notice').hidden"), true);
		assert.equal(await readFile(path.join(scratch, 'config.json'), 'utf8'), config);
		if (process.platform !== 'linux') {
			await click('Workspace details');
			await click('Updates');
			await click('Cancel download');
			await until("document.querySelector('.download-status')?.innerText.includes('cancelled')");
			app.quit();
			return;
		}
		assert.equal(requests.length, 1);
		await click('Restart ready');
		assert.equal(await run('document.activeElement.id'), 'pending-install');
		await screen('restart');
		assert.doesNotMatch(await run("document.querySelector('.pending-install').innerText"), /Show in folder/);
		const confirmed = () =>
			new Promise(resolve => {
				dialog.showMessageBox = async (_win, options) => {
					assert.equal(options.defaultId, 0);
					resolve(options.detail);
					return {response: 0};
				};
			});
		const keep = confirmed();
		await click('Discard update');
		assert.ok((await keep).includes('current app and settings'));
		assert.equal(await run("document.querySelector('#ready-update').hidden"), false);
		const detail = confirmed();
		await click('Update and Restart');
		assert.ok((await detail).includes('current location'));
		assert.equal(await readFile(path.join(destination, 'Repo Lib'), 'utf8'), 'Original app');
		dialog.showMessageBox = async () => ({response: 1});
		app.relaunch = () => assert.fail('Never relaunch directly into a downloaded folder.');
		assert.equal(requests.length, 1);
		await click('Update and Restart');
	};
}
