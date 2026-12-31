import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {spawn, execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import electron from 'electron';
import {output, root} from './stage-desktop.mjs';
import {packagedApp} from './verify-desktop.mjs';

const app = process.argv.includes('--packaged')
	? packagedApp(path.join(output, 'releases', `Repo Lib-${process.platform}-${process.arch}`), process.platform)
	: path.join(output, 'app');
const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'repo-lib-desktop-test-')));
try {
	const project = path.join(scratch, 'worktree', 'field-notes');
	await mkdir(project, {recursive: true});
	await mkdir(path.join(scratch, 'library'));
	const env = {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) =>
					!key.toUpperCase().startsWith('GIT_') &&
					key.toUpperCase() !== 'REPO_LIB_KEY_FILE' &&
					key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE',
			),
		),
		GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TEMPLATE_DIR: '',
		GIT_TERMINAL_PROMPT: '0',
		REPO_LIB_CONFIG: path.join(scratch, 'config.json'),
		REPO_LIB_TEST_APP: app,
		REPO_LIB_TEST_ROOT: scratch,
	};
	execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: project, env});
	await writeFile(path.join(project, '.gitignore'), '*.env\n');
	await writeFile(path.join(project, 'notes.env'), 'original test data\n');
	execFileSync('git', ['add', '.gitignore'], {cwd: project, env});
	// The second process verifies shutdown flushing, window recovery and
	// session restoration from the same isolated profile.
	const updates = path.join(scratch, 'updates');
	await mkdir(updates);
	for (const mode of [
		'first',
		'resume',
		'browsing',
		'recovery',
		'workspaces',
		'projects',
		'consent',
		'download',
		'postpone',
		'keep-data',
		'delete-data',
	]) {
		const uninstall = mode === 'keep-data' || mode === 'delete-data';
		const fixture =
			uninstall || ['consent', 'download', 'postpone'].includes(mode)
				? updates
				: ['browsing', 'recovery', 'workspaces', 'projects'].includes(mode)
					? path.join(scratch, mode)
					: scratch;
		if (['browsing', 'recovery', 'workspaces', 'projects'].includes(mode)) await mkdir(fixture);
		const preferences = path.join(fixture, 'profile', 'repo-lib-desktop.json');
		const stored = uninstall ? await readFile(preferences) : undefined;
		const workspace = uninstall ? await readFile(path.join(fixture, 'config.json')) : undefined;
		const child = spawn(
			electron,
			[`--user-data-dir=${path.join(fixture, 'profile')}`, path.join(root, 'tests/desktop/smoke.mjs')],
			{
				stdio: 'inherit',
				env: {
					...env,
					REPO_LIB_TEST_MODE: mode,
					REPO_LIB_TEST_ROOT: fixture,
					REPO_LIB_CONFIG: path.join(fixture, 'config.json'),
				},
				windowsHide: true,
			},
		);
		const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
		try {
			const [status, signal] = await once(child, 'exit');
			if (child.killed) throw new Error(`Desktop smoke test ${mode} timed out.`);
			if (status !== 0) throw new Error(`Desktop smoke test ${mode} exited with ${signal ?? status}.`);
		} finally {
			clearTimeout(timer);
		}
		if (process.platform === 'linux' && mode === 'postpone') {
			for (let attempt = 0; attempt < 200; attempt++) {
				if ((await readFile(path.join(updates, 'relaunch'), 'utf8').catch(() => '')) === 'verified') break;
				await delay(100);
			}
			assert.equal(await readFile(path.join(updates, 'relaunch'), 'utf8'), 'verified');
			console.log('Verified the real update worker, original executable path and explicit restart.');
		}
		if (uninstall) {
			assert.deepEqual(await readFile(path.join(fixture, 'config.json')), workspace);
			assert.equal(await readFile(path.join(fixture, mode), 'utf8'), 'reviewed');
			if (mode === 'keep-data') assert.deepEqual(await readFile(preferences), stored);
		}
		if (mode === 'delete-data' || mode === 'recovery') {
			await assert.rejects(readFile(preferences), {code: 'ENOENT'});
			assert.equal(await readFile(path.join(fixture, 'library', 'tools', 'atlas', '.env'), 'utf8'), 'shared-default\n');
			if (mode === 'recovery')
				assert.equal(await readFile(path.join(fixture, 'profile', 'other-installation'), 'utf8'), 'untouched');
			console.log('Verified optional app data removal, preserving workspace and other files.');
		}
	}
} finally {
	await rm(scratch, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
}
