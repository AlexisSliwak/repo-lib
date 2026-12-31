import {copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {constants, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--output' || !args[1].endsWith('.tgz'))) {
	throw new Error('Usage: pnpm run pack:verify [--output <archive.tgz>]');
}
const destination = args[1];
const smokeEnv = {
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!key.toUpperCase().startsWith('GIT_') && !['REPO_LIB_CONFIG', 'REPO_LIB_KEY_FILE'].includes(key.toUpperCase()),
		),
	),
	GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_TEMPLATE_DIR: '',
	GIT_TERMINAL_PROMPT: '0',
	COLUMNS: '1',
	LINES: '1',
};
const temporaryRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'repo-lib-pack-')));
try {
	const packed = run(pnpmCommand(), ['pack', '--json', '--pack-destination', temporaryRoot], root);
	const report = parseJsonReport(packed.stdout);

	if (!report?.filename || !Array.isArray(report.files)) {
		throw new Error('pnpm pack returned an unexpected report.');
	}

	// README/license variants may be auto-included despite the manifest's files
	// list. Root documents must match exactly; a private suffix is not allowed.
	const allowedRootFiles = new Set(['package.json', 'README.md', 'LICENSE']);
	const compiledFile = /^dist\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts)(?:\.map)?$/u;
	const unexpected = report.files
		.map(file => file.path)
		.filter(file => !allowedRootFiles.has(file) && !compiledFile.test(file))
		.sort();

	if (unexpected.length > 0) {
		throw new Error(`Unexpected packed files: ${unexpected.join(', ')}`);
	}

	const installRoot = path.join(temporaryRoot, 'install');
	const tarballPath = path.isAbsolute(report.filename) ? report.filename : path.join(temporaryRoot, report.filename);
	// Corepack must keep the repository's pnpm version outside the checkout too.
	const {packageManager, name, version} = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
	const smokeManifest = `${JSON.stringify({private: true, packageManager})}\n`;

	const worktreeRoot = path.join(installRoot, 'worktree');
	const projectRoot = path.join(worktreeRoot, 'project');
	const libraryRoot = path.join(installRoot, 'library');
	const libraryProject = path.join(libraryRoot, 'project');
	const configPath = path.join(installRoot, 'config', 'config.json');
	await mkdir(projectRoot, {recursive: true});
	await mkdir(libraryProject, {recursive: true});
	await mkdir(path.dirname(configPath), {recursive: true});
	run({executable: 'git', prefix: [], label: 'git'}, ['init', '-b', 'main'], projectRoot);
	await writeFile(path.join(projectRoot, 'package.json'), smokeManifest, 'utf8');
	run(pnpmCommand(), ['add', '--ignore-scripts', tarballPath], projectRoot);
	const smoke = run(pnpmCommand(), ['exec', 'repo-lib', '--help'], projectRoot, smokeEnv);
	if (
		![
			'repo-lib export',
			'repo-lib import',
			'repo-lib push',
			'repo-lib workspace',
			'repo-lib status',
			'repo-lib vault',
		].every(line => smoke.stdout.includes(line))
	) {
		throw new Error('Packaged CLI help did not run successfully.');
	}
	await writeFile(path.join(libraryProject, '.env'), 'PACKAGED_SMOKE=1\n', 'utf8');
	await writeFile(
		configPath,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				libraryRoot,
				worktreeRoot,
				projects: ['project'],
			},
			null,
			2,
		)}\n`,
		'utf8',
	);
	const list = run(pnpmCommand(), ['exec', 'repo-lib', 'list'], projectRoot, {
		...smokeEnv,
		REPO_LIB_CONFIG: configPath,
	});
	if (!list.stdout.split(/\r?\n/u).includes('• .env')) {
		throw new Error('Packaged CLI could not execute a real list command.');
	}
	if (list.stdout.includes('\u001B[')) {
		throw new Error('Packaged non-interactive list output contains ANSI control codes.');
	}
	// Use the installed build and a separate disposable config. No live
	// credentials, no passphrase on the command line and no global setup.
	const vaultConfig = path.join(installRoot, 'config', 'encrypted.json');
	await copyFile(configPath, vaultConfig);
	const vaultRoot = path.join(installRoot, 'encrypted');
	run(
		{executable: process.execPath, prefix: [], label: 'node'},
		[
			'--input-type=module',
			'--eval',
			`
   import assert from 'node:assert/strict';
   import {randomBytes} from 'node:crypto';
   const {vaultWorkflow,listWorkflow}=await import(new URL('./dist/core/workflows.js',import.meta.resolve(process.argv[1])));
   const passphrase=randomBytes(32).toString('hex');
   const ui={text:async()=>process.argv[2],secret:async()=>passphrase,confirm:async()=>true,busy:async(_,run)=>run(),info(){},warn(){},success(){}};
   await vaultWorkflow(ui,{action:'encrypt'});
   assert.deepEqual(await listWorkflow(ui),['.env']);
   assert.equal((await vaultWorkflow(ui,{action:'info'})).id.length,32);
   const messages = [];
   await vaultWorkflow({...ui,success: message=>messages.push(message)},{action:'verify'});
   assert.match(messages.join(' '),/Verified 1 saved file/);
   assert.doesNotMatch(messages.join(' '),/PACKAGED_|\\.env/);
  `,
			name + '/package.json',
			vaultRoot,
		],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: vaultConfig},
	);
	const cipher = await readFile(path.join(vaultRoot, '.repo-lib-vault', 'library.sqlite'));
	if (
		cipher.includes('PACKAGED_SMOKE=1') ||
		cipher.includes('project/.env') ||
		existsSync(path.join(projectRoot, '.env'))
	)
		throw new Error('Packaged vault migration exposed private data.');
	const locked = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'status', '--json'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: vaultConfig},
		1,
	);
	if (locked.stdout || !locked.stderr.includes('REPO_LIB_KEY_FILE'))
		throw new Error('Packaged CLI accepted a locked JSON request or wrote to stdout.');
	// Listings and redirected commands bypass Ink. Check the installed interactive UI and its
	// runtime dependencies as well, without requiring a pseudo-terminal in CI.
	run(
		{executable: process.execPath, prefix: [], label: 'node'},
		[
			'--input-type=module',
			'--eval',
			"await import(new URL('./dist/ui/workflow-app.js', import.meta.resolve(process.argv[1])));",
			`${name}/package.json`,
		],
		projectRoot,
	);
	await writeFile(path.join(projectRoot, 'tracked.txt'), 'tracked smoke fixture\n');
	run({executable: 'git', prefix: [], label: 'git'}, ['add', '--', 'tracked.txt'], projectRoot);
	const skipped = run(pnpmCommand(), ['exec', 'repo-lib', 'add', 'tracked.txt'], projectRoot, {
		...smokeEnv,
		REPO_LIB_CONFIG: configPath,
	});
	if (!skipped.stdout.includes('tracked.txt (tracked)')) {
		throw new Error('Packaged CLI did not explain the skipped tracked file.');
	}
	// A staged path may be the last copy of private data. A redirected sync must not delete it.
	const privateCopy = path.join(libraryProject, 'tracked.txt');
	await writeFile(privateCopy, 'private library copy');
	const cleanup = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'pull'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: configPath},
		1,
	);
	if (
		!cleanup.stdout.includes('requires an interactive terminal') ||
		!cleanup.stdout.includes('"tracked.txt"') ||
		cleanup.stdout.includes('private library copy') ||
		(await readFile(privateCopy, 'utf8')) !== 'private library copy' ||
		existsSync(path.join(projectRoot, '.env'))
	)
		throw new Error('Packaged CLI did not stop before an unapproved library cleanup and restore.');
	const cli = (...args) =>
		run(pnpmCommand(), ['exec', 'repo-lib', ...args], projectRoot, {
			...smokeEnv,
			REPO_LIB_CONFIG: configPath,
		}).stdout.trim();
	if (cli('--version') !== version) throw new Error('Packaged CLI version does not match this build.');
	if (
		!cli('whats-new').includes('Repo Lib ' + version + ' · ' + (version.includes('-nightly-') ? 'Nightly' : 'Stable'))
	)
		throw new Error('Packaged release highlights do not match the running build.');
	const profile = {
		id: '1c03d580-f197-40f4-abd0-2ed7f1479522',
		name: 'Staging',
		project: 'project',
		active: true,
		archived: false,
	};
	const folder = path.join(libraryRoot, '.repo-lib-profiles', profile.id, profile.project);
	await mkdir(folder, {recursive: true});
	await writeFile(path.join(folder, 'staging-only'), 'PACKAGED_PROFILE=1\n');
	const config = JSON.parse(await readFile(configPath, 'utf8'));
	await writeFile(configPath, JSON.stringify({...config, schemaVersion: 2, profiles: [profile]}));
	if (!cli('profile', 'list').includes('* Staging')) throw new Error('Packaged CLI lost the selected profile.');
	const active = cli('list');
	if (!active.includes('• .env') || !active.includes('• staging-only') || active.includes('PACKAGED_PROFILE'))
		throw new Error('Packaged CLI did not list the expected shared and private file names.');
	const selected = cli('list', '--path', 'staging-only', '--path', '.env');
	if (!/^repo-lib\r?\n• \.env\r?\n• staging-only$/u.test(selected))
		throw new Error('Packaged CLI did not list the selected paths in project order.');
	const vaultHelp = cli('vault', '--help');
	if (
		![
			'create',
			'encrypt',
			'link',
			'backup',
			'recover',
			'share',
			'join',
			'join --pick',
			'sync',
			'detach',
			'info',
			'verify',
		].every(action => vaultHelp.includes('repo-lib vault ' + action))
	)
		throw new Error('Packaged CLI is missing vault help.');
	const help = cli('status', '--help');
	if (
		!['status [--full] [--json | --summary]', '--path <path>', '--changed', '--linked', '--check'].every(flag =>
			help.includes(flag),
		) ||
		cli('help', 'status') !== help
	)
		throw new Error('Packaged CLI status help is missing or inconsistent.');
	const redirected = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'diff', 'staging-only'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: configPath},
		1,
	);
	if (
		!redirected.stdout.includes('interactive terminal') ||
		/PACKAGED_PROFILE/u.test(redirected.stdout + redirected.stderr)
	)
		throw new Error('Packaged CLI must refuse redirected private comparisons.');
	const status = cli('status', '--full', '--json');
	const {profile: nameInReport, counts, files} = JSON.parse(status);
	if (
		nameInReport !== 'Staging' ||
		counts.tracked !== 1 ||
		counts.missing !== 2 ||
		files.length !== 3 ||
		!files.some(item => item.file === 'staging-only' && item.scope === 'profile') ||
		!files.some(item => item.file === '.env' && item.scope === 'shared') ||
		/private library copy|PACKAGED_/u.test(status) ||
		status.includes('\u001B') ||
		existsSync(path.join(projectRoot, '.env')) ||
		(await readFile(privateCopy, 'utf8')) !== 'private library copy'
	)
		throw new Error('Packaged CLI status must report local differences without changing or exposing file contents.');
	const differences = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'status', '--changed', '--json', '--full', '--check'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: configPath},
		3,
	);
	if (
		differences.stdout.trim() !== status ||
		JSON.parse(cli('status', '--linked', '--check', '--json')).files.length !== 0
	)
		throw new Error('Packaged CLI returned an inconsistent filtered status or exit code.');
	const summary = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'status', '--summary', '--path', 'staging-only', '--check'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: configPath},
		3,
	);
	if (
		!summary.stdout.includes('Library only (1)') ||
		/Git tracked|staging-only|\.env|tracked\.txt|PACKAGED_/u.test(summary.stdout)
	)
		throw new Error('Packaged CLI summary showed filenames or counted files outside the selection.');
	if (!cli('workspace', 'list').includes('Default (active)')) throw new Error('Missing original workspace.');
	const second = {
		schemaVersion: 1,
		libraryRoot: path.join(installRoot, 'other-library'),
		worktreeRoot: path.join(installRoot, 'other-worktree'),
		projects: [],
	};
	await mkdir(second.libraryRoot);
	await mkdir(second.worktreeRoot);
	await writeFile(
		configPath,
		JSON.stringify({
			format: 'repo-lib-workspaces-1',
			active: 'Default',
			workspaces: [
				{name: 'Default', archived: false, config: {...config, schemaVersion: 2, profiles: [profile]}},
				{name: 'Other', archived: false, config: second},
			],
		}),
	);
	cli('workspace', 'switch', 'Other');
	if (!cli('workspace').includes('Other (active)')) throw new Error('Packaged CLI failed to switch workspaces.');
	cli('workspace', 'switch', 'Default');
	if (cli('list') !== active) throw new Error('Packaged CLI lost the original workspace or profile.');
	// Redirected input must never supply implicit approval for a transfer.
	for (const mode of ['export', 'import']) {
		const blocked = run(
			pnpmCommand(),
			['exec', 'repo-lib', mode],
			projectRoot,
			{...smokeEnv, REPO_LIB_CONFIG: configPath},
			1,
		);
		if (!blocked.stdout.includes('requires an interactive terminal'))
			throw new Error('Packaged CLI failed to request explicit transfer approval.');
	}
	run(
		{executable: 'git', prefix: [], label: 'git'},
		['remote', 'add', 'origin', 'https://user:fixture-credential@example.invalid/project?ticket=private'],
		projectRoot,
	);
	const refused = run(
		pnpmCommand(),
		['exec', 'repo-lib', 'push'],
		projectRoot,
		{...smokeEnv, REPO_LIB_CONFIG: configPath},
		1,
	);
	if (
		!refused.stdout.includes('credential helper') ||
		/fixture-credential|ticket=private/u.test(refused.stdout + refused.stderr) ||
		existsSync(path.join(libraryProject, 'remote-repo.txt'))
	)
		throw new Error('Packaged CLI did not protect the configured credentials.');
	// Deliver exactly the archive installed above. Never replace a previous build.
	if (destination) await copyFile(tarballPath, destination, constants.COPYFILE_EXCL);
	process.stdout.write(`Verified ${report.filename} (${report.files.length} files).\n`);
} finally {
	await rm(temporaryRoot, {force: true, recursive: true});
}

function run(command, args, cwd, env = smokeEnv, expectedStatus = 0) {
	const result = spawnSync(command.executable, [...command.prefix, ...args], {
		cwd,
		encoding: 'utf8',
		env,
		shell: false,
		windowsHide: true,
	});
	if (result.error) {
		throw result.error;
	}
	if (result.status !== expectedStatus) {
		throw new Error(`${command.label} ${args.join(' ')} failed.\n${result.stdout ?? ''}${result.stderr ?? ''}`);
	}
	return result;
}

function parseJsonReport(output) {
	const start = output.indexOf('{');
	const end = output.lastIndexOf('}');
	if (start === -1 || end < start) {
		throw new Error('pnpm pack did not produce a JSON report.');
	}
	return JSON.parse(output.slice(start, end + 1));
}

function pnpmCommand() {
	if (process.platform === 'win32') {
		// pnpm run exposes its actual launcher, including standalone executables.
		// Invoke it directly: cmd.exe would expand percent sequences in paths even
		// when spawnSync receives a separate arguments array and shell: false.
		const activePnpm = process.env.npm_execpath;
		if (
			activePnpm &&
			path.isAbsolute(activePnpm) &&
			/^pnpm\.(?:cjs|mjs|js|exe)$/iu.test(path.basename(activePnpm)) &&
			existsSync(activePnpm)
		) {
			return path.extname(activePnpm).toLowerCase() === '.exe'
				? {executable: activePnpm, prefix: [], label: 'pnpm'}
				: {executable: process.execPath, prefix: [activePnpm], label: 'pnpm'};
		}
		const corepackPnpm = path.join(path.dirname(process.execPath), 'node_modules', 'corepack', 'dist', 'pnpm.js');
		if (existsSync(corepackPnpm)) {
			return {
				executable: process.execPath,
				prefix: [corepackPnpm],
				label: 'pnpm',
			};
		}
		throw new Error('Cannot locate a shell-free pnpm launcher. Run "pnpm run pack:verify" or install Corepack.');
	}
	return {executable: 'pnpm', prefix: [], label: 'pnpm'};
}
