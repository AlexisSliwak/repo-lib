import assert from 'node:assert/strict';

export async function checkSettings({run, click, until, key, select, saved, shot}) {
	const focus = () => run('document.activeElement.id');
	const type = text =>
		run(`{const el=document.activeElement;el.value=${JSON.stringify(text)};el.dispatchEvent(new Event('input'));}`);
	const press = key =>
		run(
			`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}))`,
		);
	const value = id => run(`document.getElementById(${JSON.stringify(id)}).value`);
	const customized = () => run("document.querySelector('#review-scope').selectedOptions[0].textContent");
	const reset = async id => {
		const selector = JSON.stringify('#reset-' + id);
		assert.equal(await run(`document.querySelector(${selector}).hidden`), false);
		await run(`document.querySelector(${selector}).click()`);
		await saved();
		assert.equal(await focus(), id);
		assert.equal(await run(`document.querySelector(${selector}).hidden`), true);
	};

	// Changing both project overrides must leave the global defaults alone.
	assert.match(await customized(), /Customized/u);
	await select('review-layout', 'Unified');
	// Browse section headings without visiting them or losing the selected project.
	await run("document.querySelector('.settings-tab[aria-pressed=true]').focus()");
	await press('ArrowLeft');
	assert.equal(await run('document.activeElement.textContent'), 'Help & logs');
	assert.equal(await run("!!document.querySelector('#diagnostic-log')"), false);
	await press('ArrowRight');
	assert.equal(await run('document.activeElement.textContent'), 'Preferences');
	await press('End');
	assert.equal(await run('document.activeElement.textContent'), 'Help & logs');
	await press('Home');
	assert.equal(await run('document.activeElement.textContent'), 'Preferences');
	await click('Show changed settings');
	assert.equal(await focus(), 'find-setting');
	assert.equal(await run("document.querySelector('#changed-settings').getAttribute('aria-pressed')"), 'true');
	await type('review');
	const changed = await run("document.querySelector('#setting-matches').innerText");
	assert.match(changed, /Diff layout/u);
	assert.match(changed, /Initial selection/u);
	assert.doesNotMatch(changed, /Restore default preferences|second-project/u);
	await press('ArrowDown');
	await press('End');
	assert.match(await run('document.activeElement.innerText'), /Initial selection/u);
	await press('Home');
	assert.match(await run('document.activeElement.innerText'), /Diff layout/u);
	await press('Enter');
	assert.equal(await focus(), 'review-layout');
	assert.equal(await value('review-scope'), 'second-project');
	await reset('review-layout');
	assert.equal(await value('review-layout'), '');
	assert.equal(await value('review-selection'), 'all');
	assert.match(await customized(), /Customized/u);
	await select('review-layout', 'Unified');
	await key('f');
	assert.equal(await focus(), 'find-setting');
	await type('second-project');
	assert.match(await run("document.querySelector('#setting-matches').innerText"), /No matching settings/u);
	await press('Escape');
	assert.equal(await value('find-setting'), '');
	await click('Show changed settings');
	await type('nothing matches this');
	assert.match(await run("document.querySelector('#setting-matches').innerText"), /No changed settings/u);
	await press('Escape');
	assert.equal(await run("document.querySelector('#changed-settings').getAttribute('aria-pressed')"), 'false');
	await type('review');
	await shot('find-setting');
	await press('ArrowDown');
	assert.equal(await run("document.activeElement.closest('#setting-matches') !== null"), true);
	await press('ArrowUp');
	assert.equal(await focus(), 'find-setting');
	await type('initial selection');
	await press('Enter');
	assert.equal(await focus(), 'review-selection');
	assert.equal(await value('review-scope'), 'second-project');
	assert.equal(await value('review-selection'), 'all');
	await click('Use global defaults');
	await saved();
	assert.doesNotMatch(await customized(), /Customized/u);
	assert.equal(await value('review-layout'), '');
	assert.equal(await value('review-selection'), '');
	assert.equal(
		await run("document.querySelector('#review-layout').selectedOptions[0].textContent"),
		'Default · Side by side',
	);
	assert.equal(
		await run("document.querySelector('#review-selection').selectedOptions[0].textContent"),
		'Default · None',
	);
	await select('review-selection', 'all');
	assert.match(await customized(), /Customized/u);

	// Reset display choices independently, including a change from the toolbar.
	const theme = await value('appearance');
	await select('appearance', 'Light');
	await select('project-layout', 'list');
	await reset('appearance');
	assert.equal(await value('appearance'), 'Dark');
	assert.equal(await value('project-layout'), 'list');
	await reset('project-layout');
	assert.equal(await value('project-layout'), 'grid');
	if (theme !== 'Dark') await select('appearance', theme);
	await run("document.querySelector('#toggle-sidebar').click()");
	await saved();
	assert.equal(await run("document.querySelector('#sidebarHidden').checked"), true);
	await reset('sidebarHidden');
	assert.equal(await run("document.querySelector('#sidebar').hidden"), false);
	assert.equal(await value('review-selection'), 'all');
	await shot('individual-resets');

	// A jump should focus the control without changing it or starting a download.
	await key('k');
	await until("document.activeElement.matches('.switcher input')");
	await type('automatic downloads');
	await press('Enter');
	await until("document.activeElement.id==='automaticDownloads'");
	assert.equal(await run("document.querySelector('#automaticDownloads').checked"), false);
	for (const paused of [true, false]) {
		await run("document.querySelector('#automaticDownloads').click()");
		await saved();
		assert.equal(await run("document.querySelector('#automaticChecks').checked"), false);
		assert.equal(
			await run("document.querySelector('.desktop-settings').innerText.includes('Automatic downloads are paused')"),
			paused,
		);
	}
	await select('update-channel', 'Nightly');
	await reset('update-channel');
	assert.equal(await value('update-channel'), 'Stable');
	assert.equal(await run("document.querySelector('#automaticChecks').checked"), false);
	await key('f');
	await type("what's new");
	await press('Enter');
	assert.equal(await focus(), 'running-notes');
	assert.equal(await run("document.querySelector('#running-notes').parentElement.open"), true);
	await run("document.querySelector('#running-notes-filter').focus()");
	await type('nonsense no hits');
	assert.match(await run("document.querySelector('.release-filter').innerText"), /No matching notes/u);
	await type('PROFILES');
	assert.match(await run("document.querySelector('#running-notes-content').innerText"), /profiles/iu);
	assert.doesNotMatch(await run("document.querySelector('#running-notes-content').innerText"), /passphrase/u);
	await press('Escape');
	assert.equal(await value('running-notes-filter'), '');
	assert.ok(await run("document.querySelectorAll('#running-notes-content li').length > 1"));
	await press('Escape');
	assert.equal(await focus(), 'running-notes');
	assert.equal(await run("document.querySelector('#running-notes').parentElement.open"), false);
	await key('f');
	await type('export backup');
	await press('Enter');
	assert.equal(await run("document.querySelector('#backups').getAttribute('aria-current')"), 'page');
	assert.equal(await run("!!document.querySelector('dialog[open]')"), false);
	await key('f');
	await type('keyboard reload');
	await press('Enter');
	assert.equal(await focus(), 'key-reload');
	const bind = async (action, letter) => {
		await run(`document.getElementById('key-${action}').click()`);
		await key(letter);
		await saved();
	};
	await run("document.querySelector('#key-reload').click()");
	await key('z');
	await until("document.querySelector('.save-error')?.innerText.includes('reserved')");
	await press('Escape');
	assert.match(await run("document.querySelector('#key-reload').innerText"), /R$/u);
	await bind('reload', 'b');
	await key('f');
	await type('changed keyboard');
	assert.match(await run("document.querySelector('#setting-matches').innerText"), /Reload workspace/u);
	assert.equal(await run("document.querySelectorAll('#setting-matches .setting-match').length"), 1);
	await press('Escape');
	await bind('quick', 'r');
	await key('f');
	const binding = process.platform === 'darwin' ? 'Command + R' : 'Control + R';
	await type(binding);
	assert.equal(await run("document.querySelectorAll('#setting-matches .setting-match').length"), 1);
	assert.match(await run("document.querySelector('#setting-matches').innerText"), /Quick switcher/u);
	await type('default ' + binding);
	assert.equal(await run("document.querySelectorAll('#setting-matches .setting-match').length"), 1);
	await press('Enter');
	assert.equal(await focus(), 'key-reload');
	await click('Reset Reload workspace shortcut');
	await until("document.querySelector('.save-error')?.innerText.includes('Quick switcher')");
	assert.match(await run("document.querySelector('#key-reload').innerText"), /B$/u);
	await click('Show Quick switcher shortcut');
	assert.equal(await focus(), 'key-quick');
	assert.equal(await run("!!document.querySelector('.keycap[data-listening]')"), false);
	assert.match(await run("document.querySelector('#key-quick').innerText"), /R$/u);
	await click('Reset Quick switcher shortcut');
	await saved();
	await click('Reset Reload workspace shortcut');
	await saved();
	assert.match(await run("document.querySelector('#key-reload').innerText"), /R$/u);
	// On a US layout the browser reports ! for the shifted 1 key.
	const shiftedDigit = () =>
		run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
		code: 'Digit1', key:'!', shiftKey:true, ${process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'}:true,
		bubbles:true, cancelable:true
	}))`);
	await run("document.querySelector('#key-find').click()");
	await shiftedDigit();
	await until("!document.querySelector('#key-find').dataset.listening || !!document.querySelector('.save-error')");
	assert.equal(await run("!!document.querySelector('.save-error')"), false);
	await saved();
	assert.match(await run("document.querySelector('#key-find').innerText"), /Shift \+ 1$/u);
	assert.equal(await focus(), 'key-find');
	await shiftedDigit();
	assert.equal(await focus(), 'find-setting');
	await click('Reset Find projects or files shortcut');
	await saved();
	await run("document.querySelector('#key-reload').click()");
	await press('Escape');
	assert.equal(await focus(), 'key-reload');
	assert.equal(await run("!!document.querySelector('.keycap[data-listening]')"), false);
	await click('Preferences', '.settings-tab');
	assert.equal(await value('review-layout'), 'Split');
	assert.equal(await value('review-selection'), 'none');
	await reset('review-layout');
	assert.equal(await value('review-layout'), 'Unified');
	assert.equal(await value('review-selection'), 'none');
	await select('review-layout', 'Split');
	await run(
		"{const el=document.querySelector('#review-scope');el.value='second-project';el.dispatchEvent(new Event('change'));}",
	);
	assert.equal(await value('review-selection'), 'all');
}

export async function checkDiagnostics({run, click, until}) {
	const log = () => run("document.querySelector('.diagnostic-log').innerText");
	const all = await log();
	assert.match(all, /completed/u);
	await click('Needs attention');
	assert.match(await log(), /pull  failed  network or ref/u);
	assert.doesNotMatch(await log(), /completed/u);
	assert.match(await run("document.querySelector('.diagnostic-advice').innerText"), /connection/u);
	assert.equal(
		await run("document.querySelector('.desktop-settings').innerText.includes('Copy all diagnostics')"),
		true,
	);
	await click('Refresh log');
	await until("!document.querySelector('.diagnostic-refresh').disabled");
	assert.doesNotMatch(await log(), /completed/u);
	await click('Needs attention');
	assert.equal(await log(), all);
}
