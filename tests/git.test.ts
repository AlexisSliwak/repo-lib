import {mkdtemp, mkdir, readFile, rename, realpath, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	GitCommandError,
	GitRepositoryNotFoundError,
	PullPreflightError,
	discoverGitRepositories,
	findGitRoot,
	getCurrentBranch,
	getRemotes,
	getTrackedFileSet,
	getTrackedFiles,
	getUntrackedNonIgnoredFiles,
	getUpstream,
	hasCleanTrackedWorktree,
	inspectPullPreflight,
	isGitWorkTree,
	pullFastForward,
	runGit,
} from '../src/core/git.js';
import {readText, linkDirectory, git, initRepository} from './helpers.js';

const temporaryDirectories: string[] = [];

async function tempDirectory(label: string): Promise<string> {
	const directory = await realpath(await mkdtemp(path.join(tmpdir(), `repo-lib-${label}-`)));
	temporaryDirectories.push(directory);
	return directory;
}

async function initializeRepository(directory: string): Promise<void> {
	await mkdir(directory, {recursive: true});
	await git(directory, 'init', '--initial-branch=main');
}

async function commitFile(
	directory: string,
	filename: string,
	contents: string | Buffer,
	message = filename,
): Promise<void> {
	const destination = path.join(directory, filename);
	await mkdir(path.dirname(destination), {recursive: true});
	await writeFile(destination, contents);
	await git(directory, 'add', '--', filename);
	await git(directory, 'commit', '-m', message);
}

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		temporaryDirectories.map(async directory => {
			await rm(directory, {
				force: true,
				maxRetries: 3,
				recursive: true,
				retryDelay: 50,
			});
		}),
	);
	temporaryDirectories.length = 0;
});

