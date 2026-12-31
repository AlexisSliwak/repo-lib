import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import type {ReadReviewFile, SelectOption, SyncReview, TransferReview, WorkflowUi} from '../src/core/workflows.js';

const execFileAsync = promisify(execFile);

/** Fixture setup must not inherit repository redirects, hooks, or user settings. */
export function fixtureGitEnvironment(): NodeJS.ProcessEnv {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
	return {
		...env,
		GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TEMPLATE_DIR: '',
		GIT_AUTHOR_NAME: 'Repo Lib Tests',
		GIT_AUTHOR_EMAIL: 'repo-lib@example.invalid',
		GIT_COMMITTER_NAME: 'Repo Lib Tests',
		GIT_COMMITTER_EMAIL: 'repo-lib@example.invalid',
		GIT_TERMINAL_PROMPT: '0',
	};
}

export interface Sandbox extends AsyncDisposable {
	root: string;
	worktree: string;
	library: string;
	configPath: string;
	options(cwd: string): {cwd: string; configPath: string};
	cleanup(): Promise<void>;
}

export async function createSandbox(): Promise<Sandbox> {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'repo-lib-workflow-')));
	const worktree = path.join(root, 'worktree');
	const library = path.join(root, 'library');
	const configPath = path.join(root, 'config', 'config.json');
	await mkdir(worktree, {recursive: true});
	const cleanup = () =>
		rm(root, {
			force: true,
			recursive: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	return {
		root,
		worktree,
		library,
		configPath,
		options: cwd => ({cwd, configPath}),
		cleanup,
		[Symbol.asyncDispose]: cleanup,
	};
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
	const result = await execFileAsync('git', ['-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args], {
		cwd,
		encoding: 'utf8',
		env: fixtureGitEnvironment(),
		windowsHide: true,
	});
	return result.stdout.trim();
}

export async function initRepository(directory: string, options: {commit?: boolean} = {}): Promise<void> {
	await mkdir(directory, {recursive: true});
	await git(directory, 'init', '-b', 'main');
	await writeFile(path.join(directory, 'tracked.txt'), 'tracked\n');
	await git(directory, 'add', 'tracked.txt');
	if (options.commit ?? true) {
		await git(directory, 'commit', '-m', 'initial');
	}
}

export async function createBareRemote(root: string): Promise<string> {
	const remote = path.join(root, 'remote.git');
	await mkdir(remote, {recursive: true});
	await git(remote, 'init', '--bare');
	return remote;
}

export function readText(...parts: string[]): Promise<string> {
	return readFile(path.join(...parts), 'utf8');
}

export function linkDirectory(target: string, link: string): Promise<void> {
	return symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/** Give a fixture repository an isolated upstream containing its current branch. */
export async function publishToBareRemote(sandbox: Sandbox, project: string, branch = 'main'): Promise<string> {
	const remote = await createBareRemote(sandbox.root);
	await git(project, 'remote', 'add', 'origin', remote);
	await git(project, 'push', '-u', 'origin', branch);
	return remote;
}

/** Windows-only fixture support; the shell receives only a validated test basename. */
export async function shortFilename(directory: string, name: string): Promise<string> {
	if (!/^[a-zA-Z0-9_.-]+$/u.test(name)) throw new Error('Unsafe short-name fixture');
	const result = await execFileAsync('cmd.exe', ['/d', '/c', `for %I in (${name}) do @echo %~snxI`], {
		cwd: directory,
		encoding: 'utf8',
		windowsHide: true,
	});
	return result.stdout.trim();
}

export class FakeUi implements WorkflowUi {
	readonly signal?: AbortSignal;
	readonly messages: Array<{kind: string; message: string}> = [];
	readonly reviews: SyncReview[] = [];
	readonly textAnswers: string[];
	readonly selectAnswers: string[];
	readonly confirmAnswers: boolean[];

	constructor(
		options: {
			signal?: AbortSignal;
			text?: string[];
			select?: string[];
			confirm?: boolean[];
		} = {},
	) {
		if (options.signal) this.signal = options.signal;
		this.textAnswers = [...(options.text ?? [])];
		this.selectAnswers = [...(options.select ?? [])];
		this.confirmAnswers = [...(options.confirm ?? [])];
	}

	messagesOf(kind: string): string[] {
		return this.messages.filter(item => item.kind === kind).map(item => item.message);
	}

	async text(message: string, placeholder?: string): Promise<string> {
		this.messages.push({kind: 'prompt:text', message});
		return this.textAnswers.shift() ?? placeholder ?? '';
	}

	async select(message: string, options: readonly SelectOption[]): Promise<string> {
		this.messages.push({kind: 'prompt:select', message});
		return this.selectAnswers.shift() ?? options[0]?.value ?? '';
	}

	async confirm(message: string): Promise<boolean> {
		this.messages.push({kind: 'prompt:confirm', message});
		return this.confirmAnswers.shift() ?? false;
	}

	async reviewSync(plan: SyncReview, _read: ReadReviewFile): Promise<boolean | string[]> {
		this.reviews.push(plan);
		return this.confirmAnswers.shift() ?? false;
	}

	reviewTransfer(message: string, _label: string, _plan: TransferReview) {
		return this.confirm(message);
	}

	info(message: string): void {
		this.messages.push({kind: 'info', message});
	}

	warn(message: string): void {
		this.messages.push({kind: 'warning', message});
	}

	success(message: string): void {
		this.messages.push({kind: 'success', message});
	}

	async busy<T>(message: string, operation: () => Promise<T>): Promise<T> {
		this.messages.push({kind: 'busy', message});
		return operation();
	}
}
