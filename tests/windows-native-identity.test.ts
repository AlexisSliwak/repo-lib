import {mkdir, readFile, readdir, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it} from 'vitest';
import {
	assertSafePath,
	assertSameNativePathIdentity,
	collectSelectedFiles,
	copyFileAtomic,
} from '../src/core/filesystem.js';
import {createSandbox} from './helpers.js';

it.runIf(process.platform === 'win32').each(['existing', 'missing-leaf', 'missing-root', 'missing-ancestors'])(
	'rejects a distinct Unicode sibling masquerading as inside the declared root (%s)',
	async kind => {
		await using sandbox = await createSandbox();
		const intended = path.join(sandbox.worktree, 'k', ...(kind === 'missing-ancestors' ? ['new', 'root'] : []));
		const outside = path.join(sandbox.worktree, 'K', ...(kind === 'missing-ancestors' ? ['new', 'root'] : []));
		if (kind !== 'missing-root' && kind !== 'missing-ancestors') await mkdir(intended, {recursive: true});
		await mkdir(outside, {recursive: true});
		const destination = path.join(outside, 'payload');
		if (kind === 'existing') await writeFile(destination, 'outside sentinel');
		const source = path.join(sandbox.worktree, 'source');
		await writeFile(source, 'incoming');
		await expect(assertSafePath(intended, destination)).rejects.toThrow(/escapes/u);
		await expect(copyFileAtomic(source, destination, intended, undefined, sandbox.worktree)).rejects.toThrow(
			/escapes/u,
		);
		if (kind === 'existing') expect(await readFile(destination, 'utf8')).toBe('outside sentinel');
		else expect(await readdir(outside)).toEqual([]);
	},
);

it.runIf(process.platform === 'win32')(
	'rejects a linked declared root even if its Unicode-colliding sibling points inside the link target',
	async () => {
		await using sandbox = await createSandbox();
		const outside = path.join(sandbox.worktree, 'K');
		const linked = path.join(sandbox.worktree, 'k');
		await mkdir(outside);
		await symlink(outside, linked, 'junction');
		await expect(assertSafePath(linked, path.join(outside, 'missing'))).rejects.toThrow(/links|junctions/u);
	},
);

it.runIf(process.platform === 'win32').each(['file', 'directory', 'walk'])(
	'rejects distinct Unicode %s selections instead of silently dropping a payload',
	async kind => {
		await using sandbox = await createSandbox();
		const selected = ['k', 'K'].map(name => path.join(sandbox.worktree, name));
		for (const item of selected) {
			if (kind === 'directory') {
				await mkdir(item);
				await writeFile(path.join(item, 'payload'), path.basename(item));
			} else await writeFile(item, path.basename(item));
		}
		await expect(
			collectSelectedFiles(sandbox.worktree, kind === 'walk' ? [sandbox.worktree] : selected, []),
		).rejects.toThrow(/ambiguous case identity/u);
		for (const item of selected)
			expect(await readFile(kind === 'directory' ? path.join(item, 'payload') : item, 'utf8')).toBe(
				path.basename(item),
			);
	},
);

it.runIf(process.platform === 'win32')(
	'allows native Unicode case aliases and exact Unicode roots with missing tails',
	async () => {
		await using sandbox = await createSandbox();
		const root = path.join(sandbox.worktree, 'Σ');
		await mkdir(root);
		await writeFile(path.join(root, 'Σ'), 'synthetic');
		await expect(assertSafePath(root, path.join(sandbox.worktree, 'σ', 'new', 'file'))).resolves.toBeUndefined();
		await expect(
			assertSafePath(path.join(root, 'new'), path.join(sandbox.worktree, 'σ', 'new', 'file')),
		).resolves.toBeUndefined();
		expect((await collectSelectedFiles(root, [path.join(root, 'Σ'), path.join(root, 'σ')], [])).files).toEqual(['Σ']);
		expect((await collectSelectedFiles(sandbox.worktree, [root, path.join(sandbox.worktree, 'σ')], [])).files).toEqual([
			'Σ/Σ',
		]);
		await expect(assertSafePath(root.toUpperCase(), path.join(root, 'new', 'file'))).resolves.toBeUndefined();
	},
);

it.runIf(process.platform === 'win32')(
	'distinguishes colliding missing spellings while preserving a true native alias',
	async () => {
		await using sandbox = await createSandbox();
		await writeFile(path.join(sandbox.worktree, 'K'), 'synthetic');
		await expect(
			assertSameNativePathIdentity(path.join(sandbox.worktree, 'k'), path.join(sandbox.worktree, 'K')),
		).rejects.toThrow(/ambiguous/u);
		await writeFile(path.join(sandbox.worktree, 'Σ'), 'synthetic');
		await expect(
			assertSameNativePathIdentity(path.join(sandbox.worktree, 'Σ'), path.join(sandbox.worktree, 'σ')),
		).resolves.toBeUndefined();
	},
);
