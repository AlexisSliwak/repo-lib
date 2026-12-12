import {describe, expect, it} from 'vitest';
import {CancelledError, RepoLibError, UsageError, exitCodeForError} from '../src/core/errors.js';
import {GitCommandError} from '../src/core/git.js';

describe('command exit codes', () => {
	it.each([2, 128, 130])('normalizes Git exit %i to an operational failure', exitCode => {
		const error = new GitCommandError('synthetic-project', ['pull'], {
			stdout: Buffer.alloc(0),
			stderr: Buffer.from('synthetic failure'),
			exitCode,
		});
		expect(exitCodeForError(error)).toBe(1);
	});

	it.each([
		[new RepoLibError('failed'), 1],
		[new UsageError('invalid argument'), 2],
		[new CancelledError(), 130],
		[new Error('failed'), 1],
		[{exitCode: 0}, 1],
		['failed', 1],
		[null, 1],
	])('maps %s to exit %i', (error, expected) => {
		expect(exitCodeForError(error)).toBe(expected);
	});
});
