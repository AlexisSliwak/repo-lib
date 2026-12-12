import {mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	assertSafePath,
	collectSelectedFiles,
	copyFileAtomic,
	filesEqual,
	removeTrackedLibraryPaths,
	walkRegularFiles,
} from '../src/core/filesystem.js';
import {isReservedPayloadPath} from '../src/core/path-policy.js';
import {readText, linkDirectory, createSandbox, shortFilename, type Sandbox} from './helpers.js';

describe('filesystem safety and payload operations', () => {
	let sandbox: Sandbox;

	beforeEach(async () => {
		sandbox = await createSandbox();
		await mkdir(sandbox.library, {recursive: true});
	});

	afterEach(async () => {
		await sandbox.cleanup();
	});

	it.runIf(process.platform !== 'win32')(
		'rejects a non-UTF-8 filename instead of selecting a Unicode lookalike',
		async () => {
			await writeFile(Buffer.concat([Buffer.from(`${sandbox.worktree}/`), Buffer.from([0xff])]), 'raw');
			await writeFile(path.join(sandbox.worktree, '\uFFFD'), 'different file');
			await expect(walkRegularFiles(sandbox.worktree)).rejects.toThrow(/UTF-8/u);
		},
	);

	it('recognizes all reserved metadata path segments', () => {
		expect(isReservedPayloadPath('.git/config')).toBe(true);
		expect(isReservedPayloadPath('nested/remote-repo.txt')).toBe(true);
		expect(isReservedPayloadPath('remote-repo.txt')).toBe(true);
		expect(isReservedPayloadPath('.env')).toBe(false);
	});

	it.runIf(process.platform === 'win32').for(['source', 'destination', 'missing descendant'])(
		'rejects a Windows short-name %s without changing existing files',
		async (side, testContext) => {
			const name = 'long-payload-filename.txt';
			const source = path.join(sandbox.worktree, name);
			const destination = path.join(sandbox.library, name);
			await writeFile(source, 'new');
			await writeFile(destination, 'keep');
			const sourceAlias = await shortFilename(sandbox.worktree, name);
			const destinationAlias = await shortFilename(sandbox.library, name);
			if ([sourceAlias, destinationAlias].some(alias => alias.toLowerCase() === name)) testContext.skip();
			if (side === 'missing descendant') {
				const folder = 'long-private-folder';
				await mkdir(path.join(sandbox.library, folder));
				const alias = await shortFilename(sandbox.library, folder);
				if (alias.toLowerCase() === folder) testContext.skip();
				await expect(copyFileAtomic(source, path.join(sandbox.library, alias, 'new'), sandbox.library)).rejects.toThrow(
					/path alias/iu,
				);
				await expect(stat(path.join(sandbox.library, folder, 'new'))).rejects.toMatchObject({code: 'ENOENT'});
			} else {
				await expect(
					copyFileAtomic(
						side === 'source' ? path.join(sandbox.worktree, sourceAlias) : source,
						side === 'destination' ? path.join(sandbox.library, destinationAlias) : destination,
						sandbox.library,
					),
				).rejects.toThrow(/path alias/iu);
			}
			expect(await readFile(source, 'utf8')).toBe('new');
			expect(await readFile(destination, 'utf8')).toBe('keep');
		},
	);

	it.runIf(process.platform === 'win32')('allows case differences and literal tilde filenames', async () => {
		const source = path.join(sandbox.worktree, 'Literal~name');
		await writeFile(source, 'payload');
		await copyFileAtomic(source.toUpperCase(), path.join(sandbox.library, 'Literal~name'), sandbox.library);
		expect(await readText(sandbox.library, 'Literal~name')).toBe('payload');
	});

	it.runIf(process.platform === 'win32').each(['source', 'destination'])(
		'rejects a stream %s without replacing ordinary file contents',
		async side => {
			const source = path.join(sandbox.worktree, 'payload');
			const destination = path.join(sandbox.library, 'payload');
			await writeFile(source, 'new');
			await writeFile(destination, 'keep');
			await expect(
				copyFileAtomic(
					side === 'source' ? `${source}::$DATA` : source,
					side === 'destination' ? `${destination}::$DATA` : destination,
					sandbox.library,
				),
			).rejects.toThrow('alternate data streams');
			expect(await readFile(destination, 'utf8')).toBe('keep');
			expect(await readFile(source, 'utf8')).toBe('new');
		},
	);

	it.runIf(process.platform !== 'win32')('preserves ordinary colon filenames on POSIX', async () => {
		const source = path.join(sandbox.worktree, 'payload:local');
		const destination = path.join(sandbox.library, 'payload:local');
		await writeFile(source, 'payload');
		await copyFileAtomic(source, destination, sandbox.library);
		expect(await readFile(destination, 'utf8')).toBe('payload');
	});

	it('walks regular files in stable order and skips metadata and nested projects', async () => {
		await mkdir(path.join(sandbox.library, 'z'), {recursive: true});
		await mkdir(path.join(sandbox.library, 'nested'), {recursive: true});
		await mkdir(path.join(sandbox.library, '.git'), {recursive: true});
		await writeFile(path.join(sandbox.library, 'z', 'b.txt'), 'b');
		await writeFile(path.join(sandbox.library, 'a.txt'), 'a');
		await writeFile(path.join(sandbox.library, 'remote-repo.txt'), 'url\n');
		await writeFile(path.join(sandbox.library, '.git', 'config'), 'bad');
		await writeFile(path.join(sandbox.library, 'nested', 'secret'), 'nested');

		const result = await walkRegularFiles(sandbox.library, {
			excludedRoots: [path.join(sandbox.library, 'nested')],
		});
		expect(result.files).toEqual(['a.txt', 'z/b.txt']);
		expect(result.skipped.map(item => item.reason)).toContain('reserved');
		expect(result.skipped.map(item => item.reason)).toContain('nested-project');
	});

	it('returns an empty walk for a missing root', async () => {
		expect(await walkRegularFiles(path.join(sandbox.library, 'missing'))).toEqual({
			files: [],
			skipped: [],
		});
	});

	it('collects explicit directories while rejecting traversal and reserved paths', async () => {
		const project = path.join(sandbox.worktree, 'project');
		await mkdir(path.join(project, 'secrets'), {recursive: true});
		await writeFile(path.join(project, 'secrets', '.env'), 'TOKEN=x');
		await writeFile(path.join(project, 'remote-repo.txt'), 'payload?');
		const result = await collectSelectedFiles(project, [project], []);
		expect(result.files).toEqual(['secrets/.env']);
		expect(result.skipped).toContainEqual({
			relativePath: 'remote-repo.txt',
			reason: 'reserved',
		});
		await expect(collectSelectedFiles(project, [path.join(project, '..', 'outside')], [])).rejects.toThrow('escapes');
	});

	it('collects an explicit file and excludes a selected nested project', async () => {
		const project = path.join(sandbox.worktree, 'project');
		const nested = path.join(project, 'nested');
		await mkdir(nested, {recursive: true});
		await writeFile(path.join(project, 'one.txt'), 'one');
		await writeFile(path.join(nested, 'two.txt'), 'two');
		expect(await collectSelectedFiles(project, [path.join(project, 'one.txt'), nested], [nested])).toEqual({
			files: ['one.txt'],
			skipped: [{relativePath: 'nested', reason: 'nested-project'}],
		});
	});

	it('copies files byte-for-byte and refuses a directory destination', async () => {
		const source = path.join(sandbox.worktree, 'binary');
		const destination = path.join(sandbox.library, 'nested', 'binary');
		await writeFile(source, Buffer.from([0, 1, 2, 255]));
		await copyFileAtomic(source, destination, sandbox.library);
		expect(await readFile(destination)).toEqual(Buffer.from([0, 1, 2, 255]));
		expect(await filesEqual(source, destination)).toBe(true);

		const blocked = path.join(sandbox.library, 'blocked');
		await mkdir(blocked);
		await expect(copyFileAtomic(source, blocked, sandbox.library)).rejects.toThrow('non-file destination');
		await expect(copyFileAtomic(sandbox.worktree, path.join(sandbox.library, 'bad'), sandbox.library)).rejects.toThrow(
			'Only regular files',
		);
		expect(await filesEqual(source, path.join(sandbox.library, 'missing'))).toBe(false);
		await writeFile(path.join(sandbox.library, 'different'), 'different size');
		expect(await filesEqual(source, path.join(sandbox.library, 'different'))).toBe(false);
	});

	it.each(['directory', 'file'])('rejects copies beneath a nested Git %s marker', async markerType => {
		const source = path.join(sandbox.worktree, 'payload');
		await writeFile(source, 'parent');
		const child = path.join(sandbox.library, 'child');
		await mkdir(child);
		if (markerType === 'directory') await mkdir(path.join(child, '.git'));
		else await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
		const destination = path.join(child, 'new', 'payload');
		await expect(copyFileAtomic(source, destination, sandbox.library)).rejects.toThrow('nested Git project');
		await expect(stat(path.join(child, 'new'))).rejects.toMatchObject({code: 'ENOENT'});
	});

	it('removes tracked library payload and retains metadata', async () => {
		await mkdir(path.join(sandbox.library, 'src'), {recursive: true});
		await writeFile(path.join(sandbox.library, 'src', 'tracked.txt'), 'bad');
		await writeFile(path.join(sandbox.library, '.env'), 'good');
		await writeFile(path.join(sandbox.library, 'remote-repo.txt'), 'url\n');
		const result = await removeTrackedLibraryPaths(
			sandbox.library,
			new Set(['src/tracked.txt', 'remote-repo.txt']),
			[],
		);
		expect(result.removed).toEqual(['src/tracked.txt']);
		await expect(stat(path.join(sandbox.library, 'src'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
		expect(await readText(sandbox.library, '.env')).toBe('good');
		expect(await readText(sandbox.library, 'remote-repo.txt')).toBe('url\n');
	});

	it('skips nested tracked paths and preserves an exact directory conflict', async () => {
		const nested = path.join(sandbox.library, 'nested');
		await mkdir(path.join(nested, 'inside'), {recursive: true});
		await writeFile(path.join(nested, 'inside', 'keep'), 'keep');
		await mkdir(path.join(sandbox.library, 'conflict'), {recursive: true});
		await writeFile(path.join(sandbox.library, 'conflict', 'old'), 'old');
		const result = await removeTrackedLibraryPaths(sandbox.library, new Set(['nested/inside/keep', 'missing.txt']), [
			nested,
		]);
		expect(result.removed).toEqual([]);
		expect(result.skipped).toEqual([{relativePath: 'nested/inside/keep', reason: 'nested-project'}]);
		expect(await readText(nested, 'inside', 'keep')).toBe('keep');
		await expect(removeTrackedLibraryPaths(sandbox.library, new Set(['conflict']), [])).rejects.toThrow(
			/directory.*tracked/u,
		);
		expect(await readText(sandbox.library, 'conflict', 'old')).toBe('old');
	});

	it('checks that every destination remains inside its root', async () => {
		await expect(assertSafePath(sandbox.library, path.join(sandbox.library, '..', 'outside'))).rejects.toThrow(
			'escapes',
		);
		await expect(assertSafePath(sandbox.library, sandbox.library, {allowRoot: true})).resolves.toBeUndefined();
		await expect(
			assertSafePath(sandbox.library, path.join(sandbox.library, 'missing'), {
				allowMissing: false,
			}),
		).rejects.toThrow('does not exist');
		await writeFile(path.join(sandbox.library, 'file'), 'blocker');
		await expect(assertSafePath(sandbox.library, path.join(sandbox.library, 'file', 'child'))).rejects.toThrow(
			'non-directory blocks',
		);
	});

	it('does not follow directory links or junctions', async () => {
		const target = path.join(sandbox.root, 'link-target');
		const link = path.join(sandbox.library, 'linked');
		await mkdir(target);
		await writeFile(path.join(target, 'secret'), 'outside');
		await linkDirectory(target, link);
		const result = await walkRegularFiles(sandbox.library);
		expect(result.files).toEqual([]);
		expect(result.skipped).toContainEqual({
			relativePath: 'linked',
			reason: 'link',
		});
		await expect(assertSafePath(sandbox.library, path.join(link, 'secret'))).rejects.toThrow('not followed');
	});

	it('skips an exact indexed link but rejects a linked ancestor during cleanup', async () => {
		const outside = path.join(sandbox.root, 'outside');
		await mkdir(outside);
		await writeFile(path.join(outside, 'sentinel'), 'preserve');
		const link = path.join(sandbox.library, 'tracked');
		await linkDirectory(outside, link);
		expect(await removeTrackedLibraryPaths(sandbox.library, new Set(['tracked']), [])).toEqual({
			removed: [],
			skipped: [{relativePath: 'tracked', reason: 'link'}],
		});
		await expect(removeTrackedLibraryPaths(sandbox.library, new Set(['tracked/sentinel']), [])).rejects.toThrow(
			/links|junctions/u,
		);
		expect(await readText(outside, 'sentinel')).toBe('preserve');
	});

	it.each(['registered', 'git', 'metadata', 'link'])(
		'preserves a tracked directory containing a %s boundary',
		async kind => {
			const target = path.join(sandbox.library, 'conflict');
			const child = path.join(target, 'child');
			await mkdir(child, {recursive: true});
			await writeFile(path.join(child, 'sentinel'), 'keep');
			if (kind === 'git') await mkdir(path.join(child, '.git'));
			if (kind === 'metadata') await writeFile(path.join(child, 'remote-repo.txt'), 'metadata');
			if (kind === 'link') await linkDirectory(sandbox.worktree, path.join(child, 'alias'));
			const result = await removeTrackedLibraryPaths(
				sandbox.library,
				new Set(['conflict']),
				kind === 'registered' ? [child] : [],
			);
			expect(result.removed).toEqual([]);
			expect(await readText(child, 'sentinel')).toBe('keep');
		},
	);

	it('compares empty files and differences across multiple bounded blocks', async () => {
		const first = path.join(sandbox.worktree, 'first');
		const second = path.join(sandbox.library, 'second');
		await writeFile(first, '');
		await writeFile(second, '');
		expect(await filesEqual(first, second)).toBe(true);
		const contents = Buffer.alloc(2 * 64 * 1024 + 17, 42);
		await writeFile(first, contents);
		await writeFile(second, contents);
		expect(await filesEqual(first, second)).toBe(true);
		contents[contents.length - 1] = 43;
		await writeFile(second, contents);
		expect(await filesEqual(first, second)).toBe(false);
	});

	it('preserves an exact nested Git root during tracked cleanup', async () => {
		const nested = path.join(sandbox.library, 'nested');
		await mkdir(path.join(nested, '.git'), {recursive: true});
		await writeFile(path.join(nested, 'secret'), 'keep');
		const result = await removeTrackedLibraryPaths(sandbox.library, new Set(['nested']), []);
		expect(result.skipped).toEqual([{relativePath: 'nested', reason: 'nested-project'}]);
		expect(await readText(nested, 'secret')).toBe('keep');
	});

	it.each(['directory', 'file'])(
		'preserves payload below a worktree Git %s boundary inside a tracked directory conflict',
		async markerType => {
			const child = path.join(sandbox.worktree, 'conflict', 'child');
			await mkdir(child, {recursive: true});
			if (markerType === 'directory') await mkdir(path.join(child, '.git'));
			else await writeFile(path.join(child, '.git'), 'gitdir: elsewhere');
			const stored = path.join(sandbox.library, 'conflict', 'child', 'private');
			await mkdir(path.dirname(stored), {recursive: true});
			await writeFile(stored, 'child payload');
			const result = await removeTrackedLibraryPaths(sandbox.library, new Set(['conflict']), [], sandbox.worktree);
			expect(result.removed).toEqual([]);
			expect(result.skipped).toEqual([{relativePath: 'conflict', reason: 'nested-project'}]);
			expect(await readFile(stored, 'utf8')).toBe('child payload');
		},
	);

	it.runIf(process.platform === 'win32')('reserves metadata names regardless of casing', () => {
		expect(isReservedPayloadPath('.GIT/config')).toBe(true);
		expect(isReservedPayloadPath('nested/REMOTE-REPO.TXT')).toBe(true);
	});
});
