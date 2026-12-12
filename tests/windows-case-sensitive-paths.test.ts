import {execFile} from 'node:child_process';
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, it} from 'vitest';
import {
	assertSafePath,
	assertSameNativePathIdentity,
	collectSelectedFiles,
	copyFileAtomic,
} from '../src/core/filesystem.js';
import {readText, createSandbox} from './helpers.js';

const execFileAsync = promisify(execFile);
async function enableCaseSensitivity(directory: string): Promise<void> {
	await execFileAsync('fsutil', ['file', 'setCaseSensitiveInfo', directory, 'enable'], {windowsHide: true});
}

it.runIf(process.platform === 'win32').each(['existing', 'missing-file', 'missing-root'])(
	'rejects a case-sensitive sibling outside the declared root (%s)',
	async kind => {
		await using sandbox = await createSandbox();
		await enableCaseSensitivity(sandbox.worktree);
		const inside = path.join(sandbox.worktree, 'a');
		const outside = path.join(sandbox.worktree, 'A');
		if (kind !== 'missing-root') await mkdir(inside);
		await mkdir(outside);
		const destination = path.join(outside, 'payload');
		if (kind === 'existing') await writeFile(destination, 'outside sentinel');
		const source = path.join(sandbox.worktree, 'source');
		await writeFile(source, 'incoming');
		await expect(assertSafePath(inside, destination)).rejects.toThrow(/escapes/u);
		await expect(copyFileAtomic(source, destination, inside, undefined, sandbox.worktree)).rejects.toThrow(/escapes/u);
		if (kind === 'existing') expect(await readFile(destination, 'utf8')).toBe('outside sentinel');
		else expect(await readdir(outside)).toEqual([]);
	},
);

it.runIf(process.platform === 'win32').each(['files', 'directories', 'walk'])(
	'rejects native-distinct ASCII %s before deduplicating their case-folded keys',
	async kind => {
		await using sandbox = await createSandbox();
		await enableCaseSensitivity(sandbox.worktree);
		const selected = ['a', 'A'].map(name => path.join(sandbox.worktree, name));
		for (const target of selected) {
			if (kind === 'directories') {
				await mkdir(target);
				await writeFile(path.join(target, 'payload'), target);
			} else await writeFile(target, target);
		}
		await expect(
			collectSelectedFiles(sandbox.worktree, kind === 'walk' ? [sandbox.worktree] : selected, []),
		).rejects.toThrow(/ambiguous/u);
		expect((await readdir(sandbox.worktree)).sort()).toEqual(['A', 'a']);
	},
);

it.runIf(process.platform === 'win32')(
	'checks a missing colliding spelling in a case-sensitive directory',
	async () => {
		await using sandbox = await createSandbox();
		await enableCaseSensitivity(sandbox.worktree);
		await writeFile(path.join(sandbox.worktree, 'A'), 'preserve');
		await expect(
			assertSameNativePathIdentity(path.join(sandbox.worktree, 'a'), path.join(sandbox.worktree, 'A')),
		).rejects.toThrow(/ambiguous/u);
		expect(await readText(sandbox.worktree, 'A')).toBe('preserve');
	},
);

it.runIf(process.platform === 'win32')('still accepts ordinary ASCII aliases and lowercase drive letters', async () => {
	await using sandbox = await createSandbox();
	const root = path.join(sandbox.worktree, 'Mixed');
	await mkdir(root);
	const target = path.join(root, 'Payload');
	await writeFile(target, 'synthetic');
	await expect(assertSafePath(root.toUpperCase(), target.toLowerCase())).resolves.toBeUndefined();
	await expect(assertSameNativePathIdentity(target, target.toUpperCase())).resolves.toBeUndefined();
	expect((await collectSelectedFiles(root, [target, target.toUpperCase()], [])).files).toEqual(['Payload']);
});
