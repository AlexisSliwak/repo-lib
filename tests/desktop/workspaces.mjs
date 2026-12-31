import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {powerMonitor} from 'electron';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

async function visitProjectHistory({run, until, click}) {
	await click('Session activity');
	await click('Go back');
	await until("!!document.querySelector('.file-row') && !document.querySelector('#refresh').disabled");
	assert.ok(await run("['#go-back','#go-forward'].every(id => !document.querySelector(id).hidden)"));
}

async function assertHistoryCleared(run) {
	assert.ok(
		await run(`['#go-back','#go-forward'].every(id => {
			const button = document.querySelector(id);
			return button.hidden && !button.title;
		})`),
		'Previous workspace destinations should disappear in both directions',
	);
}

export async function checkWorkspaces({scratch, win, run, until, click, input, select}) {
	const configPath = path.join(scratch, 'config.json');
	const worktreeRoot = path.join(scratch, 'personal');
	const libraryRoot = path.join(scratch, 'personal-files');
	const work = path.join(scratch, 'work');
	const saved = path.join(scratch, 'saved');
	const app = root => path.join(root, 'app');
	const personalSearch = async (query = 'personal-only') => {
		await run("document.querySelector('#quick').click()");
		await run(`{
			const input = document.querySelector('.switcher input');
			input.value = ${JSON.stringify(query)};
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
	// Encrypted setup can use file credentials and never show a secret prompt.
	// Sleep must cancel the review even while the current workspace is plaintext.
	process.env.REPO_LIB_KEY_FILE = path.join(scratch, 'test-key');
	try {
		await click('Switch workspace');
		await click('Add workspace');
		await input('Encrypted setup');
		await until("document.querySelector('#question-value')?.tagName==='SELECT'");
		await run("document.querySelector('#question-value').value='create'");
		await click('Continue', 'dialog button');
		await input(path.join(scratch, 'not-created'));
		await input(work);
		await until("document.querySelector('.prompt-title')?.innerText.includes('The passphrase unlocks')");
		powerMonitor.emit('suspend');
		await ready('Default');
		powerMonitor.emit('resume');
		assert.equal(await readFile(configPath, 'utf8'), original);
		await assert.rejects(readdir(path.join(scratch, 'not-created')), {code: 'ENOENT'});
	} finally {
		delete process.env.REPO_LIB_KEY_FILE;
	}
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
	await assertHistoryCleared(run);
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
	await visitProjectHistory({run, until, click});
	const {workspaceWorkflow} = await import(
		pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'src/core/workflows.js')).href
	);
	await workspaceWorkflow({success() {}}, {action: 'switch', target: 'Client work'}, {configPath});
	await click('Refresh stored');
	await until("!!document.querySelector('#operation-state .failed')");
	assert.match(await run("document.querySelector('#operation-prompt').innerText"), /workspace changed/);
	await click('Done', '#operation button');
	await ready('Client work');
	await assertHistoryCleared(run);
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
	const beforeRecovery = await readFile(configPath, 'utf8');
	await click('Recover encrypted backup…', '#backup-recover button');
	await until(
		"document.querySelector('#operation-title').textContent === 'Recover encrypted backup' && !!document.querySelector('#question-value')",
	);
	await click('Cancel operation', '#operation button');
	await click('Done', '#operation button');
	await ready('Personal');
	assert.equal(await readFile(configPath, 'utf8'), beforeRecovery);
	assert.deepEqual(await readdir(backups), []);
	await click('Export backup…');
	await input(backups);
	await until("document.querySelector('.prompt-title')?.innerText.includes('only the active workspace')");
	await inspectTransfer({run, until});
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
	const managerKey = (key, modifiers = {}) =>
		run(
			`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({
				key,
				bubbles: true,
				cancelable: true,
				...modifiers,
			})}))`,
		);
	const focusedLabel = () => run("document.activeElement.getAttribute('aria-label')");
	const find = () => managerKey('f', process.platform === 'darwin' ? {metaKey: true} : {ctrlKey: true});
	const showArchived = manager =>
		run(`{
			const filter = document.querySelector('${manager} .manager-filter');
			filter.value = 'archived';
			filter.dispatchEvent(new Event('change'));
		}`);
	assert.ok(await filterWorkspace('example'));
	assert.equal(await managerKey('End'), true, 'Leave caret movement in the search field alone');
	await managerKey('ArrowDown', {isComposing: true});
	assert.equal(await run("document.activeElement.matches('.workspace-switcher input')"), true);
	await managerKey('ArrowDown');
	assert.equal(await focusedLabel(), 'Switch to Example 0');
	await managerKey('PageDown');
	assert.equal(await focusedLabel(), 'Switch to Example 8');
	await managerKey('ArrowUp');
	assert.equal(await focusedLabel(), 'Switch to Example 7');
	await managerKey('End');
	assert.equal(await focusedLabel(), 'Switch to Example 19');
	await managerKey('ArrowDown');
	assert.equal(await focusedLabel(), 'Unarchive Example 20');
	await managerKey('End');
	assert.equal(await focusedLabel(), 'Unarchive Example 39');
	await managerKey('Home');
	await managerKey('ArrowUp');
	assert.equal(await focusedLabel(), 'Switch to Example 19');
	await managerKey('Home');
	assert.equal(await focusedLabel(), 'Switch to Example 0');
	await find();
	assert.ok(
		await run("document.activeElement.matches('.workspace-switcher input') && document.activeElement.selectionEnd===7"),
	);
	await managerKey('ArrowDown');
	await managerKey('Escape');
	assert.equal(await run('document.activeElement.value'), 'example');
	await showArchived('.workspace-switcher');
	assert.equal(await run("document.querySelectorAll('.workspace-entry').length"), 8);
	await managerKey('ArrowDown');
	assert.equal(await focusedLabel(), 'Unarchive Example 20');
	await managerKey('Escape');
	await managerKey('Escape');
	assert.equal(await run("document.querySelector('.workspace-switcher .manager-filter').value"), 'all');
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
	const {profileRoot} = await import(
		pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'src/core/profiles.js')).href
	);
	for (const entry of personal.profiles) await mkdir(profileRoot(personal, entry), {recursive: true, mode: 0o700});
	await writeFile(configPath, JSON.stringify(edited));
	await click('Reload workspace');
	await ready('Personal');
	await click('app', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value === 'Shared'");
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 0);
	await click('Manage');
	await until("document.activeElement.matches('.profile-manager input')");
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 5);
	await managerKey('ArrowDown');
	assert.equal(await focusedLabel(), 'Switch Build 0');
	await managerKey('PageDown');
	assert.equal(await focusedLabel(), 'Switch Build 5');
	await managerKey('ArrowUp');
	assert.equal(await focusedLabel(), 'Switch Build 4');
	await managerKey('End');
	assert.equal(await focusedLabel(), 'Unarchive Build 11');
	await managerKey('Home');
	assert.equal(await focusedLabel(), 'Switch Build 0');
	await managerKey('Escape');
	await showArchived('.profile-manager');
	assert.equal(await run("document.querySelectorAll('.profile-entry').length"), 3);
	await managerKey('ArrowDown');
	assert.equal(await focusedLabel(), 'Unarchive Build 9');
	await managerKey('Escape');
	await managerKey('Escape');
	assert.equal(await run("document.querySelector('.profile-manager .manager-filter').value"), 'all');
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
	await run(
		"{const e=document.querySelector('.profile-manager input');e.value='Build 11';e.dispatchEvent(new Event('input'));}",
	);
	await click('Manage');
	assert.equal(await run("document.querySelectorAll('.profile-entry,.profile-manager input').length"), 0);
	await click('Manage');
	assert.equal(await run('document.activeElement.value'), '');
	await managerKey('Escape');
	assert.equal(await run("document.activeElement.getAttribute('aria-controls')"), 'profile-manager');
	assert.equal(await run("document.activeElement.getAttribute('aria-expanded')"), 'false');
	await run("document.querySelector('#quick').click()");
	const selectedGroup = () =>
		run(
			"document.querySelector('.quick-option[aria-selected=true]').closest('.quick-section').getAttribute('aria-label')",
		);
	assert.equal(await selectedGroup(), 'Commands');
	await managerKey('ArrowDown', {ctrlKey: true, isComposing: true});
	assert.equal(await selectedGroup(), 'Commands');
	await managerKey('ArrowDown', {ctrlKey: true});
	assert.equal(await selectedGroup(), 'Projects');
	await managerKey('ArrowUp', {ctrlKey: true});
	await managerKey('ArrowUp', {ctrlKey: true});
	assert.equal(await selectedGroup(), 'Workspaces');
	assert.ok(await run("document.activeElement.matches('.switcher input') && !document.activeElement.value"));
	await run("document.querySelector('.quick-scope').focus()");
	await find();
	assert.ok(await run("document.activeElement.matches('.switcher input')"));
	await run(
		"{const e=document.querySelector('.switcher input');e.value='switch profile build';e.dispatchEvent(new Event('input'));}",
	);
	assert.equal(await run("document.querySelectorAll('.quick-option').length"), 9);
	assert.doesNotMatch(await run("document.querySelector('.switcher').innerText"), /Build 11/);
	await managerKey('PageDown', {ctrlKey: true});
	assert.equal(await run("document.querySelector('.quick-scope[aria-pressed=true]').textContent"), 'Projects');
	assert.equal(await run('document.activeElement.value'), 'switch profile build');
	await managerKey('PageDown', {ctrlKey: true});
	assert.equal(await run("document.querySelector('.quick-scope[aria-pressed=true]').textContent"), 'Needs review');
	await run("{const e=document.querySelector('.switcher input');e.value='app';e.dispatchEvent(new Event('input'));}");
	assert.equal(await run("document.querySelector('.quick-count').textContent"), '1 result');
	await managerKey('Enter');
	await until(
		"!document.querySelector('dialog[open]') && document.querySelector('.condition-tab.attention')?.getAttribute('aria-pressed')==='true'",
	);
	await run("document.querySelector('#quick').click()");
	await managerKey('PageUp', {ctrlKey: true});
	assert.equal(await run("document.querySelector('.quick-scope[aria-pressed=true]').textContent"), 'Settings');
	await click('Workspaces', '.quick-scopes button');
	await run(
		"{const e=document.querySelector('.switcher input');e.value='VAULT-19';e.dispatchEvent(new Event('input'));}",
	);
	assert.equal(await run("document.querySelector('.quick-option .option-title').textContent"), 'Switch to Example 19');
	assert.ok(await run("document.querySelector('.quick-option .option-hint').textContent.includes('vault-19')"));
	await click('Close quick switcher');
	assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), edited);
	assert.doesNotMatch(
		await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8'),
		/Build 11|archived|switch profile build/,
	);
	await click('Manage');
	await click('Switch Build 1');
	await until(
		"document.querySelector('.profile-select')?.value==='Build 1' && !document.querySelector('dialog[open]')",
	);
	await click('Manage');
	await run(`{
		const input = document.querySelector('.profile-manager input');
		input.value = 'active';
		input.dispatchEvent(new Event('input'));
	}`);
	assert.deepEqual(await run("Array.from(document.querySelectorAll('.profile-entry strong'), e=>e.textContent)"), [
		'Build 1',
	]);
	assert.match(await run("document.querySelector('.profile-entry button:last-child').title"), /1 saved file /);
	await click('Switch to Shared', '.profile-entry button');
	await until("document.querySelector('.profile-select')?.value==='Shared' && !document.querySelector('dialog[open]')");
	assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), edited);
	assert.equal(await readFile(path.join(app(libraryRoot), 'personal-only'), 'utf8'), 'private');
	console.log(
		'Verified workspace setup, cancellation, switching, archiving, restart, stale desktop actions and project isolation.',
	);

	// Reuse the two synthetic checkouts, starting from the original single pair.
	await writeFile(configPath, original);
	await click('Reload workspace');
	await ready('Default');
	await checkEncryptedLibraries({scratch, win, run, until, click, input, select, ready, personalSearch});
}

async function inspectTransfer({run, until}) {
	await until("!!document.querySelector('#operation-prompt .transfer-review summary')");
	await run("document.querySelector('.transfer-review summary').click()");
	await until("!!document.querySelector('.transfer-files li')");
	assert.deepEqual(
		await run("Array.from(document.querySelectorAll('.transfer-files code'), item => item.textContent)"),
		['personal-only'],
	);
	assert.doesNotMatch(
		await run("document.querySelector('.transfer-files').innerText"),
		/new\.env|checkout edit|private\n/i,
	);
	await run("document.querySelector('.transfer-review summary').click()");
}

async function checkEncryptedLibraries({scratch, win, run, until, click, input, select, ready, personalSearch}) {
	const configPath = path.join(scratch, 'config.json');
	const folder = path.join(scratch, 'encrypted');
	const original = path.join(scratch, 'personal-files', 'app', 'personal-only');
	const local = path.join(scratch, 'personal', 'app');
	const second = path.join(scratch, 'work');
	const phrase = randomUUID();
	const {workspaceWorkflow, vaultWorkflow} = await import(
		pathToFileURL(path.join(process.env.REPO_LIB_TEST_APP, 'src/core/workflows.js')).href
	);
	const confirm = async pattern => {
		await until("document.activeElement.closest('#operation-actions') && document.activeElement.textContent === 'No'");
		assert.match(await run("document.querySelector('.prompt-title').innerText"), pattern);
		await run("document.querySelector('#operation-actions .primary').click()");
	};
	const secret = async (value = phrase, cancel = false) => {
		await until("document.activeElement.matches('#question-secret[type=password]')");
		assert.equal(await run("document.querySelector('#operation-actions').textContent.includes('Edit entries')"), false);
		assert.ok(
			await run(`{
			const field = window.lastPassword = document.activeElement;
			!field.value && field.autocomplete === 'off' && !field.spellcheck &&
				!document.querySelector('#question-value, #operation-prompt button');
		}`),
		);
		const creating = await run("document.querySelector('.prompt-title').textContent.includes('passphrase')");
		await run(`{
			const field = document.activeElement;
			field.dispatchEvent(new KeyboardEvent('keydown',{key:'a',modifierCapsLock:true}));
			field.value = '😀'.repeat(11);
			field.dispatchEvent(new Event('input'));
		}`);
		assert.match(await run("document.querySelector('#caps-warning').textContent"), /Caps Lock/);
		assert.equal(await run("document.querySelector('#operation-actions .primary').disabled"), creating);
		await run(`{
			const field = document.activeElement;
			field.dispatchEvent(new KeyboardEvent('keyup',{key:'a'}));
			field.value = '€'.repeat(1366);
			field.dispatchEvent(new Event('input'));
		}`);
		assert.equal(await run("document.querySelector('#caps-warning').textContent"), '');
		assert.match(await run("document.querySelector('#phrase-warning').textContent"), /4096/);
		assert.ok(await run("document.querySelector('#operation-actions .primary').disabled"));
		await run("document.activeElement.value = ''");
		// Real text entry also exercises the field's input handler. Keep even the
		// synthetic credential out of the harness's diagnostic expressions.
		await win.webContents.insertText(value);
		assert.ok(await run('window.repoLib.recovery().then(result => !result.draft)'));
		await click(cancel ? 'Cancel operation' : 'Continue', '#operation button');
		assert.ok(await run("window.lastPassword.value === '' && delete window.lastPassword"));
	};
	const done = async (name = 'Default', status = 'completed') => {
		await until("!!document.querySelector('#operation-state ." + status + "')");
		await click('Done', '#operation button');
		await ready(name);
	};
	const locked = async name => {
		await until("!!document.querySelector('.locked-library')");
		await ready(name);
		await assertHistoryCleared(run);
		assert.equal(await run("document.body.textContent.includes('personal-only')"), false);
		assert.equal(
			await run("!!document.querySelector('#project-nav button, .comparison, .file-row, .review-panel')"),
			false,
		);
		assert.equal(await personalSearch(), 0);
	};
	const scope = text => until("document.querySelector('.file-row .scope')?.textContent === " + JSON.stringify(text));

	await writeFile(original, 'private\n');
	await writeFile(path.join(local, 'personal-only'), 'checkout edit\n');
	await click('Encryption');
	await click('Encrypt library…');
	await input(folder);
	await inspectTransfer({run, until});
	await confirm(/encrypt/i);
	await secret();
	await secret();
	await done();
	assert.equal(await readFile(original, 'utf8'), 'private\n');
	assert.equal(await readFile(path.join(local, 'personal-only'), 'utf8'), 'checkout edit\n');
	await click('Encryption');
	await click('Verify saved files');
	await until("document.querySelector('#operation-messages').textContent.includes('Verified 1 saved file')");
	assert.doesNotMatch(await run("document.querySelector('#operation-messages').textContent"), /personal-only/);
	await done();
	await click('app', '#project-nav button');
	await scope('Private');
	assert.equal(await personalSearch(), 1);
	await visitProjectHistory({run, until, click});
	assert.equal((await run("window.repoLib.run('vault', 'app', {action:'share', file:'new.env'})")).status, 'failed');
	const listing = await run("window.repoLib.run('list', 'app')");
	assert.equal(listing.status, 'completed');
	const compare = () => run('window.repoLib.compare(' + listing.inspection.id + ", 'personal-only')");
	assert.equal((await compare()).kind, 'text');
	await click('Lock library');
	await locked('Default');
	assert.equal(await personalSearch('Find project overrides'), 0);
	assert.equal(await personalSearch('Verify saved files'), 0);
	assert.deepEqual(await compare(), {kind: 'unavailable'});
	// Restart with an encrypted last view. It must stay hidden until a successful unlock.
	await until("window.repoLib.settings().then(state => state.session?.view === 'project')");
	const reloaded = once(win.webContents, 'did-finish-load');
	win.reload();
	await reloaded;
	await locked('Default');
	const snapshot = await run('window.repoLib.workspace()');
	assert.ok(snapshot.locked);
	assert.deepEqual(snapshot.projects, []);
	const verification = await run("window.repoLib.run('vault', undefined, {action:'verify'})");
	assert.equal(verification.status, 'failed');
	assert.match(verification.message, /unlock/i);
	for (const command of ['list', 'compareAll', 'repository', 'checkProject']) {
		const result = await run('window.repoLib.run(' + JSON.stringify(command) + ", 'app')");
		assert.equal(result.status, 'failed');
		assert.match(result.message, /unlock/i);
	}
	await click('Unlock library');
	await secret(phrase, true);
	await done('Default', 'cancelled');
	await locked('Default');
	await click('Unlock library');
	await secret(randomUUID());
	await until("!!document.querySelector('#operation-state .failed')");
	assert.equal(await run("document.body.textContent.includes('personal-only')"), false);
	await click('Try unlocking again', '#operation button');
	await secret();
	await done();
	await until("document.querySelector('#vault-lock').textContent === 'Lock'");
	assert.equal(await run("document.querySelector('.file-row .scope')?.textContent"), 'Private');
	assert.equal(await run("!!document.querySelector('.comparison, .review-panel')"), false);
	assert.equal(await run("document.querySelector('main input[type=search]').value"), '');
	// Suspend with an open private review and then in the middle of unlocking.
	await click('Restore files only');
	await until("!!document.querySelector('.review-panel')");
	await click('personal-only · Shared', '.diff-file');
	await until("document.querySelector('.review-panel').innerText.includes('checkout edit')");
	powerMonitor.emit('suspend');
	await locked('Default');
	assert.equal(await readFile(path.join(local, 'personal-only'), 'utf8'), 'checkout edit\n');
	assert.ok((await run('window.repoLib.workspace()')).locked);
	powerMonitor.emit('resume');
	await click('Unlock library');
	await until("document.activeElement.matches('#question-secret')");
	await run("window.unfinished = document.activeElement; window.unfinished.value='unfinished'; true");
	powerMonitor.emit('suspend');
	await locked('Default');
	assert.ok(await run("window.unfinished.value === '' && delete window.unfinished"));
	await click('Unlock library');
	await secret();
	await done();
	await click('app', '#project-nav button');
	await scope('Private');
	await click('Compare personal-only');
	await until("document.querySelector('.comparison')?.innerText.includes('checkout edit')");
	powerMonitor.emit('resume');
	await locked('Default');
	await click('Unlock library');
	await secret();
	await done();
	await click('Backups');
	assert.match(await run("document.querySelector('main').innerText"), /Encrypted workspace backup/);
	await click('Export backup…');
	await until("document.querySelector('#operation-title').textContent === 'Export encrypted backup'");
	await click('Cancel operation', '#operation button');
	await done('Default', 'cancelled');

	// Changing a previously private file to a link after comparison must not
	// preselect a new write that other worktrees would see.
	await click('app', '#project-nav button');
	await click('Compare personal-only');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent === 'private'");
	await vaultWorkflow(
		{
			secret: async () => phrase,
			confirm: async () => true,
			info() {},
			warn() {},
			success() {},
			busy: (_, run) => run(),
		},
		{action: 'share', file: 'personal-only'},
		{configPath, cwd: local},
	);
	await click('Review refresh', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent === '0 of 1 selected'");
	assert.ok(await run("document.querySelector('#operation-actions .primary').disabled"));
	assert.match(await run("document.querySelector('.review-panel .profile-review').textContent"), /linked|worktree/i);
	assert.equal(await run("document.querySelector('.review-paths .scope').textContent"), 'Linked');
	await click('Cancel', '#operation button');
	await done('Default', 'cancelled');
	await scope('Linked');
	await click('Details for personal-only');
	await click('Detach personal-only');
	await confirm(/personal-only/);
	await done();
	await scope('Private');
	await click('Details for personal-only');
	await click('Share with worktrees personal-only');
	await confirm(/personal-only/);
	await done();
	await scope('Linked');

	// This worktree never matched the saved file. Avoid a preselected overwrite
	// and allow a deliberate per-file decision without committing to either side.
	await until("document.querySelector('.file-condition')?.textContent === 'Choose a side'");
	await click('Refresh stored');
	await until("document.querySelector('.selection-count')?.textContent === '0 of 1 selected'");
	await click('Cancel', '#operation button');
	await done('Default', 'cancelled');
	await scope('Linked');
	await click('Details for personal-only');
	await click('Resolve personal-only');
	await until("document.querySelector('#question-value')?.value === 'skip'");
	await click('Continue', '#operation button');
	await done();
	assert.equal(await readFile(path.join(local, 'personal-only'), 'utf8'), 'checkout edit\n');

	await click('Encryption');
	await click('Link worktree…');
	await input('Linked work');
	await input(folder);
	await input(second);
	await confirm(/link/i);
	await done('Linked work');
	select(path.join(second, 'app'));
	await click('Add project');
	await done('Linked work');
	await until("document.querySelector('main').innerText.includes('No stored files yet')");
	assert.equal(await personalSearch(), 0);
	await click('Join shared file…');
	await until("document.querySelector('#question-value')?.tagName === 'SELECT'");
	assert.match(await run("document.querySelector('#question-value option:checked').textContent"), /personal-only/);
	await click('Continue', '#operation button');
	await confirm(/personal-only/);
	await done('Linked work');
	await scope('Linked');
	await assert.rejects(readFile(path.join(second, 'app', 'personal-only')), {code: 'ENOENT'});
	await click('Sync linked files');
	await until("document.querySelector('.selection-count')?.textContent === '1 of 1 selected'");
	await click('Apply 1 change', '#operation button');
	await done('Linked work');
	await scope('Linked');
	const joined = path.join(second, 'app', 'personal-only');
	assert.equal(await readFile(joined, 'utf8'), 'private\n');
	await writeFile(joined, 'reviewed local edit\n');
	await click('Details for personal-only');
	await click('Sync file personal-only');
	await click('Update library personal-only', '.review-panel button');
	await until("document.querySelector('.review-panel .diff-line.add code')?.textContent === 'reviewed local edit'");
	await writeFile(joined, 'edited during review\n');
	await click('Apply 1 change', '#operation button');
	await done('Linked work', 'failed');
	await scope('Linked');
	assert.equal(await readFile(joined, 'utf8'), 'edited during review\n');
	assert.equal(await readFile(path.join(local, 'personal-only'), 'utf8'), 'checkout edit\n');
	await click('Compare personal-only');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent === 'private'");

	await click('Review linked sync', '.comparison button');
	await until("document.querySelector('.selection-count')?.textContent === '0 of 1 selected'");
	assert.ok(await run("document.querySelector('#operation-actions .primary').disabled"));
	await click('Cancel', '#operation button');
	await done('Linked work', 'cancelled');
	await scope('Linked');
	await click('Compare personal-only');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent === 'private'");

	// A change of member within the same library must revoke the comparison
	// and cached key without waiting for a user-initiated reload.
	await workspaceWorkflow({success() {}}, {action: 'switch', target: 'Default'}, {configPath});
	await locked('Default');
	// Unlock can display private filenames in the result dialog. The key and
	// result must be revocable before the user clicks Done.
	await click('Unlock library');
	await secret();
	await until("!!document.querySelector('#operation-state .completed')");
	await workspaceWorkflow({success() {}}, {action: 'switch', target: 'Linked work'}, {configPath});
	await locked('Linked work');
	await click('Switch workspace');
	await click('Switch to Default');
	await locked('Default');
	await click('Backups');
	assert.equal(await run("!!document.querySelector('#backup-verify, #backup-recover')"), false);
	assert.equal(await run("document.querySelector('main').textContent.includes('personal-only')"), false);
	await click('Unlock library', '#backup-export button');
	await secret();
	await done();
	await until("document.querySelector('#vault-lock').textContent === 'Lock'");
	await until("document.querySelector('#backup-export button')?.textContent === 'Export backup…'");
	assert.equal(await run("!!document.querySelector('dialog[open]')"), false);
	// The invocation reply can beat the last progress message to the renderer.
	const send = win.webContents.send;
	let delayed = false;
	win.webContents.send = function (channel, event, ...rest) {
		if (channel === 'repo:progress' && event.kind === 'message' && event.level === 'success') {
			delayed = true;
			setTimeout(() => send.call(this, channel, event, ...rest), 100);
			return;
		}
		return send.call(this, channel, event, ...rest);
	};
	try {
		await click('Verify saved files', '#backup-verify button');
		await until("!!document.querySelector('#operation-state .completed')");
		assert.ok(delayed);
		const report = await run("document.querySelector('#operation-messages').textContent");
		assert.equal(report.match(/Verified /gu)?.length, 1);
		assert.doesNotMatch(report, /personal-only/);
	} finally {
		win.webContents.send = send;
	}
	await done();
	await run("document.querySelector('#quick').click()");
	await run(`{
		const input = document.querySelector('.switcher input');
		input.value = 'export encrypted backup';
		input.dispatchEvent(new Event('input'));
	}`);
	await click('Export encrypted backup…', '.quick-option .option-title');
	await until(
		"document.querySelector('#operation-title').textContent === 'Export encrypted backup' && !!document.querySelector('#question-value')",
	);
	await click('Cancel operation', '#operation button');
	await done('Default', 'cancelled');
	await click('app', '#project-nav button');
	await scope('Linked');

	// Recovery uses new credentials and an independent copy. The matching
	// checkout has an existing edit that the import must leave alone.
	const backupPhrase = randomUUID();
	const backup = path.join(scratch, 'encrypted-backup');
	const copy = path.join(scratch, 'copy');
	await click('Backups');
	await click('Export backup…');
	await input(backup);
	await inspectTransfer({run, until});
	await confirm(/linked files become independent/i);
	await secret(backupPhrase);
	await secret(backupPhrase);
	await done();
	await click('Import backup…');
	await input('Recovered');
	await input(backup);
	await input(path.join(scratch, 'recovered-files'));
	await input(copy);
	await secret(backupPhrase);
	await inspectTransfer({run, until});
	await confirm(/recover encrypted backup/i);
	await secret();
	await secret();
	await done('Recovered');
	await click('app', '#project-nav button');
	await scope('Private');
	await click('Compare personal-only');
	await until("document.querySelector('.comparison .diff-line.add code')?.textContent === 'private'");
	assert.equal(await readFile(path.join(copy, 'app', 'personal-only'), 'utf8'), 'local edit');
	assert.equal(await readFile(original, 'utf8'), 'private\n');

	const renderer = win.webContents.getOSProcessId();
	assert.ok(renderer > 1 && renderer !== process.pid);
	const restarted = Promise.all([
		once(win.webContents, 'render-process-gone'),
		once(win.webContents, 'did-finish-load'),
	]);
	process.kill(renderer, 'SIGKILL');
	await restarted;
	await locked('Recovered');
	assert.ok(await run("document.querySelector('#recover-draft').hidden && !document.querySelector('dialog[open]')"));
	assert.ok(await run('window.repoLib.recovery().then(result => !result.draft)'));
	const diagnostics = await run("window.repoLib.diagnostics('read')");
	const state = await readFile(path.join(scratch, 'profile', 'repo-lib-desktop.json'), 'utf8');
	assert.doesNotMatch(diagnostics + state, /personal-only|checkout edit/);
	const recorded = diagnostics + state + (await readFile(configPath, 'utf8'));
	assert.equal(recorded.includes(phrase) || recorded.includes(backupPhrase), false);
	console.log('Verified masked setup, lock, unlock, file linking, stale reviews, CLI switches and crash isolation.');
}