describe('repository inspection', () => {
	it.runIf(process.platform !== 'win32')(
		'rejects non-UTF-8 names during repository and untracked discovery',
		async () => {
			const root = await tempDirectory('raw-paths');
			await initializeRepository(root);
			await writeFile(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]), 'raw');
			await expect(getUntrackedNonIgnoredFiles(root)).rejects.toThrow(/UTF-8/u);
			await expect(discoverGitRepositories(root)).rejects.toThrow(/UTF-8/u);
		},
	);

	it
		.runIf(process.platform !== 'win32')
		.each(['trailing space ', 'embedded\nnewline', 'trailing-newline\n', 'trailing-carriage\r'])(
		'preserves the exact repository root for %j',
		async name => {
			const directory = await tempDirectory('root-identity');
			const root = path.join(directory, name);
			await initializeRepository(root);
			expect(await findGitRoot(root)).toBe(root);
			expect(await isGitWorkTree(root)).toBe(true);
			expect(await discoverGitRepositories(directory)).toEqual([root]);
		},
	);

	it.runIf(process.platform === 'win32')(
		'discovers uppercase Git markers without entering their administrative directories',
		async () => {
			const root = await tempDirectory('uppercase-marker');
			await initializeRepository(root);
			await rename(path.join(root, '.git'), path.join(root, '.GIT'));
			// A repository inside Git administration must never be discovered.
			await initializeRepository(path.join(root, '.GIT', 'internal'));
			expect(await discoverGitRepositories(root)).toEqual([root]);
		},
	);

	it('ignores inherited repository context while retaining global configuration', async () => {
		const root = await tempDirectory('environment');
		await initializeRepository(root);
		await commitFile(root, 'tracked.txt', 'tracked');
		const other = await tempDirectory('other-environment');
		await initializeRepository(other);
		await commitFile(other, 'other.txt', 'other');
		const globalConfig = path.join(other, 'global-config');
		await writeFile(globalConfig, '[repoLibTest]\n\ttransport = retained\n');
		vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
		vi.stubEnv('GIT_DIR', path.join(other, '.git'));
		vi.stubEnv('GIT_COMMON_DIR', path.join(other, '.git'));
		vi.stubEnv('GIT_WORK_TREE', other);
		vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));
		vi.stubEnv('GIT_OBJECT_DIRECTORY', path.join(other, 'missing-objects'));
		vi.stubEnv('GIT_CONFIG_COUNT', '1');
		vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
		vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
		expect(await findGitRoot(root)).toBe(root);
		expect(await getTrackedFiles(root)).toEqual(['tracked.txt']);
		expect((await runGit(root, ['config', '--get', 'repoLibTest.transport'])).stdout.toString().trim()).toBe(
			'retained',
		);
		expect(process.env.GIT_DIR).toBe(path.join(other, '.git'));
	});

	it.each(['REPO_LIB_KEY_FILE', 'Repo_Lib_Key_File'])('keeps %s out of Git subprocesses', async name => {
		const root = await tempDirectory('private-environment');
		await initializeRepository(root);
		const synthetic = path.join(root, 'synthetic-key');
		vi.stubEnv(name, synthetic);
		// --config-env fails if the named variable was absent in the Git process.
		const args = [`--config-env=repoLibTest.key=${name}`, 'config', '--get', 'repoLibTest.key'];
		for (const location of [root, {gitRoot: root}]) {
			const result = await runGit(location, args, {allowExitCodes: [0, 128]});
			expect(result.exitCode).toBe(128);
			expect(result.stdout).toHaveLength(0);
		}
		expect(process.env[name]).toBe(synthetic);
	});

	it('finds and canonicalizes the root from a nested directory', async () => {
		const root = await tempDirectory('root with spaces');
		await initializeRepository(root);
		const nested = path.join(root, 'nested', 'deeper');
		await mkdir(nested, {recursive: true});

		expect(await findGitRoot(nested)).toBe(await findGitRoot(root));
		expect(await isGitWorkTree(root)).toBe(true);
		expect(await isGitWorkTree(nested)).toBe(false);
	});

	it('throws a typed error outside a repository', async () => {
		const directory = await tempDirectory('not-repo');
		await expect(findGitRoot(directory)).rejects.toBeInstanceOf(GitRepositoryNotFoundError);
	});

	it('captures command failures without using a shell', async () => {
		const directory = await tempDirectory('command');
		await initializeRepository(directory);
		const metacharacter = 'file; echo should-not-run';

		await expect(runGit(directory, ['add', '--', metacharacter])).rejects.toMatchObject({
			name: 'GitCommandError',
			args: ['add', '--', metacharacter],
		});
		await expect(runGit(directory, ['definitely-not-a-command'])).rejects.toBeInstanceOf(GitCommandError);
	});

	it('supports expected non-zero exits and enforces output limits', async () => {
		const directory = await tempDirectory('run-options');
		await initializeRepository(directory);

		const expectedFailure = await runGit(directory, ['rev-parse', '--verify', 'missing-reference'], {
			allowExitCodes: [128],
		});
		expect(expectedFailure.exitCode).toBe(128);
		await expect(runGit(directory, ['status'], {maxOutputBytes: 0})).rejects.toBeInstanceOf(RangeError);
		await expect(runGit(directory, ['help', '-a'], {maxOutputBytes: 1})).rejects.toThrow('output exceeded');
	});

	it('lists every remote fetch URL in deterministic order', async () => {
		const root = await tempDirectory('remotes');
		await initializeRepository(root);
		await git(root, 'remote', 'add', 'zeta', 'https://example.test/zeta.git');
		await git(root, 'remote', 'add', 'alpha', 'https://example.test/alpha.git');
		await git(root, 'remote', 'set-url', '--add', 'alpha', 'ssh://example.test/alpha.git');

		expect(await getRemotes(root)).toEqual([
			{name: 'alpha', url: 'https://example.test/alpha.git'},
			{name: 'alpha', url: 'ssh://example.test/alpha.git'},
			{name: 'zeta', url: 'https://example.test/zeta.git'},
		]);
	});

	it('returns an empty remote and tracked-file collection for a new repository', async () => {
		const root = await tempDirectory('empty');
		await initializeRepository(root);

		expect(await getRemotes(root)).toEqual([]);
		expect(await getTrackedFiles(root)).toEqual([]);
		expect(await getTrackedFileSet(root)).toEqual(new Set());
		expect(await getUntrackedNonIgnoredFiles(root)).toEqual([]);
		expect(await isGitWorkTree(path.join(root, 'missing'))).toBe(false);
		expect(await isGitWorkTree(await tempDirectory('outside'))).toBe(false);
	});

	it.each([
		'https://example.test/one\nhttps://example.test/two',
		'https://example.test/one\n',
		'https://example.test/one\r',
	])('rejects a multiline remote URL without inventing separate remotes: %j', async url => {
		const root = await tempDirectory('multiline-remote');
		await initializeRepository(root);
		await git(root, 'config', 'remote.origin.url', url);
		await expect(getRemotes(root)).rejects.toThrow(/one non-empty.*line|single-line/u);
	});

	it('retains valid URL rewrites and significant spaces', async () => {
		const root = await tempDirectory('remote-rewrite');
		await initializeRepository(root);
		await git(root, 'config', 'remote.origin.url', 'short:repository ');
		await git(root, 'config', 'url.https://example.test/.insteadOf', 'short:');
		expect(await getRemotes(root)).toEqual([{name: 'origin', url: 'https://example.test/repository '}]);
	});

	it.each(['https://example.test/one\rmore', 'https://example.test/one\r'])(
		'rejects a rewrite containing a carriage return: %j',
		async replacement => {
			const root = await tempDirectory('remote-rewrite-invalid');
			await initializeRepository(root);
			await git(root, 'config', 'remote.origin.url', 'short:');
			await git(root, 'config', `url.${replacement}.insteadOf`, 'short:');
			await expect(getRemotes(root)).rejects.toThrow(/one non-empty.*line/u);
		},
	);

	it('discovers only non-ignored untracked files with intact portable names', async () => {
		const root = await tempDirectory('bulk-discovery');
		await initializeRepository(root);
		await commitFile(root, '.gitignore', '*.env\n');
		await writeFile(path.join(root, 'private.env'), 'ignored');
		await mkdir(path.join(root, 'nested'));
		await writeFile(path.join(root, 'nested', 'a space.txt'), 'new');
		await writeFile(path.join(root, 'é.txt'), 'unicode');
		const outside = await tempDirectory('external');
		await writeFile(path.join(outside, 'outside.txt'), 'external data');
		await linkDirectory(outside, path.join(root, 'nested', 'link'));
		expect(await getUntrackedNonIgnoredFiles(root)).toEqual(['nested/a space.txt', 'é.txt']);
	});

	it('returns all index entries including staged-new and deleted files', async () => {
		const root = await tempDirectory('tracked-ü');
		await initializeRepository(root);
		await commitFile(root, 'z.txt', 'z');
		await commitFile(root, 'nested/é.txt', 'unicode');
		await writeFile(path.join(root, 'new.txt'), 'new');
		await git(root, 'add', 'new.txt');
		await writeFile(path.join(root, '\uFFFD'), 'valid Unicode filename');
		await git(root, 'add', '\uFFFD');
		await writeFile(path.join(root, '.env'), 'secret');
		await unlink(path.join(root, 'z.txt'));

		expect(await getTrackedFiles(root)).toEqual(['nested/é.txt', 'new.txt', 'z.txt', '\uFFFD']);
	});

	it('discovers parent, nested, and .git-file worktrees but skips symlinks', async () => {
		const search = await tempDirectory('discover');
		await initializeRepository(search);
		await commitFile(search, 'root.txt', 'root');
		const nested = path.join(search, 'packages', 'nested');
		await initializeRepository(nested);
		const worktree = path.join(search, 'linked-worktree');
		await git(search, 'worktree', 'add', '--detach', worktree, 'HEAD');

		const external = await tempDirectory('external');
		await initializeRepository(external);
		const linked = path.join(search, 'linked');
		await linkDirectory(external, linked);

		const repositories = await discoverGitRepositories(search);
		expect(repositories).toContain(await findGitRoot(search));
		expect(repositories).toContain(await findGitRoot(nested));
		expect(repositories).toContain(await findGitRoot(worktree));
		expect(repositories).not.toContain(await findGitRoot(external));
	});
});

