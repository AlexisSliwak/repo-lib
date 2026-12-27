import {cleanup, render} from 'ink-testing-library';
import {afterEach, describe, expect, it} from 'vitest';
import {WorkflowApp} from '../src/ui/workflow-app.js';

afterEach(() => cleanup());

function renderRawTerminal(element: Parameters<typeof render>[0]) {
	const instance = render(element);
	// ink-testing-library's setRawMode is a no-op. Explicitly model a terminal with echo disabled.
	Object.assign(instance.stdin, {isRaw: true});
	return instance;
}

async function waitForFrame(frames: readonly string[], pattern: RegExp): Promise<string> {
	const latestVisibleFrame = (): string => frames.findLast(frame => frame.trim().length > 0) ?? '';
	await expect.poll(latestVisibleFrame, {timeout: 2000}).toMatch(pattern);
	return latestVisibleFrame();
}

async function waitForInputFrame(frames: readonly string[], pattern: RegExp): Promise<string> {
	const frame = await waitForFrame(frames, pattern);
	await new Promise<void>(resolve => {
		setImmediate(resolve);
	});
	return frame;
}

describe('WorkflowApp', () => {
	it('preserves ordered message bursts across asynchronous work and terminal failure', async () => {
		const instance = render(
			<WorkflowApp
				interactive={false}
				workflow={async ui => {
					for (let index = 0; index < 120; index++) ui.info(`payload-${index.toString().padStart(3, '0')}`);
					await new Promise<void>(resolve => setImmediate(resolve));
					ui.warn('after payload');
					ui.success('final message');
					throw new Error('terminal failure');
				}}
			/>,
		);
		const frame = await waitForFrame(instance.frames, /terminal failure/u);
		const expected = [
			...Array.from({length: 120}, (_, index) => `payload-${index.toString().padStart(3, '0')}`),
			'after payload',
			'final message',
			'terminal failure',
		];
		let position = -1;
		for (const message of expected) {
			const next = frame.indexOf(message);
			expect(next).toBeGreaterThan(position);
			expect(frame.indexOf(message, next + message.length)).toBe(-1);
			position = next;
		}
	});

	it('renders select, text, confirmation, busy, and success states', async () => {
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					const choice = await ui.select('Choose a mode', [
						{label: 'First', value: 'first'},
						{label: 'Second', value: 'second'},
					]);
					const name = await ui.text('Enter a value');
					const confirmed = await ui.confirm('Continue?');
					await ui.busy('Working', async () => Promise.resolve());
					ui.info(`${choice}:${name}`);
					if (confirmed) {
						ui.success('Complete');
					}
				}}
			/>,
		);
		await waitForInputFrame(instance.frames, /Choose a mode/u);
		instance.stdin.write('\u001B[B');
		await waitForInputFrame(instance.frames, /[❯>] Second/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance.frames, /Enter a value/u);
		instance.stdin.write('value');
		await waitForFrame(instance.frames, /value/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance.frames, /Continue\?/u);
		instance.stdin.write('y');
		const frame = await waitForFrame(instance.frames, /Complete/u);
		expect(frame).toContain('second:value');
		expect(frame).toContain('✓');
	});

	it('reports prompt requirements without ANSI in a non-interactive run', async () => {
		const instance = render(
			<WorkflowApp
				interactive={false}
				workflow={async ui => {
					await ui.confirm('Cannot ask');
				}}
			/>,
		);
		const frame = await waitForFrame(instance.frames, /interactive terminal/u);
		expect(frame).not.toContain('\u001B[');
		expect(frame).toContain('×');
	});

	it('renders workflow errors', async () => {
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async () => {
					throw new Error('broken');
				}}
			/>,
		);
		expect(await waitForFrame(instance.frames, /broken/u)).toContain('×');
	});

	it('resets input state between consecutive text prompts', async () => {
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					const first = await ui.text('First directory', 'first');
					const second = await ui.text('Second directory', 'second');
					ui.success(first + ':' + second);
				}}
			/>,
		);
		await waitForInputFrame(instance.frames, /First directory/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance.frames, /Second directory/u);
		instance.stdin.write('\r');
		expect(await waitForFrame(instance.frames, /first:second/u)).toContain('first:second');
	});

	it('keeps placeholder examples out of submitted values and preserves the safe confirmation default', async () => {
		const answers: (string | boolean)[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('New name', 'Example', {initial: ''}));
					answers.push(await ui.text('Edit name', 'Example', {initial: 'Current'}));
					answers.push(await ui.confirm('Proceed?', 'Export backup'));
					ui.info('Finished');
				}}
			/>,
		);
		expect(await waitForInputFrame(instance.frames, /New name/u)).toContain('Example');
		instance.stdin.write('\r');
		expect(await waitForInputFrame(instance.frames, /Edit name/u)).toContain('Current');
		instance.stdin.write('\r');
		const frame = await waitForInputFrame(instance.frames, /Proceed\?/u);
		expect(frame).toContain('Export backup');
		expect(frame).toMatch(/Enter.*No/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['', 'Current', false]);
	});

	it('accepts input as soon as a hidden prompt first appears', async () => {
		const answers: string[] = [];
		let begin!: () => void;
		const start = new Promise<void>(resolve => {
			begin = resolve;
		});
		const instance = renderRawTerminal(
			<WorkflowApp
				interactive
				workflow={async ui => {
					await start;
					answers.push(await ui.secret!('Unlock vault'));
					ui.success('Unlocked');
				}}
			/>,
		);
		const write = instance.stdout.write;
		instance.stdout.write = frame => {
			write(frame);
			if (frame.includes('Unlock vault')) {
				instance.stdout.write = write;
				queueMicrotask(() => instance.stdin.write('immediate-secret\r'));
			}
		};
		begin();
		await waitForFrame(instance.frames, /Unlocked/u);
		expect(answers).toEqual(['immediate-secret']);
		expect(instance.frames.join('')).not.toContain('immediate-secret');
	});

	it('keeps typed and pasted secrets out of every frame, with fresh input for each question', async () => {
		const answers: string[] = [];
		const instance = renderRawTerminal(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.secret!('New passphrase'));
					answers.push(await ui.secret!('Repeat passphrase'));
					answers.push(await ui.text('Next ordinary question'));
					ui.success('Complete');
				}}
			/>,
		);
		const prompt = await waitForInputFrame(instance.frames, /New passphrase/u);
		expect(prompt).toMatch(/hidden.*Enter.*Esc/iu);
		instance.stdin.write('  synthetic-secret-e\u0301🗝');
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(instance.lastFrame()).toBe(prompt);
		instance.stdin.write('\u007f');
		instance.stdin.write('  ');
		instance.stdin.write('\r');
		await waitForInputFrame(instance.frames, /Repeat passphrase/u);
		instance.stdin.write('\u001b[200~  pasted-secret-\u00e9  \u001b[201~');
		instance.stdin.write('\r');
		await waitForInputFrame(instance.frames, /Next ordinary question/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Complete/u);
		expect(answers).toEqual(['  synthetic-secret-e\u0301  ', '  pasted-secret-\u00e9  ', '']);
		expect([...instance.frames, ...instance.stderr.frames].join('')).not.toMatch(/synthetic-secret|pasted-secret|🗝/u);
	});

	it.each(['\u0003', '\u0004', '\u001b', '\u001b[200~one\rnext\u001b[201~', '\u001b[200~\u001b[2J\u001b[201~'])(
		'cancels hidden input safely on a control key or multiline paste (%j)',
		async input => {
			const instance = renderRawTerminal(
				<WorkflowApp
					interactive
					workflow={async ui => {
						await ui.secret!('Unlock');
						ui.success('Unexpected answer');
					}}
				/>,
			);
			await waitForInputFrame(instance.frames, /Unlock/u);
			instance.stdin.write('synthetic-secret');
			instance.stdin.write(input);
			await waitForFrame(instance.frames, /Cancelled/u);
			const output = [...instance.frames, ...instance.stderr.frames].join('');
			expect(output).not.toMatch(/synthetic-secret|Unexpected answer/u);
			expect(output).not.toContain('\u001b[2J');
		},
	);

	it('never displays a passphrase prompt when the terminal cannot confirm raw mode', async () => {
		const instance = render(<WorkflowApp interactive workflow={ui => ui.secret!('Do not display this prompt')} />);
		await waitForFrame(instance.frames, /Cancelled/u);
		expect(instance.frames.join('')).not.toContain('Do not display this prompt');
	});

	it('rejects hidden input when the prompt UI is non-interactive', async () => {
		const instance = render(
			<WorkflowApp interactive={false} workflow={async ui => ui.secret!('Do not display this prompt')} />,
		);
		await waitForFrame(instance.frames, /interactive terminal/u);
		expect(instance.frames.join('')).not.toContain('Do not display this prompt');
	});

	it.each(['text', 'select', 'confirm'] as const)('cancels the %s prompt on Escape without answering', async kind => {
		const answers: unknown[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					const result =
						kind === 'select'
							? await ui.select('Question', [{label: 'Option', value: 'item'}])
							: await ui[kind]('Question');
					answers.push(result);
				}}
			/>,
		);
		const frame = await waitForInputFrame(instance.frames, /Question/u);
		expect(frame).toContain('Esc');
		if (kind === 'select') expect(frame).toMatch(/↑.*↓.*Enter/u);
		instance.stdin.write('\u001b');
		await waitForFrame(instance.frames, /Cancelled/u);
		expect(answers).toEqual([]);
	});

	it('cancels a busy operation and does not report success', async () => {
		let finish!: () => void;
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					await ui.busy(
						'Waiting for operation',
						() =>
							new Promise<void>(resolve => {
								finish = resolve;
							}),
					);
					ui.success('Should not succeed');
				}}
			/>,
		);
		await waitForInputFrame(instance.frames, /Waiting for operation/u);
		instance.stdin.write('\u0003');
		await new Promise<void>(resolve => setImmediate(resolve));
		finish();
		const frame = await waitForFrame(instance.frames, /Cancelled/u);
		expect(frame).not.toContain('Should not succeed');
	});

	it('reports cancellation even when a workflow finishes its last operation normally', async () => {
		let finish!: () => void;
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					ui.info('Waiting outside busy');
					await new Promise<void>(resolve => {
						finish = resolve;
					});
				}}
			/>,
		);
		await waitForInputFrame(instance.frames, /Waiting outside busy/u);
		instance.stdin.write('\u0003');
		await new Promise<void>(resolve => setImmediate(resolve));
		finish();
		expect(await waitForFrame(instance.frames, /Cancelled/u)).toContain('completed changes remain');
	});
});
