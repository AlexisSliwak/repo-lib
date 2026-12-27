import {afterEach, expect, it, vi} from 'vitest';
import {Operations} from '../desktop/operations.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {ConfigError} from '../src/core/config.js';
import {CancelledError, RecoveryRequiredError, RepoLibError, UsageError} from '../src/core/errors.js';
import {GitCommandError} from '../src/core/git.js';
import {ProfileRecoveryError} from '../src/core/profile-files.js';
import {runLineWorkflow} from '../src/ui/line-workflow.js';
import {workflowFailure} from '../src/ui/workflow-failure.js';

afterEach(() => vi.restoreAllMocks());

const privatePath = '/synthetic-worktree/client/.env';
const ioFailure = (code: string) =>
	Object.assign(new Error(code + ': open ' + privatePath), {code, syscall: 'open', path: privatePath});

it.each([
	['EDQUOT', /quota.*free/i],
	['EROFS', /read-only.*writ/i],
	['EBUSY', /in use.*close/i],
	['ETXTBSY', /in use.*close/i],
	['EMFILE', /too many files.*limit/i],
	['ENFILE', /too many files.*limit/i],
	['ENODEV', /drive.*connected/i],
	['ENXIO', /drive.*connected/i],
	['ESTALE', /drive.*review/i],
] as const)('gives a safe next step for %s without leaking paths or mislabelling diagnostics', async (code, advice) => {
	const error = ioFailure(code);
	const failure = workflowFailure(error, new AbortController().signal);
	expect(failure).toEqual({code: 1, message: expect.stringMatching(advice)});
	expect(failure.message).not.toContain(code);
	expect(failure.message).not.toMatch(/synthetic-worktree|client|\.env/u);
	const emit = vi.fn();
	const operations = new Operations(emit);
	const result = await operations.run(async () => {
		throw error;
	});
	expect(result).toEqual({status: 'failed', message: failure.message});
	expect(emit).not.toHaveBeenCalled();
});

it.each(['plain', 'json'] as const)('sends actionable advice to the correct %s command stream', async format => {
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
		stdout.push(String(value));
		callback?.(null);
		return true;
	});
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		stderr.push(String(value));
		return true;
	});
	const exit = await runLineWorkflow(async () => {
		throw ioFailure('EROFS');
	}, format);
	expect(exit).toBe(1);
	const [diagnostic, other] = format === 'json' ? [stderr, stdout] : [stdout, stderr];
	expect(other.join('')).toBe('');
	expect(diagnostic.join('')).toMatch(/read-only.*writ/iu);
	expect(diagnostic.join('')).not.toMatch(/EROFS|synthetic-worktree|\.env/u);
});

it('does not infer a missing Git installation from an ordinary missing file or folder name', () => {
	const signal = new AbortController().signal;
	const missing = Object.assign(new Error('Cannot open folder "spawn git logs".'), {code: 'ENOENT', syscall: 'open'});
	expect(workflowFailure(missing, signal)).toEqual({code: 1, message: missing.message});
	const spawn = Object.assign(new Error('spawn git ENOENT'), {code: 'ENOENT', syscall: 'spawn git'});
	expect(workflowFailure(spawn, signal)).toMatchObject({code: 1, message: expect.stringMatching(/install Git.*PATH/i)});
});

it('preserves more specific workflow, configuration, Git and index errors', () => {
	const error = ioFailure('ENODEV');
	const signal = new AbortController().signal;
	const git = new GitCommandError(privatePath, ['fetch'], {
		stdout: Buffer.alloc(0),
		stderr: Buffer.from('Authentication failed at ' + privatePath),
		exitCode: 128,
	});
	for (const specific of [
		new RepoLibError('The workspace changed. Reload the library.', 1, {cause: error}),
		new ConfigError('Check the registered worktree.', 'CONFIG_PATH_INVALID', {cause: error}),
		new Error('Git could not verify the complete index locally.', {cause: error}),
		git,
	]) {
		expect(workflowFailure(specific, signal)).toEqual({code: 1, message: specific.message});
	}
	const usage = Object.assign(new UsageError('Choose a saved file.'), {code: 'EBUSY'});
	expect(workflowFailure(usage, signal)).toEqual({code: 2, message: usage.message});
});

it('keeps cancellation and incomplete recovery ahead of filesystem advice', () => {
	const controller = new AbortController();
	const stop = new CancelledError('Stopped by the user.');
	controller.abort(stop);
	expect(workflowFailure(ioFailure('EBUSY'), controller.signal)).toEqual({code: 130, message: stop.message});
	for (const recovery of [
		new AtomicCleanupError('fixture.tmp', ioFailure('EROFS'), new Error('Could not remove staging.')),
		new ProfileRecoveryError('Check the partially restored project.'),
		new RecoveryRequiredError('Check the unfinished backup.'),
	]) {
		const wrapped = Object.assign(new Error('Recovery needed. ' + recovery.message, {cause: recovery}), {
			code: 'EBUSY',
		});
		expect(workflowFailure(wrapped, controller.signal)).toEqual({
			code: 130,
			reason: 'partial output',
			message: wrapped.message,
		});
	}
});
