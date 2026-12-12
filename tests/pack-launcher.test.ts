import {execFile} from 'node:child_process';
import {copyFile, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {createSandbox} from './helpers.js';

it.runIf(process.platform === 'win32').each(['cjs', 'mjs', 'js', 'absent', 'batch', 'relative'])(
	'handles a %s launcher without Windows shell expansion when Corepack is absent',
	async kind => {
		await using sandbox = await createSandbox();
		const scripts = path.join(sandbox.root, 'scripts');
		const launchers = path.join(sandbox.root, 'launchers');
		const scratch = path.join(sandbox.root, 'temp %REPO_LIB_PACK_PROBE%');
		await Promise.all([scripts, launchers, scratch].map(directory => mkdir(directory)));
		const script = path.join(scripts, 'verify-pack.mjs');
		await copyFile(new URL('../scripts/verify-pack.mjs', import.meta.url), script);
		const trace = path.join(sandbox.root, 'arguments.json');
		const extension = kind === 'mjs' ? 'mjs' : kind === 'js' ? 'js' : 'cjs';
		const launcher = path.join(launchers, `pnpm.${extension}`);
		await writeFile(
			launcher,
			`${extension === 'mjs' ? "import fs from 'node:fs';" : "const fs = require('node:fs');"}\nfs.writeFileSync(process.env.REPO_LIB_PACK_TRACE, JSON.stringify(process.argv.slice(2))); process.exit(23);\n`,
		);
		await writeFile(path.join(launchers, 'pnpm.cmd'), `@"${process.execPath}" "%~dp0pnpm.${extension}" %*\r\n`);
		const preload = path.join(sandbox.root, 'without-corepack.cjs');
		await writeFile(
			preload,
			"const fs = require('node:fs'); const exists = fs.existsSync; fs.existsSync = p => /[\\\\/]corepack[\\\\/]dist[\\\\/]pnpm\\.js$/.test(String(p)) ? false : exists(p); require('node:module').syncBuiltinESMExports();\n",
		);
		const environment = Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !['PATH', 'NPM_EXECPATH'].includes(key.toUpperCase())),
		);
		const supported = ['cjs', 'mjs', 'js'].includes(kind);
		const activeLauncher =
			kind === 'absent'
				? undefined
				: kind === 'batch'
					? path.join(launchers, 'pnpm.cmd')
					: kind === 'relative'
						? 'pnpm.cjs'
						: launcher;
		await expect(
			promisify(execFile)(process.execPath, ['--require', preload, script], {
				cwd: sandbox.root,
				env: {
					...environment,
					PATH: `${launchers}${path.delimiter}${process.env.PATH ?? ''}`,
					npm_execpath: activeLauncher,
					TMP: scratch,
					TEMP: scratch,
					TMPDIR: scratch,
					REPO_LIB_PACK_PROBE: 'expanded',
					REPO_LIB_PACK_TRACE: trace,
				},
				windowsHide: true,
			}),
		).rejects.toThrow(supported ? /pnpm pack --json --pack-destination/u : /Cannot locate a shell-free pnpm launcher/u);
		if (supported) {
			const arguments_ = JSON.parse(await readFile(trace, 'utf8')) as string[];
			expect(arguments_.slice(0, 3)).toEqual(['pack', '--json', '--pack-destination']);
			expect(path.dirname(arguments_[3]!)).toBe(scratch);
		} else await expect(readFile(trace)).rejects.toMatchObject({code: 'ENOENT'});
		expect(await readdir(scratch)).toEqual([]);
	},
);
