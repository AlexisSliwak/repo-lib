import {Writable} from 'node:stream';
import {cleanup} from 'ink-testing-library';
import {afterEach, describe, expect, it} from 'vitest';
import {render} from './workflow-terminal.js';
import {WorkflowApp, type WorkflowAppProps} from '../src/ui/workflow-app.js';

afterEach(() => cleanup());

function renderRawTerminal(workflow: WorkflowAppProps['workflow'], raw = true) {
	// The test streams have no TTY flags or echo control. Set them before the first request.
	const instance = render(
		<WorkflowApp
			interactive
			workflow={async ui => {
				await Promise.resolve();
				return workflow(ui);
			}}
		/>,
	);
	Object.assign(instance.stdin, {isRaw: raw});
	Object.assign(instance.stdout, {isTTY: true});
	Object.assign(instance.stderr, {isTTY: true});
	return instance;
}

async function waitForFrame(frames: readonly string[], pattern: RegExp): Promise<string> {
	const latestVisibleFrame = (): string => frames.findLast(frame => frame.trim().length > 0) ?? '';
	await expect.poll(latestVisibleFrame, {timeout: 2000}).toMatch(pattern);
	return latestVisibleFrame();
}

async function waitForInputFrame(instance: ReturnType<typeof render>, pattern: RegExp): Promise<string> {
	const frame = await waitForFrame(instance.frames, pattern);
	await instance.waitUntilRenderFlush();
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
		await waitForInputFrame(instance, /Choose a mode/u);
		instance.stdin.write('\u001B[B');
		await waitForInputFrame(instance, /[❯>] Second/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Enter a value/u);
		instance.stdin.write('value');
		await waitForFrame(instance.frames, /value/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Continue\?/u);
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
		await waitForInputFrame(instance, /First directory/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Second directory/u);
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
		expect(await waitForInputFrame(instance, /New name/u)).toContain('Example');
		instance.stdin.write('\r');
		expect(await waitForInputFrame(instance, /Edit name/u)).toContain('Current');
		instance.stdin.write('\r');
		const frame = await waitForInputFrame(instance, /Proceed\?/u);
		expect(frame).toContain('Export backup');
		expect(frame).toMatch(/Enter.*No/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['', 'Current', false]);
	});

	it('accepts input as soon as a hidden prompt first appears', async () => {
		const answers: string[] = [];
		const instance = renderRawTerminal(async ui => {
			answers.push(await ui.secret!('Unlock vault'));
			ui.success('Unlocked');
		});
		const write = instance.stdout.write;
		instance.stdout.write = frame => {
			write(frame);
			if (frame.includes('Unlock vault')) {
				instance.stdout.write = write;
				queueMicrotask(() => instance.stdin.write('immediate-secret\r'));
			}
		};
		await waitForFrame(instance.frames, /Unlocked/u);
		expect(answers).toEqual(['immediate-secret']);
		expect(instance.frames.join('')).not.toContain('immediate-secret');
	});

	it('keeps typed and pasted secrets out of every frame, with fresh input for each question', async () => {
		const answers: string[] = [];
		const instance = renderRawTerminal(async ui => {
			answers.push(await ui.secret!('New passphrase'));
			answers.push(await ui.secret!('Repeat passphrase'));
			answers.push(await ui.text('Next ordinary question'));
			ui.success('Complete');
		});
		const prompt = await waitForInputFrame(instance, /New passphrase/u);
		expect(prompt).toMatch(/hidden.*Enter.*Esc/iu);
		instance.stdin.write('  synthetic-secret-e\u0301🗝');
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(instance.lastFrame()).toBe(prompt);
		instance.stdin.write('\u007f');
		instance.stdin.write('  ');
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Repeat passphrase/u);
		instance.stdin.write('\u001b[200~  pasted-secret-\u00e9  \u001b[201~');
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Next ordinary question/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Complete/u);
		expect(answers).toEqual(['  synthetic-secret-e\u0301  ', '  pasted-secret-\u00e9  ', '']);
		expect([...instance.frames, ...instance.stderr.frames].join('')).not.toMatch(/synthetic-secret|pasted-secret|🗝/u);
	});

	it.each(['\u0003', '\u0004', '\u001b', '\u001b[200~one\rnext\u001b[201~', '\u001b[200~\u001b[2J\u001b[201~'])(
		'cancels hidden input safely on a control key or multiline paste (%j)',
		async input => {
			const instance = renderRawTerminal(async ui => {
				await ui.secret!('Unlock');
				ui.success('Unexpected answer');
			});
			await waitForInputFrame(instance, /Unlock/u);
			instance.stdin.write('synthetic-secret');
			instance.stdin.write(input);
			await waitForFrame(instance.frames, /Cancelled/u);
			const output = [...instance.frames, ...instance.stderr.frames].join('');
			expect(output).not.toMatch(/synthetic-secret|Unexpected answer/u);
			expect(output).not.toContain('\u001b[2J');
		},
	);

	it('never displays a passphrase prompt when the terminal cannot confirm raw mode', async () => {
		const instance = renderRawTerminal(ui => ui.secret!('Do not display this prompt'), false);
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
		const frame = await waitForInputFrame(instance, /Question/u);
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
		expect(await waitForInputFrame(instance, /Waiting for operation/u)).toContain('Ctrl+C');
		instance.stdin.write('\u0003');
		await waitForFrame(instance.frames, /Cancelling/u);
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
		await waitForInputFrame(instance, /Waiting outside busy/u);
		instance.stdin.write('\u0003');
		await new Promise<void>(resolve => setImmediate(resolve));
		finish();
		expect(await waitForFrame(instance.frames, /Cancelled/u)).toContain('completed changes remain');
	});

	it('shows the current choice and moves by page or to either end of a long list', async () => {
		const options = Array.from({length: 18}, (_, index) => ({
			label: 'Remote ' + (index + 1),
			detail: 'Description ' + (index + 1),
			value: 'private-id-' + index,
		}));
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.select('Pick a remote', options));
					ui.success('Finished');
				}}
			/>,
		);
		Object.assign(instance.stdout, {rows: 24});
		instance.stdout.emit('resize');
		const first = await waitForInputFrame(instance, /Remote 7/u);
		expect(first).toContain('Description 1');
		expect(first).not.toContain('Description 2');
		expect(first).toMatch(/1 of 18/u);
		expect(first).toMatch(/Type to filter/u);
		expect(first).toMatch(/PgUp.*PgDn/u);
		expect(first).toMatch(/Home.*End/u);
		expect(first).not.toContain('Remote 8');
		for (const [key, index] of [
			['\u001b[6~', 8],
			['\u001b[5~', 1],
			['\u001b[F', 18],
			['\u001b[H', 1],
			['\u001b[F', 18],
		] as const) {
			instance.stdin.write(key);
			const frame = await waitForInputFrame(instance, new RegExp('> Remote ' + index + '\\b', 'u'));
			expect(frame).toContain(index + ' of 18');
			expect(frame).toContain('Description ' + index);
		}
		Object.assign(instance.stdout, {rows: 12});
		instance.stdout.emit('resize');
		await expect.poll(() => instance.lastFrame()).not.toContain('Remote 15');
		expect(instance.lastFrame()).toContain('> Remote 18');
		instance.stdin.write('\u001b[B');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['private-id-17']);
		expect(instance.frames.join('')).not.toContain('private-id');
	});

	it('filters visible labels only, never accepts an empty result and resets before the next question', async () => {
		const options = [
			{label: 'Production', value: 'staging-id'},
			{label: 'Staging east', value: 'first'},
			{label: 'Staging west', value: 'second'},
		];
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.select('First remote', options));
					answers.push(await ui.select('Second remote', options));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /First remote/u);
		instance.stdin.write('StAGing');
		const matches = await waitForInputFrame(instance, /> Staging east/u);
		expect(matches).toContain('1 of 2');
		expect(matches).not.toContain('Production');
		instance.stdin.write('-id');
		const empty = await waitForInputFrame(instance, /No matches/u);
		expect(empty).toContain('Ctrl+U');
		expect(empty).toContain('Backspace');
		instance.stdin.write('\r');
		instance.stdin.write('\u0015');
		await waitForInputFrame(instance, /> Production/u);
		expect(answers).toEqual([]);
		instance.stdin.write('\u001b[200~wEst!\u001b[201~');
		await waitForInputFrame(instance, /No matches/u);
		instance.stdin.write('\u007f');
		await waitForInputFrame(instance, /> Staging west/u);
		instance.stdin.write('\r');
		const next = await waitForInputFrame(instance, /Second remote/u);
		expect(next).toContain('> Production');
		expect(next).not.toContain('wEst');
		expect(answers).toEqual(['second']);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['second', 'staging-id']);
	});

	it('cancels while filtering without accepting an option or retaining the query', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.select('Choose a file', [{label: 'config', value: 'id'}]));
				}}
			/>,
		);
		await waitForInputFrame(instance, /Choose a file/u);
		instance.stdin.write('fixture-query');
		await waitForInputFrame(instance, /fixture-query/u);
		instance.stdin.write('\u001b');
		expect(await waitForFrame(instance.frames, /Cancelled/u)).not.toContain('fixture-query');
		expect(answers).toEqual([]);
	});

	it('matches all words in any order and pasted relative paths in either slash style on labels alone', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(
						await ui.select('Choose a shared file', [
							{label: 'East/Café/deploy/.env.local', value: 'first'},
							{label: 'West\\Café\\deploy\\.env.local', value: 'second'},
							{label: 'Café/deploy/readme', value: '.env.local'},
							{label: 'Other/.env.local', detail: 'Café/deploy', value: 'other'},
							{label: 'Café/test/.env.local', value: 'test'},
						]),
					);
					ui.success('Finished');
				}}
			/>,
		);
		Object.defineProperty(instance.stdout, 'columns', {value: 80});
		Object.assign(instance.stdout, {rows: 24});
		instance.stdout.emit('resize');
		const first = await waitForInputFrame(instance, /Choose a shared file/u);
		instance.stdin.write('\u001b[200~  .ENV   .\\CaFe\u0301/Deploy  \u001b[201~');
		const filtered = await waitForInputFrame(instance, /1 of 2 \(5 total\)/u);
		expect(first).toMatch(/Type to filter.*any order.*Enter.*Esc to cancel/u);
		expect(filtered).toContain('> East/Café/deploy/.env.local');
		expect(filtered).toContain('West\\Café\\deploy\\.env.local');
		expect(filtered).not.toMatch(/readme|Other|test/u);
		instance.stdin.write('wEST');
		await waitForInputFrame(instance, /1 of 1 \(5 total\)/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['second']);
	});

	it.each(['u1234.json', 'u{61}.json', 'u{ffffff}.json'])('matches a pasted Windows path ending in %s', async file => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(
						await ui.select('Pick a path', [
							{label: 'another/file', value: 'other'},
							{label: 'config/' + file, value: 'wanted'},
						]),
					);
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Pick a path/u);
		instance.stdin.write('\u001b[200~config\\' + file + '\u001b[201~');
		await waitForInputFrame(instance, /1 of 1 \(2 total\)/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['wanted']);
	});

	it('keeps visible control escapes distinct from path separators when filtering', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(
						await ui.select('Choose a label', [
							{label: 'jobs/u202eops', value: 'path'},
							{label: 'jobs\u202eops', value: 'escaped'},
							{label: 'jobs\\u{202e}ops', value: 'transfer'},
						]),
					);
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Choose a label/u);
		instance.stdin.write('jobs\\u202eops');
		await waitForInputFrame(instance, /1 of 1 \(3 total\)/u);
		instance.stdin.write('\u0015');
		instance.stdin.write('\u001b[200~jobs\\u{202e}ops\u001b[201~');
		await waitForInputFrame(instance, /> jobs\\u\{202e\}ops/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['transfer']);
		expect(instance.frames.join('')).not.toContain('\u202e');
	});

	it('edits a pasted filter in place, preserves the focused match and never treats pasted controls as shortcuts', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(
						await ui.select('Pick a file', [
							{label: 'app/env.local', value: 'one'},
							{label: 'app/env.stage', value: 'two'},
							{label: 'server/env.stage', value: 'three'},
						]),
					);
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Pick a file/u);
		instance.stdin.write('\u001b[200~xapp\\wrong\u001b[201~');
		const empty = await waitForInputFrame(instance, /No matches/u);
		instance.stdin.write('\r');
		instance.stdin.write('\u0017'); // Ctrl+W drops the last component.
		instance.stdin.write('env');
		instance.stdin.write('\u0001'); // Ctrl+A moves in the filter. Home and End still move through options.
		instance.stdin.write('\u001b[3~');
		const filtered = await waitForInputFrame(instance, /1 of 2 \(3 total\)/u);
		expect(empty).toContain('Ctrl+W');
		expect(filtered).toContain('app\\env');
		instance.stdin.write('\u001b[F');
		await waitForInputFrame(instance, /> app\/env.stage/u);
		instance.stdin.write('\u0005');
		instance.stdin.write('.');
		instance.stdin.write('\u001b[200~\u0015\rignored\u001b[201~');
		const warned = await waitForInputFrame(instance, /single line/u);
		expect(warned).toContain('app\\env.');
		expect(warned).toContain('> app/env.stage');
		expect(warned).not.toContain('ignored');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['two']);
	});

	it.each(['\u0019', '\u001by', '\u001b[200~Y\u001b[201~', '\u001b[121;1:3u', '\u001b[121;1:2u'])(
		'does not authorize changes with modified, pasted, repeated or released Y (%j)',
		async key => {
			const answers: boolean[] = [];
			const instance = render(
				<WorkflowApp
					interactive
					workflow={async ui => {
						answers.push(await ui.confirm('Apply to this project?', 'Apply changes'));
						ui.success('Finished');
					}}
				/>,
			);
			const frame = await waitForInputFrame(instance, /Apply to this project/u);
			expect(frame).toContain('Apply changes');
			instance.stdin.write(key);
			await new Promise<void>(resolve => setImmediate(resolve));
			instance.stdin.write('n');
			await waitForFrame(instance.frames, /Finished/u);
			expect(answers).toEqual([false]);
		},
	);

	it.each(['confirm', 'select', 'text'] as const)(
		'ignores queued input until the new %s review reaches stdout',
		async kind => {
			const answers: (boolean | string)[] = [];
			const instance = render(
				<WorkflowApp
					interactive
					workflow={async ui => {
						answers.push(await ui.text('Enter a title'));
						ui.info('Only this file will change.');
						answers.push(
							kind === 'confirm'
								? await ui.confirm('Second review')
								: kind === 'text'
									? await ui.text('Second review', 'preset')
									: await ui.select('Second review', [{label: 'Option', value: 'selected'}]),
						);
						ui.success('Finished');
					}}
				/>,
			);
			await waitForInputFrame(instance, /Enter a title/u);
			// A real writable can queue the entire review behind an earlier write.
			const write = instance.stdout.write;
			let release!: () => void;
			const hold = new Promise<void>(resolve => {
				release = resolve;
			});
			let queued = false;
			const output = new Writable({
				write(chunk: Buffer, _encoding, done) {
					const frame = chunk.toString();
					const emit = () => {
						if (frame) write(frame);
						done();
					};
					if (frame.includes('Second review')) {
						queued = true;
						void hold.then(emit);
					} else emit();
				},
			});
			Object.assign(instance.stdout, {writableLength: 0, write: output.write.bind(output)});
			instance.stdin.write('first');
			instance.stdin.write('\r');
			try {
				await expect.poll(() => queued).toBe(true);
				expect(instance.frames.join('\n')).not.toContain('Second review');
				instance.stdin.write(kind === 'confirm' ? 'y' : '\r');
				await new Promise<void>(resolve => setImmediate(resolve));
				expect(answers).toEqual(['first']);
			} finally {
				release();
			}
			const frame = await waitForInputFrame(instance, /Second review/u);
			expect(frame).toContain('Only this file will change.');
			instance.stdin.write(kind === 'confirm' ? 'Y' : '\r');
			await waitForFrame(instance.frames, /Finished/u);
			expect(answers).toEqual(['first', kind === 'confirm' ? true : kind === 'text' ? 'preset' : 'selected']);
		},
	);

	it('requires a fresh Space after consecutive approvals and never reuses a repeated or pasted answer', async () => {
		const answers: (boolean | string)[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.confirm('Change the first file?'));
					answers.push(await ui.confirm('Change the second file?', 'Replace file'));
					answers.push(await ui.confirm('Change the third file?'));
					answers.push(await ui.text('Edit another file', 'other'));
					answers.push(await ui.confirm('Change that file?'));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Change the first/u);
		instance.stdin.write('y');
		instance.stdin.write('y');
		const second = await waitForInputFrame(instance, /Change the second/u);
		expect(second).toContain('Replace file');
		for (const input of [
			'y',
			'Y',
			'\u001b[200~ \u001b[201~',
			'\u001b[32;1u',
			'\u001b[97;1;32u',
			'\u001b[32;1:2u',
			'\u001b[32;1:3u',
			'\u001b ',
			' y',
		]) {
			instance.stdin.write(input);
			instance.stdin.write('y');
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(answers).toEqual([true]);
		}
		expect(second).toContain('Space then Y');
		instance.stdin.write(' ');
		await waitForInputFrame(instance, /\nY for Replace file/u);
		instance.stdin.write('Y');
		const third = await waitForInputFrame(instance, /Change the third/u);
		expect(third).toContain('Space then Y');
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Edit another file/u);
		instance.stdin.write('\r');
		const final = await waitForInputFrame(instance, /Change that file/u);
		expect(final).not.toContain('Space then Y');
		instance.stdin.write('y');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual([true, true, false, 'other', true]);
	});

	it('accepts N before arming, and a new selection separates independent approvals', async () => {
		const answers: (boolean | string)[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.confirm('First change?'));
					answers.push(await ui.select('Choose another project', [{label: 'New project', value: 'new'}]));
					answers.push(await ui.confirm('Apply here?'));
					answers.push(await ui.confirm('Apply to the next project?'));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /First change/u);
		instance.stdin.write('y');
		await waitForInputFrame(instance, /Choose another project/u);
		instance.stdin.write('\r');
		const independent = await waitForInputFrame(instance, /Apply here/u);
		expect(independent).not.toContain('Space then Y');
		instance.stdin.write('y');
		const final = await waitForInputFrame(instance, /Apply to the next project/u);
		expect(final).toContain('Space then Y');
		instance.stdin.write('N');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual([true, 'new', true, false]);
	});

	it('edits a prefilled path by grapheme, deletes forward and keeps examples out of cleared answers', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit path', 'sample', {initial: '🗝e\u0301/name'}));
					answers.push(await ui.text('Replace path', 'old/path'));
					answers.push(await ui.text('Clear name', 'Example', {initial: 'Example name'}));
					ui.success('Finished');
				}}
			/>,
		);
		const first = await waitForInputFrame(instance, /Edit path/u);
		expect(first).toMatch(/Ctrl\+U/u);
		expect(first).toMatch(/Home.*End/u);
		instance.stdin.write('\u001b[H');
		instance.stdin.write('\u007f');
		instance.stdin.write('\u001b[C');
		instance.stdin.write('\u001b[3~');
		instance.stdin.write('\u007f');
		instance.stdin.write('base');
		instance.stdin.write('\u001b[F');
		instance.stdin.write('\u001b[D');
		instance.stdin.write('!');
		await waitForInputFrame(instance, /base\/nam!e/u);
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Replace path/u);
		instance.stdin.write('\u0015');
		instance.stdin.write('\u001b[200~  ~/new folder  \u001b[201~');
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Clear name/u);
		instance.stdin.write('\u0015');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['base/nam!e', '  ~/new folder  ', '']);
	});

	it('jumps and deletes by word or folder without splitting filenames, changing slashes or trimming spaces', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit folder', 'C:\\Build Jobs\\old-folder/.env.local'));
					answers.push(await ui.text('Edit description', 'First   second third'));
					answers.push(await ui.text('Paste folder', 'Example', {initial: ''}));
					ui.success('Finished');
				}}
			/>,
		);
		Object.defineProperty(instance.stdout, 'columns', {value: 80});
		instance.stdout.emit('resize');
		const first = await waitForInputFrame(instance, /Edit folder/u);
		instance.stdin.write('\u001b[1;5D'); // Ctrl+Left to the start of .env.local
		const editing = await waitForInputFrame(instance, /Ctrl\+K/u);
		expect(editing).toMatch(/Home\/End.*Ctrl\+K clear rest\nCtrl\+W.*Esc to cancel/u);
		instance.stdin.write('\u0017'); // Ctrl+W removes old-folder/
		instance.stdin.write('\u001b[200~new-folder/\u001b[201~');
		instance.stdin.write('\r');
		const second = await waitForInputFrame(instance, /Edit description/u);
		instance.stdin.write('\u0001');
		instance.stdin.write('\u001b[1;5C'); // Ctrl+Right to the end of First
		instance.stdin.write('\u001b[3;5~'); // Ctrl+Delete removes the spaces and second
		instance.stdin.write('\u001b[1;5C');
		instance.stdin.write('\u0017');
		instance.stdin.write('last');
		instance.stdin.write('\r');
		const empty = await waitForInputFrame(instance, /Paste folder/u);
		instance.stdin.write('\u001b[200~  one/two/three  \u001b[201~');
		instance.stdin.write('\u001b[1;5D');
		instance.stdin.write('\u000b'); // Ctrl+K clears the suffix
		instance.stdin.write('four  ');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['C:\\Build Jobs\\new-folder/.env.local', 'First last', '  one/two/four  ']);
		expect(first).toMatch(/Ctrl\+Left.*Right.*folder/u);
		expect(first).not.toContain('Ctrl+K');
		expect(second).toContain('Ctrl+W');
		expect(second).not.toContain('or folder');
		expect(empty).toContain('paste');
	});

	it('keeps complete graphemes at word boundaries and treats edits beyond either end as no-ops', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit components', '🇳🇱/\u0301e\u0301\\👩‍💻'));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Edit components/u);
		instance.stdin.write('\u001b[1;5C');
		instance.stdin.write('\u001b[3;5~');
		instance.stdin.write('\u001b[1;5D');
		instance.stdin.write('\u001b[127;5u'); // Ctrl+Backspace removes é and the following separator.
		instance.stdin.write('\u0001');
		instance.stdin.write('\u001b[1;5D');
		instance.stdin.write('\u0017');
		instance.stdin.write('\u001b[1;5C');
		instance.stdin.write('\u001b[C');
		instance.stdin.write('new/');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['🇳🇱/\u0301new/👩‍💻']);
		expect(instance.frames.join('')).not.toContain('\u200d');
	});

	it('rejects multiline or control-sequence pastes as a whole without submitting or changing the default', async () => {
		const answers: (string | boolean)[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit path', 'safe'));
					answers.push(await ui.confirm('Continue?'));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Edit path/u);
		instance.stdin.write('\u001b[200~unwanted\r\ny\u001b[201~');
		await waitForInputFrame(instance, /single line/iu);
		expect(answers).toEqual([]);
		instance.stdin.write('\u001b[200~unsafe\u001b[2J\u001b[201~');
		instance.stdin.write('\r');
		await waitForInputFrame(instance, /Continue\?/u);
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['safe', false]);
		expect(instance.frames.join('')).not.toMatch(/unwanted|unsafe/u);
		expect(instance.frames.join('')).not.toContain('\u001b[2J');
	});

	it('keeps control sequences and reversed text out of the display while returning the exact selected value', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					ui.warn('First line\nSecond line\u202e');
					answers.push(
						await ui.select('Choose\u001b[2J', [
							{label: 'file\nfake', detail: 'detail\u2028end', value: 'real\nvalue'},
						]),
					);
					ui.success('Finished');
				}}
			/>,
		);
		const frame = await waitForInputFrame(instance, /Choose/u);
		expect(frame).toContain('First line\nSecond line');
		expect(frame).toMatch(/file.+fake/u);
		expect(frame).toMatch(/detail.+end/u);
		expect(frame).not.toMatch(/\u202e|\u2028|real\nvalue/u);
		expect(frame).not.toContain('\u001b[2J');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['real\nvalue']);
	});

	it.each(['end', 'close', 'error', 'Ctrl+D'])('discards a pending answer when input ends with %s', async event => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit path', 'original'));
				}}
			/>,
		);
		await waitForInputFrame(instance, /Edit path/u);
		if (event === 'Ctrl+D') instance.stdin.write('\u0004');
		else if (event === 'error') instance.stdin.emit('error', new Error('private stream detail'));
		else instance.stdin.emit(event);
		const frame = await waitForFrame(instance.frames, /Cancelled/u);
		expect(frame).not.toContain('private stream detail');
		expect(answers).toEqual([]);
		await expect.poll(() => instance.stdin.listenerCount('close')).toBe(0);
	});

	it.each(['stderr', 'stdout'] as const)('keeps the hidden prompt off a redirected %s stream', async stream => {
		const instance = renderRawTerminal(async ui => {
			await ui.secret!('Do not show this prompt');
		});
		Object.assign(instance[stream], {isTTY: false});
		await waitForFrame(instance.frames, /REPO_LIB_KEY_FILE/u);
		expect(instance.frames.join('')).not.toContain('Do not show this prompt');
	});

	it('keeps the cursor on a complete character when an edit joins two Unicode symbols', async () => {
		const answers: string[] = [];
		const instance = render(
			<WorkflowApp
				interactive
				workflow={async ui => {
					answers.push(await ui.text('Edit name', '🇧-file'));
					ui.success('Finished');
				}}
			/>,
		);
		await waitForInputFrame(instance, /Edit name/u);
		instance.stdin.write('\u0001');
		instance.stdin.write('🇦');
		instance.stdin.write('\u007f');
		instance.stdin.write('\u0005');
		instance.stdin.write('2');
		instance.stdin.write('\r');
		await waitForFrame(instance.frames, /Finished/u);
		expect(answers).toEqual(['-file2']);
	});
});