describe('pull preflight and execution', () => {
	async function createRemoteFixture(): Promise<{
		bare: string;
		primary: string;
		secondary: string;
	}> {
		const fixtureRoot = await tempDirectory('pull');
		const bare = path.join(fixtureRoot, 'remote.git');
		const primary = path.join(fixtureRoot, 'primary');
		const secondary = path.join(fixtureRoot, 'secondary');
		await mkdir(bare);
		await git(bare, 'init', '--bare', '--initial-branch=main');
		await initializeRepository(primary);
		await commitFile(primary, 'tracked.txt', 'one\n');
		await git(primary, 'remote', 'add', 'origin', bare);
		await git(primary, 'push', '-u', 'origin', 'main');
		await git(fixtureRoot, 'clone', '-c', 'core.autocrlf=false', bare, secondary);
		return {bare, primary, secondary};
	}

	it('ignores untracked payload while detecting tracked dirtiness', async () => {
		const {bare, secondary} = await createRemoteFixture();
		await writeFile(path.join(secondary, '.env'), 'secret');

		expect(await hasCleanTrackedWorktree(secondary)).toBe(true);
		expect(await getCurrentBranch(secondary)).toBe('main');
		expect(await getUpstream(secondary)).toBe('origin/main');
		expect(await inspectPullPreflight(secondary, bare)).toMatchObject({
			branch: 'main',
			upstream: 'origin/main',
			remoteName: 'origin',
			remoteUrl: bare,
		});

		await writeFile(path.join(secondary, 'tracked.txt'), 'dirty\n');
		expect(await hasCleanTrackedWorktree(secondary)).toBe(false);
		await expect(inspectPullPreflight(secondary, bare)).rejects.toMatchObject({
			reason: 'dirty-worktree',
		});
	});

	it.each(['remote name', 'chained rewrite'])(
		'rejects a selected URL reinterpreted through a %s before fetching',
		async kind => {
			const {bare, primary, secondary} = await createRemoteFixture();
			const other = path.join(await tempDirectory('other-remote'), 'other.git');
			await git(primary, 'clone', '--bare', bare, other);
			await commitFile(primary, 'tracked.txt', 'wrong repository update\n');
			await git(primary, 'push', other, 'main');
			let selected = bare;
			if (kind === 'remote name') {
				selected = 'selected';
				await git(secondary, 'clone', '--bare', bare, selected);
				await git(secondary, 'remote', 'set-url', 'origin', selected);
				await git(secondary, 'remote', 'add', selected, other);
			} else {
				await git(secondary, 'remote', 'set-url', 'origin', 'shortcut:');
				await git(secondary, 'config', `url.${bare}.insteadOf`, 'shortcut:');
				await git(secondary, 'config', `url.${other}.insteadOf`, bare);
			}
			expect((await getRemotes(secondary)).find(remote => remote.name === 'origin')?.url).toBe(selected);
			// This is the transport target Git resolves without making a connection.
			expect((await runGit(secondary, ['ls-remote', '--get-url', '--', selected])).stdout.toString().trim()).toBe(
				other,
			);
			const before = await git(secondary, 'rev-parse', 'HEAD');
			await expect(pullFastForward(secondary, selected, async () => {})).rejects.toMatchObject({
				reason: 'remote-url-mismatch',
			});
			expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(before);
			expect(await readText(secondary, 'tracked.txt')).toBe('one\n');
			await expect(readFile(path.join(secondary, '.git', 'FETCH_HEAD'))).rejects.toMatchObject({code: 'ENOENT'});
		},
	);

	it.each(['ordinary rewrite', 'second fetch URL', 'relative fetch URL'])(
		'still pulls the selected repository using an unambiguous %s',
		async kind => {
			const {bare, primary, secondary} = await createRemoteFixture();
			let selected = bare;
			if (kind === 'ordinary rewrite') {
				await git(secondary, 'remote', 'set-url', 'origin', 'shortcut:');
				await git(secondary, 'config', `url.${bare}.insteadOf`, 'shortcut:');
			} else if (kind === 'second fetch URL') {
				await git(secondary, 'remote', 'set-url', 'origin', path.join(secondary, 'missing-remote'));
				await git(secondary, 'remote', 'set-url', '--add', 'origin', bare);
			} else {
				selected = path.relative(secondary, bare);
				await git(secondary, 'remote', 'set-url', 'origin', selected);
			}
			await commitFile(primary, 'tracked.txt', 'correct update\n');
			await git(primary, 'push');
			await pullFastForward(secondary, selected, async () => {});
			expect(await readText(secondary, 'tracked.txt')).toBe('correct update\n');
			expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(await git(primary, 'rev-parse', 'HEAD'));
		},
	);

	it('detects dirty tracked submodule content despite ignore configuration', async () => {
		const {bare, secondary} = await createRemoteFixture();
		const child = path.join(secondary, 'child');
		await initRepository(child);
		await git(secondary, 'add', 'child');
		await git(secondary, 'commit', '-m', 'track child');
		await git(secondary, 'config', 'diff.ignoreSubmodules', 'all');
		await writeFile(path.join(child, '.env'), 'untracked payload');
		expect(await hasCleanTrackedWorktree(secondary)).toBe(true);
		await writeFile(path.join(child, 'tracked.txt'), 'dirty child');
		expect(await hasCleanTrackedWorktree(secondary)).toBe(false);
		await expect(inspectPullPreflight(secondary, bare)).rejects.toMatchObject({reason: 'dirty-worktree'});
		await git(child, 'add', 'tracked.txt');
		expect(await hasCleanTrackedWorktree(secondary)).toBe(false);
		await git(child, 'commit', '-m', 'changed child head');
		expect(await hasCleanTrackedWorktree(secondary)).toBe(false);
	});

	it('rejects detached HEAD, missing upstream, and URL mismatch', async () => {
		const {bare, secondary} = await createRemoteFixture();

		await expect(inspectPullPreflight(secondary, 'https://wrong.example/repository.git')).rejects.toMatchObject({
			reason: 'remote-url-mismatch',
		});

		await git(secondary, 'checkout', '--detach');
		await expect(inspectPullPreflight(secondary, bare)).rejects.toMatchObject({
			reason: 'detached-head',
		});

		await git(secondary, 'checkout', '-b', 'no-upstream');
		await expect(inspectPullPreflight(secondary, bare)).rejects.toMatchObject({
			reason: 'missing-upstream',
		});
	});

	it('rejects an upstream that is another local branch', async () => {
		const root = await tempDirectory('local-upstream');
		await initializeRepository(root);
		await commitFile(root, 'tracked.txt', 'tracked');
		await git(root, 'checkout', '-b', 'topic');
		await git(root, 'branch', '--set-upstream-to=main');

		expect(await getUpstream(root)).toBe('main');
		await expect(inspectPullPreflight(root, 'anything')).rejects.toMatchObject({
			reason: 'local-upstream',
		});
	});

	it('pulls a remote update with --ff-only', async () => {
		const {bare, primary, secondary} = await createRemoteFixture();
		await commitFile(primary, 'tracked.txt', 'two\n', 'second');
		await git(primary, 'push');

		const reviewed: string[] = [];
		const result = await pullFastForward(secondary, bare, async update => {
			expect(await readText(secondary, 'tracked.txt')).toBe('one\n');
			expect(update.commits).toBe(1);
			reviewed.push(...update.changes);
		});
		expect(reviewed).toEqual(['Modify "tracked.txt"']);
		expect(result.branch).toBe('main');
		expect(await readText(secondary, 'tracked.txt')).toBe('two\n');
	});

	it.each(['ignored file', 'ignored directory', 'untracked file'])(
		'preserves an %s that collides with incoming tracked source',
		async kind => {
			const {bare, primary, secondary} = await createRemoteFixture();
			await commitFile(primary, 'private.env', 'incoming tracked source');
			await git(primary, 'push');
			if (kind.startsWith('ignored')) {
				await mkdir(path.join(secondary, '.git', 'info'), {recursive: true});
				await writeFile(path.join(secondary, '.git', 'info', 'exclude'), 'private.env\n');
			}
			const payload = kind === 'ignored directory' ? 'private.env/secret' : 'private.env';
			await mkdir(path.dirname(path.join(secondary, payload)), {recursive: true});
			await writeFile(path.join(secondary, payload), 'local payload');
			const head = await git(secondary, 'rev-parse', 'HEAD');
			await expect(
				pullFastForward(secondary, bare, async () => {
					throw new Error('Unexpected approval');
				}),
			).rejects.toThrow(/Git would replace an untracked/);
			expect(await readText(secondary, payload)).toBe('local payload');
			expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(head);
			expect(await getTrackedFiles(secondary)).not.toContain('private.env');
		},
	);

	it('surfaces non-fast-forward pull failures as GitCommandError', async () => {
		const {bare, primary, secondary} = await createRemoteFixture();
		await commitFile(primary, 'upstream.txt', 'remote\n');
		await git(primary, 'push');
		await commitFile(secondary, 'local.txt', 'local\n');

		await expect(pullFastForward(secondary, bare, async () => {})).rejects.toBeInstanceOf(GitCommandError);
	});

	it('does not merge an earlier FETCH_HEAD when the current fetch fails', async () => {
		const {bare, primary, secondary} = await createRemoteFixture();
		await commitFile(primary, 'tracked.txt', 'fetched but not merged');
		await git(primary, 'push');
		await git(secondary, 'fetch', 'origin');
		const head = await git(secondary, 'rev-parse', 'HEAD');
		await rename(bare, `${bare}-offline`);
		await expect(pullFastForward(secondary, bare, async () => {})).rejects.toBeInstanceOf(GitCommandError);
		expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(head);
		expect(await readText(secondary, 'tracked.txt')).toBe('one\n');
	});

	it('exposes stable typed preflight errors', () => {
		const error = new PullPreflightError('missing-upstream', 'missing');
		expect(error).toMatchObject({
			name: 'PullPreflightError',
			reason: 'missing-upstream',
			message: 'missing',
		});
	});

	it('pulls the configured source ref through a renamed fetch mapping', async () => {
		const {bare, primary, secondary} = await createRemoteFixture();
		await git(secondary, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/renamed');
		await git(secondary, 'fetch', 'origin');
		expect(await getUpstream(secondary)).toBe('origin/renamed');
		await commitFile(primary, 'tracked.txt', 'mapped update\n');
		await git(primary, 'push');
		await pullFastForward(secondary, bare, async () => {});
		expect(await readText(secondary, 'tracked.txt')).toBe('mapped update\n');
	});

	it('does not reuse a Git root after its repository metadata disappears', async () => {
		const root = await tempDirectory('root-lifetime');
		await initializeRepository(root);
		expect(await findGitRoot(root)).toBe(root);
		await rm(path.join(root, '.git'), {recursive: true});
		await expect(findGitRoot(root)).rejects.toBeInstanceOf(GitRepositoryNotFoundError);
	});

	it('rejects multiple upstream merge refs instead of selecting one implicitly', async () => {
		const {bare, secondary} = await createRemoteFixture();
		await git(secondary, 'config', '--add', 'branch.main.merge', 'refs/heads/another');
		await expect(pullFastForward(secondary, bare, async () => {})).rejects.toThrow('Exactly one upstream');
	});

	it('does not fetch or update Git when cancellation was already requested', async () => {
		const {bare, primary, secondary} = await createRemoteFixture();
		await commitFile(primary, 'tracked.txt', 'new remote state');
		await git(primary, 'push');
		const head = await git(secondary, 'rev-parse', 'HEAD');
		const controller = new AbortController();
		controller.abort(new Error('cancelled before pull'));
		await expect(pullFastForward(secondary, bare, async () => {}, controller.signal)).rejects.toThrow(
			'cancelled before pull',
		);
		expect(await git(secondary, 'rev-parse', 'HEAD')).toBe(head);
	});
});
