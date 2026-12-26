import {execFileSync} from 'node:child_process';
import {unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createTrackedPathMatcher, getGitlinkPaths, getTrackedFileSet, getTrackedFiles} from '../src/core/git.js';
import {createSandbox, fixtureGitEnvironment, git, initRepository, type Sandbox} from './helpers.js';

let sandbox: Sandbox | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await sandbox?.cleanup();
});

it('reuses native index membership and matches only entries or whole-segment ancestors', () => {
	const paths = new Set(Array.from({length: 10_000}, (_, i) => `project/layer/${i}/tracked`));
	paths.add('vendor/Child');
	const iterate = vi.spyOn(paths, Symbol.iterator);
	const matches = createTrackedPathMatcher(paths);
	expect(matches('project/layer/9999/tracked')).toBe(true);
	expect(matches('vendor/Child/deeper/file')).toBe(true);
	expect(matches('vendor/Childish/file')).toBe(false);
	expect(matches('project/layer/9999')).toBe(false);
	expect(matches('vendor/child/deeper/file')).toBe(process.platform === 'win32');
	if (process.platform !== 'win32') expect(iterate).not.toHaveBeenCalled();
});

it('reads index membership without encoding sort keys and retains ordered array output', async () => {
	sandbox = await createSandbox();
	await initRepository(sandbox.worktree, {commit: false});
	const names = [...Array.from({length: 200}, (_, index) => `file-${(index * 79) % 200}`), '\u{10000}', '\uE000', 'é'];
	await Promise.all(names.map(name => writeFile(path.join(sandbox!.worktree, name), 'synthetic')));
	await git(sandbox.worktree, 'add', '--all');
	await unlink(path.join(sandbox.worktree, names[0]!));
	const knownNames = new Set([...names, 'tracked.txt']);
	const encoding = vi.spyOn(Buffer, 'from');
	const tracked = await getTrackedFileSet(sandbox.worktree);
	expect(tracked).toEqual(knownNames);
	expect(encoding.mock.calls.filter(([value]) => typeof value === 'string' && knownNames.has(value))).toHaveLength(0);
	encoding.mockRestore();
	expect(await getTrackedFiles(sandbox.worktree)).toEqual(
		[...knownNames].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
	);
});

it('extracts only gitlink names from staged records, including the first and last record', async () => {
	await using fixture = await createSandbox();
	await initRepository(fixture.worktree);
	const head = await git(fixture.worktree, 'rev-parse', 'HEAD');
	const links = ['a-child', 'z-child-160000 inside', 'é-child'];
	if (process.platform !== 'win32') links.push('line\nbreak\tchild');
	for (const name of links) {
		await git(fixture.worktree, 'update-index', '--add', '--cacheinfo', `160000,${head},${name}`);
	}
	const ordinary = 'regular 160000 file';
	await writeFile(path.join(fixture.worktree, ordinary), 'ordinary');
	await git(fixture.worktree, 'add', '--', ordinary);
	const expected = links.slice().sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
	expect(await getGitlinkPaths(fixture.worktree)).toEqual(expected);
});

it.runIf(process.platform !== 'win32')(
	'validates ordinary indexed path bytes even when there are no gitlinks',
	async () => {
		await using fixture = await createSandbox();
		await initRepository(fixture.worktree);
		const filename = Buffer.concat([Buffer.from(path.join(fixture.worktree, 'raw-')), Buffer.from([0xff])]);
		await writeFile(filename, 'ordinary');
		await git(fixture.worktree, 'add', '--all');
		await expect(getGitlinkPaths(fixture.worktree)).rejects.toThrow(/valid UTF-8/u);
	},
);

it('deduplicates unmerged gitlinks without decoding ordinary stage records as one large string', async () => {
	await using fixture = await createSandbox();
	await initRepository(fixture.worktree);
	const head = await git(fixture.worktree, 'rev-parse', 'HEAD');
	const blob = await git(fixture.worktree, 'rev-parse', 'HEAD:tracked.txt');
	const records = Array.from({length: 256}, (_, i) => `100644 ${blob}\tfile-${i}`);
	records.push(`160000 ${head} 2\tsubmodule`, `160000 ${head} 3\tsubmodule`);
	execFileSync('git', ['update-index', '--index-info'], {
		cwd: fixture.worktree,
		env: fixtureGitEnvironment(),
		input: records.join('\n') + '\n',
	});
	const toString = vi.spyOn(Buffer.prototype, 'toString');
	const links = await getGitlinkPaths(fixture.worktree);
	const decodedWholeIndex = toString.mock.calls.some(
		([encoding, start, end], i) =>
			encoding === 'utf8' && start === undefined && end === undefined && toString.mock.contexts[i]!.length > 10_000,
	);
	toString.mockRestore();
	expect(links).toEqual(['submodule']);
	expect(decodedWholeIndex).toBe(false);
});

it('respects the checkout spelling rules for missing paths and whole indexed ancestors', () => {
	const indexed = new Set(['Data/É.env', 'Third-Party']);
	const sensitive = createTrackedPathMatcher(indexed, false);
	expect(sensitive('Data/é.env')).toBe(false);
	expect(sensitive('Data/E\u0301.env')).toBe(false);
	const normalized = createTrackedPathMatcher(indexed, false, true);
	expect(normalized('Data/E\u0301.env')).toBe(true);
	expect(normalized('data/E\u0301.env')).toBe(false);
	const folded = createTrackedPathMatcher(indexed, true, true);
	expect(folded('data/e\u0301.env')).toBe(true);
	expect(folded('third-party/private.env')).toBe(true);
	expect(folded('third-party-other/private.env')).toBe(false);
	expect([...indexed]).toEqual(['Data/É.env', 'Third-Party']);
});
