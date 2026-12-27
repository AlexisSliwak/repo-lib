import {getEventListeners} from 'node:events';
import {cleanup} from 'ink-testing-library';
import {afterEach, expect, it, vi} from 'vitest';
import {CancelledError, UsageError} from '../src/core/errors.js';
import {AtomicCleanupError} from '../src/core/atomic-file.js';
import {ConfigError} from '../src/core/config.js';
import {GitCommandError} from '../src/core/git.js';
import {render} from './workflow-terminal.js';
import {WorkflowApp} from '../src/ui/workflow-app.js';

const observedExit = vi.hoisted(() => vi.fn());
vi.mock('ink', async importOriginal => {
	const ink = await importOriginal<typeof import('ink')>();
	return {
		...ink,
		useApp: () => {
			const app = ink.useApp();
			return {
				...app,
				exit: (value: Parameters<typeof app.exit>[0]) => {
					observedExit(value);
					app.exit(value);
				},
			};
		},
	};
});

afterEach(() => {
	cleanup();
	observedExit.mockClear();
});

it.each([false, true])('retains staging cleanup diagnostics after Ctrl-C (wrapped=%s)', async wrapped => {
	let finish!: () => void;
	const instance = render(
		<WorkflowApp
			interactive
			workflow={async ui => {
				ui.info('Waiting for synthetic staging');
				await new Promise<void>(resolve => {
					finish = resolve;
				});
				const failure = new AtomicCleanupError(
					'synthetic-private-stage.tmp',
					new Error('replacement denied'),
					new Error('cleanup denied'),
				);
				throw wrapped
					? new ConfigError(`Cannot save configuration. ${failure.message}`, 'CONFIG_INVALID', {cause: failure})
					: failure;
			}}
		/>,
	);
	await expect.poll(() => instance.lastFrame()).toContain('Waiting for synthetic staging');
	instance.stdin.write('\u0003');
	finish();
	await expect.poll(() => observedExit.mock.calls[0]?.[0]).toBe(130);
	expect(instance.frames.join('\n')).toContain('synthetic-private-stage.tmp');
	expect(instance.frames.join('\n')).toMatch(/cleanup\s+denied/u);
});

it.each([
	[
		new GitCommandError('fixture', ['pull'], {
			stdout: Buffer.alloc(0),
			stderr: Buffer.from('Cannot fast-forward'),
			exitCode: 128,
		}),
		1,
	],
	[new UsageError('Invalid argument'), 2],
	[new CancelledError(), 130],
])('exits the terminal with the public status for %s', async (error, expected) => {
	render(
		<WorkflowApp
			interactive={false}
			workflow={async () => {
				throw error;
			}}
		/>,
	);
	await expect.poll(() => observedExit.mock.calls[0]?.[0]).toBe(expected);
});

it.each(['text', 'select', 'confirm'] as const)('cancels a %s prompt before its first rendered frame', async kind => {
	let cancel!: () => void;
	const instance = render(
		<WorkflowApp
			interactive
			workflow={async ui => {
				await ui.confirm('Start transition');
				expect(getEventListeners(ui.signal!, 'abort')).toHaveLength(0);
				const pending =
					kind === 'text'
						? ui.text('New text prompt')
						: kind === 'select'
							? ui.select('New select prompt', [{label: 'Choice', value: 'choice'}])
							: ui.confirm('New confirm prompt');
				// Input can arrive after ask creates its promise but before React renders it.
				cancel();
				try {
					await pending;
				} finally {
					expect(getEventListeners(ui.signal!, 'abort')).toHaveLength(0);
				}
				ui.success('Must not complete');
			}}
		/>,
	);
	cancel = () => instance.stdin.write('\u0003');
	await expect.poll(() => instance.lastFrame()).toContain('Start transition');
	await instance.waitUntilRenderFlush();
	instance.stdin.write('y');
	await expect.poll(() => observedExit.mock.calls[0]?.[0], {timeout: 2000}).toBe(130);
	expect(instance.frames.join('\n')).not.toContain('Must not complete');
});
