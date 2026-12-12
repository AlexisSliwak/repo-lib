import {mkdtemp, mkdir, realpath, rm, writeFile} from 'node:fs/promises';
import {spawn, execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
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
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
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
	for (const mode of ['first', 'resume', 'browsing']) {
		const fixture = mode === 'browsing' ? path.join(scratch, 'browsing') : scratch;
		if (mode === 'browsing') await mkdir(fixture);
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
		const timer = setTimeout(() => child.kill(), 90_000);
		try {
			const [status] = await once(child, 'exit');
			if (status !== 0) throw new Error(`Desktop smoke test exited with status ${status}.`);
		} finally {
			clearTimeout(timer);
		}
	}
} finally {
	await rm(scratch, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
}
