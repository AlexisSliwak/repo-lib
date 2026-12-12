import {execFile} from 'node:child_process';
import {copyFile, mkdir, readdir} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {createSandbox} from './helpers.js';

it('cleans package-verification staging when packing fails', async () => {
	await using sandbox = await createSandbox();
	const scripts = path.join(sandbox.root, 'scripts');
	const scratch = path.join(sandbox.root, 'scratch');
	await mkdir(scripts);
	await mkdir(scratch);
	const script = path.join(scripts, 'verify-pack.mjs');
	await copyFile(new URL('../scripts/verify-pack.mjs', import.meta.url), script);
	// This isolated project has no package.json, so packing must fail.
	await expect(
		promisify(execFile)(process.execPath, [script], {
			cwd: sandbox.root,
			env: {...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, COREPACK_ENABLE_NETWORK: '0'},
			windowsHide: true,
		}),
	).rejects.toThrow(/pnpm pack --json --pack-destination/u);
	expect((await readdir(scratch)).filter(name => name.startsWith('repo-lib-pack-'))).toEqual([]);
});
