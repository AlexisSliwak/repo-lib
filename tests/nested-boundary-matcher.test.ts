import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, it, vi} from 'vitest';
import {createNestedProjectMatcher, pathCrossesNestedProject} from '../src/core/path-policy.js';
import {collectSelectedFiles, removeTrackedLibraryPaths, walkRegularFiles} from '../src/core/filesystem.js';
import {readText, createSandbox} from './helpers.js';

it('matches the existing containment policy for roots, descendants, siblings, and normalized paths', () => {
	const base = path.resolve('synthetic-worktree');
	const candidates = [
		base,
		path.dirname(base),
		path.join(base, 'child'),
		path.join(base, 'child', 'file'),
		path.join(base, 'child-other', 'file'),
		path.join(base, 'CHILD', 'file'),
		path.join(base, 'child', '..', 'sibling'),
		path.join(base, '子', '😀'),
		path.join(base, '..', 'outside'),
	];
	const rootSets = [
		[],
		[path.join(base, 'child')],
		[path.join(base, 'child') + path.sep],
		[path.join(base, 'child'), path.join(base, 'child', 'deep'), path.join(base, 'child')],
		[base],
		[path.parse(base).root],
		[path.join(base, '子')],
	];
	if (process.platform === 'win32') {
		candidates.push(
			'C:\\child\\payload',
			'D:\\child\\payload',
			'\\\\server\\share\\child\\payload',
			'\\\\server\\other\\child',
		);
		rootSets.push(['C:\\child'], ['D:\\'], ['\\\\server\\share\\child'], ['\\\\server\\share\\']);
	}
	for (const roots of rootSets) {
		const matches = createNestedProjectMatcher(roots);
		for (const candidate of candidates)
			expect(matches(candidate), JSON.stringify({roots, candidate})).toBe(pathCrossesNestedProject(candidate, roots));
	}
});

it('normalizes each boundary once and each candidate once rather than each candidate-boundary pair', () => {
	const base = path.resolve('synthetic-worktree');
	const roots = Array.from({length: 100}, (_, index) => path.join(base, `child-${index}`));
	const candidates = Array.from({length: 1000}, (_, index) => path.join(base, 'payload', `${index}`));
	const resolve = vi.spyOn(path, 'resolve');
	try {
		const matches = createNestedProjectMatcher(roots);
		const results = candidates.map(matches);
		const normalizationCount = resolve.mock.calls.length;
		expect(results.every(value => !value)).toBe(true);
		expect(normalizationCount).toBe(roots.length + candidates.length);
	} finally {
		resolve.mockRestore();
	}
});

it('rebuilds boundary snapshots between operations and preserves excluded payload during walk, selection, and pruning', async () => {
	await using sandbox = await createSandbox();
	const protectedRoot = path.join(sandbox.library, 'child');
	await mkdir(protectedRoot, {recursive: true});
	await writeFile(path.join(protectedRoot, 'payload'), 'protected');
	await writeFile(path.join(sandbox.library, 'ordinary'), 'ordinary');
	const boundaries = Array.from({length: 100}, (_, index) => path.join(sandbox.library, `other-${index}`));
	expect((await walkRegularFiles(sandbox.library, {excludedRoots: boundaries})).files).toEqual([
		'child/payload',
		'ordinary',
	]);
	boundaries.push(protectedRoot);
	const walked = await walkRegularFiles(sandbox.library, {excludedRoots: boundaries});
	expect(walked.files).toEqual(['ordinary']);
	expect(walked.skipped).toContainEqual({relativePath: 'child', reason: 'nested-project'});
	const selected = await collectSelectedFiles(
		sandbox.library,
		[sandbox.library, path.join(protectedRoot, 'payload')],
		boundaries,
	);
	expect(selected.files).toEqual(['ordinary']);
	expect(selected.skipped).toContainEqual({relativePath: 'child/payload', reason: 'nested-project'});
	const removed = await removeTrackedLibraryPaths(sandbox.library, new Set(['child/payload', 'ordinary']), boundaries);
	expect(removed.removed).toEqual(['ordinary']);
	expect(removed.skipped).toEqual([{relativePath: 'child/payload', reason: 'nested-project'}]);
	expect(await readText(protectedRoot, 'payload')).toBe('protected');
});

it('prepares excluded roots once across disjoint explicit directory walks', async () => {
	await using sandbox = await createSandbox();
	const selected = Array.from({length: 24}, (_, index) => path.join(sandbox.worktree, 'selected-' + index));
	const excluded = Array.from({length: 50}, (_, index) => path.join(sandbox.worktree, 'protected-' + index));
	const excludedSet = new Set(excluded);
	for (const directory of selected) {
		await mkdir(directory);
		await writeFile(path.join(directory, 'payload'), 'synthetic');
	}
	const resolve = vi.spyOn(path, 'resolve');
	try {
		const {files} = await collectSelectedFiles(sandbox.worktree, selected, excluded);
		expect(files).toHaveLength(selected.length);
		expect(resolve.mock.calls.filter(args => args.length === 1 && excludedSet.has(args[0]!))).toHaveLength(
			excluded.length,
		);
	} finally {
		resolve.mockRestore();
	}
});
