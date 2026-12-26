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

	// Changing both project overrides must leave the global defaults alone.
	assert.match(await customized(), /Customized/u);
	await select('review-layout', 'Unified');
	await key('f');
	assert.equal(await focus(), 'find-setting');
	await type('second-project');
	assert.match(await run("document.querySelector('#setting-matches').innerText"), /No matching settings/u);
	await press('Escape');
	assert.equal(await value('find-setting'), '');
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
	await bind('reload', 'b');
	await bind('quick', 'r');
	await click('Reset Reload workspace shortcut');
	await until("document.querySelector('.save-error')?.innerText.includes('Quick switcher')");
	assert.match(await run("document.querySelector('#key-reload').innerText"), /B$/u);
	await click('Reset Quick switcher shortcut');
	await saved();
	await click('Reset Reload workspace shortcut');
	await saved();
	assert.match(await run("document.querySelector('#key-reload').innerText"), /R$/u);
	await run("document.querySelector('#key-reload').click()");
	await press('Escape');
	assert.equal(await focus(), 'key-reload');
	assert.equal(await run("!!document.querySelector('.keycap[data-listening]')"), false);
	await click('Preferences', '.settings-tab');
	assert.equal(await value('review-layout'), 'Split');
	assert.equal(await value('review-selection'), 'none');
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
