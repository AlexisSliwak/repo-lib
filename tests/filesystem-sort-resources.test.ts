import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {collectSelectedFiles, removeTrackedLibraryPaths, walkRegularFiles} from '../src/core/filesystem.js';
import {sortPayloadPaths} from '../src/core/path-policy.js';
import {createSandbox, type Sandbox} from './helpers.js';

let sandbox: Sandbox;
beforeEach(async () => {
	sandbox = await createSandbox();
	await mkdir(sandbox.library);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await sandbox.cleanup();
});

it('preserves caller input, duplicate entries and significant filename whitespace', () => {
	const names = Object.freeze(['z ', 'a\n', ' z', 'a\n']);
	expect(sortPayloadPaths(names)).toEqual([' z', 'a\n', 'a\n', 'z ']);
	expect(names).toEqual(['z ', 'a\n', ' z', 'a\n']);
	expect(sortPayloadPaths([])).toEqual([]);
});

it('bounds filename encoding during a wide directory walk to linear work', async () => {
	const names = Array.from({length: 200}, (_, index) => `payload-${(index * 79) % 200}`);
	await Promise.all(names.map(name => writeFile(path.join(sandbox.worktree, name), 'synthetic')));
	const encoded = vi.spyOn(Buffer, 'from');
	const result = await walkRegularFiles(sandbox.worktree);
	const knownNames = new Set(names);
	const pathEncodings = encoded.mock.calls.filter(([value]) => typeof value === 'string' && knownNames.has(value));
	expect(result.files).toEqual([...names].sort());
	// One key per directory entry, then one per final portable payload path.
	expect(pathEncodings.length).toBeLessThanOrEqual(names.length * 2);
});

it('retains UTF-8 byte ordering across walking, explicit selection and pruning', async () => {
	// UTF-16 string sorting would incorrectly put the non-BMP name before U+E000.
	const names = ['\u{10000}', '\uE000', 'é', 'z', 'a'];
	const expected = ['a', 'z', 'é', '\uE000', '\u{10000}'];
	for (const name of names) {
		await writeFile(path.join(sandbox.worktree, name), 'synthetic');
		await writeFile(path.join(sandbox.library, name), 'synthetic');
	}
	expect((await walkRegularFiles(sandbox.worktree)).files).toEqual(expected);
	expect(
		(
			await collectSelectedFiles(
				sandbox.worktree,
				names.map(name => path.join(sandbox.worktree, name)),
				[],
			)
		).files,
	).toEqual(expected);
	expect((await removeTrackedLibraryPaths(sandbox.library, new Set(names), [])).removed).toEqual(expected);
});

it('orders complete portable paths across prefix-sharing directories', async () => {
	await mkdir(path.join(sandbox.worktree, 'a'));
	await writeFile(path.join(sandbox.worktree, 'a', 'z'), 'nested');
	await writeFile(path.join(sandbox.worktree, 'a.txt'), 'sibling');
	expect((await walkRegularFiles(sandbox.worktree)).files).toEqual(['a.txt', 'a/z']);
});
