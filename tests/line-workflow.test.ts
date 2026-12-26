import {afterEach, expect, it, vi} from 'vitest';
import {GitCommandError} from '../src/core/git.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {runLineWorkflow} from '../src/ui/line-workflow.js';

afterEach(() => vi.restoreAllMocks());

function captureOutput(): string[] {
	const output: string[] = [];
	vi.spyOn(process.stdout, 'write').mockImplementation((value, _encoding, callback) => {
		if (value !== '') output.push(String(value));
		callback?.(null);
		return true;
	});
	return output;
}

it('streams complete messages in order without terminal layout or styling', async () => {
	const output = captureOutput();
	const name = 'nested/' + 'a'.repeat(180);
	const result = await runLineWorkflow(async ui => {
		ui.info(name);
		expect(output.at(-1)).toBe(`• ${name}\n`);
		await ui.busy('Reading', async () => ui.warn('\u001b[31mwarning\u001b[0m'));
		ui.success('Finished');
	});
	expect(result).toBe(0);
	expect(output).toEqual(['repo-lib\n', `• ${name}\n`, '! warning\n', '✓ Finished\n']);
});

it('keeps diagnostics on stderr and emits only a complete result for a successful JSON request', async () => {
	const output = captureOutput();
	const errors: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		errors.push(String(value));
		return true;
	});
	const report = {files: ['a\nb', 'before\u001b[31mafter', 'word\u{e0001}']};
	expect(
		await runLineWorkflow(async ui => {
			ui.warn('Read warning');
			return report;
		}, 'json'),
	).toBe(0);
	expect(output).toHaveLength(1);
	expect(output[0]).not.toContain('\u001b');
	expect(output[0]).not.toContain('\u{e0001}');
	expect(JSON.parse(output[0]!)).toEqual(report);
	expect(errors.join('')).toContain('Read warning');
});

it('does not publish a JSON result after an interrupted check', async () => {
	const output = captureOutput();
	const errors: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		errors.push(String(value));
		return true;
	});
	expect(
		await runLineWorkflow(async () => {
			process.emit('SIGINT', 'SIGINT');
			return {files: ['stale']};
		}, 'json'),
	).toBe(130);
	expect(output).toEqual([]);
	expect(errors.join('')).toContain('Cancelled');
});

it.each([
	['fetch', 'Authentication failed', /credential helper/],
	['ls-remote', 'Unknown host', /connection/],
	['config', 'Invalid ref', /repository status/],
] as const)(
	'shows a safe recovery step for %s without forwarding raw Git output',
	async (command, detail, guidance) => {
		const output = captureOutput();
		const secret = 'https://user:fixture-credential@example.invalid/project?ticket=private';
		const failure = new GitCommandError('/private', [command, secret], {
			stdout: Buffer.from('sensitive'),
			stderr: Buffer.from(detail + ' ' + secret),
			exitCode: 128,
		});
		expect(
			await runLineWorkflow(async () => {
				throw failure;
			}),
		).toBe(1);
		const text = output.join('');
		expect(text).not.toMatch(/example\.invalid|fixture-credential|ticket=|sensitive/);
		expect(text).toMatch(guidance);
		expect(text).toContain('128');
	},
);

it.each([
	['ENOSPC', 'write file', /[Ff]ree some space/],
	['EACCES', 'open file', /folder permissions/],
	['EPERM', 'unlink file', /folder permissions/],
	['ENOENT', 'spawn git', /[Ii]nstall Git.*PATH/],
] as const)('gives actionable recovery guidance for %s in %s', async (code, message, advice) => {
	const output = captureOutput();
	expect(
		await runLineWorkflow(async () => {
			throw Object.assign(new Error(message + ' ' + code), {code});
		}),
	).toBe(1);
	expect(output.join('')).toMatch(advice);
});

it('drains active work after losing stdout and preserves cleanup diagnostics on stderr', async () => {
	const output = captureOutput();
	const errors: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		errors.push(String(value));
		return true;
	});
	const listeners = process.stdout.listeners('error');
	let cleanupFinished = false;
	const result = await runLineWorkflow(async ui => {
		await ui.busy('Copying', async () => {
			process.stdout.emit('error', new Error('broken pipe'));
			expect(ui.signal?.aborted).toBe(true);
			await new Promise<void>(resolve => setImmediate(resolve));
			cleanupFinished = true;
			throw new AtomicCleanupError('fixture.tmp', ui.signal!.reason, new Error('cleanup failed'));
		});
		ui.success('unexpected');
	});
	expect(result).toBe(1);
	expect(cleanupFinished).toBe(true);
	expect(errors.join('')).toMatch(/fixture\.tmp[\s\S]*cleanup failed/u);
	expect(errors.join('')).toContain('broken pipe');
	expect(output).toEqual(['repo-lib\n']);
	expect(process.stdout.listeners('error')).toEqual(listeners);
});

it('reports output failure after the last line is queued', async () => {
	const error = new Error('output device unavailable');
	vi.spyOn(process.stdout, 'write').mockImplementation((_value, _encoding, callback) => {
		if (callback)
			setImmediate(() => {
				callback(error);
				process.stdout.emit('error', error);
			});
		return true;
	});
	const errors: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		errors.push(String(value));
		return true;
	});
	expect(await runLineWorkflow(async ui => ui.success('Finished'))).toBe(1);
	expect(errors).toEqual(['repo-lib: Cannot write command output: output device unavailable\n']);
});

it('preserves cancellation while the final stdout write drains', async () => {
	vi.spyOn(process.stdout, 'write').mockImplementation((_value, _encoding, callback) => {
		if (callback)
			setImmediate(() => {
				process.emit('SIGINT', 'SIGINT');
				callback(null);
			});
		return true;
	});
	const errors: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation(value => {
		errors.push(String(value));
		return true;
	});
	expect(await runLineWorkflow(async ui => ui.info('Last listing entry'))).toBe(130);
	expect(errors.join('')).toContain('Cancelled');
});

it.each(['text', 'select', 'confirm'] as const)('fails a piped %s prompt before accepting input', async kind => {
	const output = captureOutput();
	expect(
		await runLineWorkflow(async ui => {
			if (kind === 'select') await ui.select('Choose', []);
			else await ui[kind]('Continue?');
			ui.success('unexpected');
		}),
	).toBe(1);
	expect(output).toEqual(['repo-lib\n', '× This command requires an interactive terminal for input.\n']);
});

it.each([false, true])(
	'drains interrupted work and preserves cleanup diagnostics (cleanup failed=%s)',
	async cleanupFailed => {
		const output = captureOutput();
		const listeners = process.listeners('SIGINT');
		const result = await runLineWorkflow(async ui => {
			await ui.busy('Copying', async () => {
				process.emit('SIGINT', 'SIGINT');
				expect(ui.signal?.aborted).toBe(true);
				await Promise.resolve();
				if (cleanupFailed)
					throw new AtomicCleanupError('fixture.tmp', ui.signal!.reason, new Error('fixture cleanup failed'));
			});
			ui.success('unexpected');
		});
		expect(result).toBe(130);
		expect(output.at(-1)).toMatch(cleanupFailed ? /fixture cleanup failed/u : /Cancelled/u);
		expect(output.join('')).not.toContain('unexpected');
		expect(process.listeners('SIGINT')).toEqual(listeners);
	},
);
