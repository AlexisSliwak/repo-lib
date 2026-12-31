import {afterEach, expect, it, vi} from 'vitest';
import {Operations} from '../desktop/operations.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {ConfigError} from '../src/core/config.js';
import {CancelledError, RecoveryRequiredError, RepoLibError} from '../src/core/errors.js';
import {GitCommandError} from '../src/core/git.js';
import {ProfileRecoveryError} from '../src/core/profile-files.js';
import {workflowFailure} from '../desktop/workflow-failure.js';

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
	expect(failure).toEqual({status: 'failed', message: expect.stringMatching(advice)});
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

it('does not infer a missing Git installation from an ordinary missing file or folder name', () => {
	const signal = new AbortController().signal;
	const missing = Object.assign(new Error('Cannot open folder "spawn git logs".'), {code: 'ENOENT', syscall: 'open'});
	expect(workflowFailure(missing, signal)).toEqual({status: 'failed', message: missing.message});
	const spawn = Object.assign(new Error('spawn git ENOENT'), {code: 'ENOENT', syscall: 'spawn git'});
	expect(workflowFailure(spawn, signal)).toMatchObject({
		status: 'failed',
		message: expect.stringMatching(/install Git.*PATH/i),
	});
});

it.each([2, 128, 130])('preserves specific workflow, configuration and index errors even on Git exit %i', exitCode => {
	const error = ioFailure('ENODEV');
	const signal = new AbortController().signal;
	const git = new GitCommandError(privatePath, ['fetch'], {
		stdout: Buffer.alloc(0),
		stderr: Buffer.from('Authentication failed at ' + privatePath),
		exitCode,
	});
	for (const specific of [
		new RepoLibError('The workspace changed. Reload the library.', {cause: error}),
		new ConfigError('Check the registered worktree.', 'CONFIG_PATH_INVALID', {cause: error}),
		new Error('Git could not verify the complete index locally.', {cause: error}),
		git,
	]) {
		expect(workflowFailure(specific, signal)).toEqual({status: 'failed', message: specific.message});
	}
	const selected = Object.assign(new RepoLibError('Choose a saved file.'), {code: 'EBUSY'});
	expect(workflowFailure(selected, signal)).toEqual({status: 'failed', message: selected.message});
});

it('keeps cancellation and incomplete recovery ahead of filesystem advice', () => {
	const controller = new AbortController();
	const stop = new CancelledError('Stopped by the user.');
	controller.abort(stop);
	expect(workflowFailure(ioFailure('EBUSY'), controller.signal)).toEqual({status: 'cancelled', message: stop.message});
	for (const recovery of [
		new AtomicCleanupError('fixture.tmp', ioFailure('EROFS'), new Error('Could not remove staging.')),
		new ProfileRecoveryError('Check the partially restored project.'),
		new RecoveryRequiredError('Check the unfinished backup.'),
	]) {
		const wrapped = Object.assign(new Error('Recovery needed. ' + recovery.message, {cause: recovery}), {
			code: 'EBUSY',
		});
		expect(workflowFailure(wrapped, controller.signal)).toEqual({
			status: 'cancelled',
			reason: 'partial output',
			message: wrapped.message,
		});
	}
});
