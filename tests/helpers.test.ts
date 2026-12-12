import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {afterEach, expect, it, vi} from 'vitest';
import {readText, createSandbox, git, initRepository} from './helpers.js';

afterEach(() => vi.unstubAllEnvs());

it('keeps fixture Git commands inside their requested repository despite inherited context', async () => {
	await using sandbox = await createSandbox();
	const first = path.join(sandbox.worktree, 'first');
	const other = path.join(sandbox.worktree, 'other');
	await initRepository(first);
	await initRepository(other);
	await writeFile(path.join(first, 'first-only'), 'fixture');
	vi.stubEnv('GIT_DIR', path.join(other, '.git'));
	vi.stubEnv('GIT_WORK_TREE', other);
	vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));
	expect(await git(first, 'rev-parse', '--show-toplevel')).toBe(first.replaceAll('\\', '/'));
	await git(first, 'add', '--', 'first-only');
	vi.unstubAllEnvs();
	expect(await git(other, 'ls-files')).toBe('tracked.txt');
	expect(await git(first, 'ls-files')).toContain('first-only');
});

it('ignores personal global configuration and injected configuration during fixture setup', async () => {
	await using sandbox = await createSandbox();
	const globalConfig = path.join(sandbox.root, 'global');
	await writeFile(globalConfig, '[fixture]\n\tmarker = personal\n');
	vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
	vi.stubEnv('GIT_CONFIG_COUNT', '1');
	vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
	vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
	const project = path.join(sandbox.worktree, 'project');
	await initRepository(project);
	expect(await git(project, 'rev-parse', '--is-bare-repository')).toBe('false');
	await expect(git(project, 'config', '--get', 'fixture.marker')).rejects.toThrow();
	expect(await readText(project, 'tracked.txt')).toBe('tracked\n');
});
