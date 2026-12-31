import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export async function checkRecovery({scratch, win, run, until, click, input}) {
	const url = 'https://example.invalid/demo/private.git';
	const configFile = path.join(scratch, 'config.json');
	const config = await readFile(configFile, 'utf8');
	const {worktreeRoot} = JSON.parse(config);
	const before = await readdir(worktreeRoot);
	const field = value => until(`document.querySelector('#question-value')?.value===${JSON.stringify(value)}`);
	await click('Clone repository');
	await input(url);
	await input('../mistake');
	await until("document.querySelector('#operation-prompt').innerText.includes('portable folder name')");
	await click('Edit and retry');
	await field(url);
	await click('Continue');
	await field('../mistake');
	await run(
		`{const input=document.getElementById('question-value');input.value='unsaved-name'; input.dispatchEvent(new Event('input'))}`,
	);
	await delay(350);
	const file = path.join(scratch, 'profile', 'repo-lib-desktop.json');
	assert.doesNotMatch(await readFile(file, 'utf8'), /unsaved-name|example\.invalid|mistake/);
	// Stop only this window's renderer so the test never waits for the OS crash reporter.
	const renderer = win.webContents.getOSProcessId();
	assert.ok(renderer > 1 && renderer !== process.pid);
	const recovered = Promise.all([
		once(win.webContents, 'render-process-gone'),
		once(win.webContents, 'did-finish-load'),
	]);
	process.kill(renderer, 'SIGKILL');
	await recovered;
	await until("document.querySelector('#recovery-notice')?.hidden === false");
	assert.equal(await run("document.querySelector('dialog[open]')===null"), true);
	await click('Recover draft');
	await field(url);
	await click('Continue');
	await field('unsaved-name');
	await click('Continue');
	await until("document.querySelector('#operation-prompt').innerText.includes('Clone tracked source')");
	await click('Edit entries');
	await field(url);
	await click('Continue');
	await field('unsaved-name');
	await input('corrected-name');
	await until("document.querySelector('#operation-prompt').innerText.includes('Clone tracked source')");
	assert.match(await run("document.querySelector('#operation-prompt').innerText"), /corrected-name/);
	assert.equal(await run('document.activeElement.textContent'), 'No');
	await click('No', 'dialog button');
	await click('Done', 'dialog button');
	await until("!document.querySelector('dialog[open]') && document.querySelector('#recovery-notice').hidden");
	assert.equal(await readFile(configFile, 'utf8'), config);
	assert.deepEqual(await readdir(worktreeRoot), before);
	assert.doesNotMatch(await run("window.repoLib.diagnostics('read')"), /example\.invalid|unsaved-name|corrected-name/);
	// A profile switch outside the window after launch should bind a new form to the freshly opened profile.
	const changed = JSON.parse(config);
	changed.profiles[0].active = false;
	await writeFile(configFile, JSON.stringify(changed));
	await click('tools/atlas', '#project-nav button');
	await until("document.querySelector('.profile-select')?.value==='Shared'");
	await click('New profile');
	await input('Sandbox');
	await click('Edit entries');
	await field('Sandbox');
	assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), changed);
	await input('Shared');
	await click('Edit and retry');
	await field('Shared');
	await click('Cancel operation', 'dialog button');
	await click('Done', 'dialog button');
	await until("!document.querySelector('dialog[open]')");
	await click('New profile');
	await input('Sandbox');
	await until("document.querySelector('#operation-prompt').innerText.includes('Sandbox')");
	await writeFile(configFile, config);
	await click('Edit entries');
	await until("document.querySelector('#operation-prompt').innerText.includes('workspace changed')");
	assert.doesNotMatch(await run("document.querySelector('#operation-prompt').innerText"), /Sandbox|Edit and retry/);
	await click('Done', 'dialog button');
	await until("!document.querySelector('dialog[open]')");
	assert.equal(await readFile(configFile, 'utf8'), config);
	assert.equal(
		await run(`(() => {
			document.querySelector('#refresh').click();
			return document.querySelector('[data-view=settings]').disabled;
		})()`),
		true,
		'Navigation must be disabled while the previous view is still visible during reload',
	);
	await until(
		"!document.querySelector('#refresh').disabled && document.querySelector('.profile-select')?.value==='Development'",
	);
	assert.equal(await run("document.querySelector('[data-view=settings]').disabled"), false);
	assert.equal(await run('(async()=>Boolean((await window.repoLib.recovery()).draft))()'), false);
	console.log(
		'Verified correction, renderer crash recovery, fresh confirmation, cancellation and private input isolation.',
	);
}
