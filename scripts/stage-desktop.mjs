import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const output = path.join(root, 'desktop-out');
const compiled = path.join(output, 'compiled');

// The desktop distribution is assembled from named runtime files only.
export async function stageDesktop(target) {
	const sourceFiles = [
		'desktop/index.html',
		'desktop/styles.css',
		'desktop/catalog.css',
		'desktop/assets/icon.png',
		'desktop/assets/archive.png',
		'desktop/assets/dm-sans.woff2',
		'desktop/assets/FONT-LICENSE.txt',
		'LICENSE',
	];
	const compiledFiles = [
		...[
			'atomic-file',
			'backups',
			'concurrency',
			'config',
			'diff',
			'errors',
			'filesystem',
			'git',
			'linked-files',
			'markers',
			'path-policy',
			'projects',
			'profiles',
			'profile-files',
			'remote-url',
			'requests',
			'vault-context',
			'vault-credential',
			'vault-database',
			'vault-io',
			'vault-keyring',
			'vault-session',
			'vault-tree',
			'whats-new',
			'workflows',
		].map(name => `src/core/${name}.js`),
		'desktop/workflow-failure.js',
		'desktop/main.js',
		'desktop/preload.cjs',
		'desktop/contracts.js',
		'desktop/operations.js',
		'desktop/drafts.js',
		'desktop/preferences.js',
		'desktop/state.js',
		'desktop/installer.js',
		'desktop/replacement.js',
		'desktop/update-worker.js',
		'desktop/update-handoff.js',
		'desktop/releases.js',
		'desktop/updater.js',
		'desktop/services.js',
		'desktop/settings.js',
		'desktop/diff.js',
		'desktop/elements.js',
		'desktop/activity.js',
		'desktop/profile-controls.js',
		'desktop/catalog.js',
		'desktop/switcher.js',
		'desktop/review.js',
		'desktop/transfer-review.js',
		'desktop/prompt-inputs.js',
		'desktop/renderer.js',
	];
	for (const [base, files] of [
		[root, sourceFiles],
		[compiled, compiledFiles],
	]) {
		for (const file of files) {
			const destination = path.join(target, file);
			await mkdir(path.dirname(destination), {recursive: true});
			await copyFile(path.join(base, file), destination);
		}
	}
	const {version, license} = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
	if (!/^[0-9a-z.-]+$/iu.test(version)) throw new Error('Unexpected desktop version.');
	const page = path.join(target, 'desktop', 'index.html');
	await writeFile(page, (await readFile(page, 'utf8')).replace('__REPO_LIB_VERSION__', version));
	await writeFile(
		path.join(target, 'package.json'),
		JSON.stringify(
			{
				name: 'repo-lib-desktop',
				updateProtocol: 1,
				workspaceFormat: 'repo-lib-workspaces-1',
				vaultFormat: 'repo-lib-vaults-1',
				projectFormat: 'repo-lib-projects-3',
				productName: 'Repo Lib',
				version,
				license,
				private: true,
				type: 'module',
				main: 'desktop/main.js',
			},
			null,
			2,
		),
	);
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	await stageDesktop(path.join(output, 'app'));
}
