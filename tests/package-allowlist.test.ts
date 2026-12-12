import {execFile} from 'node:child_process';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {createSandbox} from './helpers.js';

it('rejects private documentation variants and non-compiled files before exporting the archive', async () => {
	await using sandbox = await createSandbox();
	await mkdir(path.join(sandbox.root, 'scripts'));
	await mkdir(path.join(sandbox.root, 'dist'));
	const script = path.join(sandbox.root, 'scripts', 'verify-pack.mjs');
	await copyFile(new URL('../scripts/verify-pack.mjs', import.meta.url), script);
	const {packageManager} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
		packageManager: string;
	};
	await writeFile(
		path.join(sandbox.root, 'package.json'),
		JSON.stringify({
			name: 'repo-lib-synthetic-pack-test',
			version: '1.0.0',
			packageManager,
			files: ['dist', 'README.md', 'LICENSE'],
			bin: {'repo-lib': 'dist/cli.js'},
		}),
	);
	await writeFile(path.join(sandbox.root, 'dist', 'cli.js'), '#!/usr/bin/env node\nconsole.log("repo-lib synthetic");');
	await writeFile(path.join(sandbox.root, 'dist', 'notes.private'), 'SYNTHETIC FIXTURE ONLY');
	for (const name of ['README.md', 'README.md.private', 'LICENSE', 'LICENSE.private']) {
		await writeFile(path.join(sandbox.root, name), 'SYNTHETIC FIXTURE ONLY');
	}
	// Package managers automatically include README/license variants even when
	// files names only the ordinary documents. Verify the actual archive report.
	const destination = path.join(sandbox.root, 'unverified.tgz');
	await expect(
		promisify(execFile)(process.execPath, [script, '--output', destination], {
			cwd: sandbox.root,
			env: {...process.env, COREPACK_ENABLE_NETWORK: '0'},
			windowsHide: true,
		}),
	).rejects.toThrow(/Unexpected packed files: LICENSE\.private, README\.md\.private, dist\/notes\.private/u);
	await expect(readFile(destination)).rejects.toMatchObject({code: 'ENOENT'});
});

it.each([['--output'], ['--output', 'README.md'], ['--other', 'export.tgz']])(
	'rejects invalid package export arguments (%s)',
	async (...args) => {
		await using sandbox = await createSandbox();
		const script = path.resolve('scripts/verify-pack.mjs');
		await expect(promisify(execFile)(process.execPath, [script, ...args], {cwd: sandbox.root})).rejects.toThrow(
			/Usage: pnpm run pack:verify/u,
		);
	},
);
