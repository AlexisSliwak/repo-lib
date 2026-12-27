import {on} from 'node:events';
import {stripVTControlCharacters, styleText} from 'node:util';
import {CancelledError} from '../core/errors.js';
import type {WorkflowUi} from '../core/workflows.js';
import {workflowFailure} from './workflow-failure.js';
import {messageStyle, terminalJson, terminalText, type MessageKind} from './message-style.js';

export const privateTerminalRequired =
	'Unlocking requires an interactive terminal or REPO_LIB_KEY_FILE set to a protected file path.';

// Keep input out of readline history, terminal output and rendered UI state.
export function editSecret(characters: string[], input: string) {
	const text = input.replace(/\r\n?$|\n$/u, '');
	for (const character of text) {
		if (character === '\u007f' || character === '\b') characters.pop();
		else if (/\p{Cc}/u.test(character)) return 'cancel';
		else characters.push(character);
	}
	return text === input ? 'pending' : 'submit';
}

async function readSecret(message: string, signal: AbortSignal, interrupt: () => void): Promise<string> {
	signal.throwIfAborted();
	const {stdin, stdout, stderr} = process;
	if (!stdin.isTTY || !stdout.isTTY || !stderr.isTTY || typeof stdin.setRawMode !== 'function') {
		throw new Error(privateTerminalRequired);
	}
	const wasRaw = stdin.isRaw;
	const wasFlowing = stdin.readableFlowing;
	const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
	const characters: string[] = [];
	try {
		stdin.setRawMode(true);
		if (!stdin.isRaw || !stdin.readable) throw new Error();
		stderr.write(`${terminalText(stripVTControlCharacters(message))} (input hidden, Enter to submit, Esc to cancel): `);
		stdin.resume();
		for await (const [chunk] of on(stdin, 'data', {signal, close: ['end', 'close']})) {
			signal.throwIfAborted();
			if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) break;
			const input = typeof chunk === 'string' ? chunk : decoder.decode(chunk, {stream: true});
			const result = editSecret(characters, input);
			if (result === 'submit') return characters.join('');
			if (result === 'cancel') {
				interrupt();
				signal.throwIfAborted();
			}
		}
	} catch {
		// Preserve cancellation, but never include terminal data or raw stream errors in diagnostics.
		signal.throwIfAborted();
	} finally {
		characters.length = 0;
		if (!wasFlowing) stdin.pause();
		if (stdin.isRaw !== wasRaw) stdin.setRawMode(wasRaw);
		stderr.write('\n');
	}
	throw new Error('Could not read hidden input from the terminal.');
}

/** Write complete lines directly for listings and commands with redirected streams. */
export async function runLineWorkflow(
	workflow: (ui: WorkflowUi) => Promise<unknown>,
	format: 'plain' | 'color' | 'json' = 'plain',
): Promise<number> {
	const cancellation = new AbortController();
	const {signal} = cancellation;
	let outputError: Error | undefined;
	const handleOutputError = (cause: Error): void => {
		outputError ??= new Error(`Cannot write command output: ${cause.message}`, {cause});
		cancellation.abort(outputError);
	};
	const interrupt = (): void => cancellation.abort(new CancelledError('Cancelled; any completed changes remain.'));
	const write = (kind: MessageKind, text: string): void => {
		const message = stripVTControlCharacters(text);
		if (format === 'json') {
			process.stderr.write(`repo-lib: ${message}\n`);
			return;
		}
		const {icon, color} = messageStyle[kind];
		const line = `${icon} ${message}`;
		process.stdout.write(`${format === 'color' ? styleText(color, terminalText(line, 'multiline')) : line}\n`);
	};
	const requireTerminal = async (): Promise<never> => {
		signal.throwIfAborted();
		throw new Error('This command requires an interactive terminal for input.');
	};

	async function execute(): Promise<void> {
		if (format !== 'json')
			process.stdout.write(`${format === 'color' ? styleText(['bold', 'cyan'], 'repo-lib') : 'repo-lib'}\n`);
		const result = await workflow({
			signal,
			secret: message => readSecret(message, signal, interrupt),
			text: requireTerminal,
			select: requireTerminal,
			confirm: requireTerminal,
			info: message => write('info', message),
			warn: message => write('warning', message),
			success: message => write('success', message),
			busy: async (_label, operation) => {
				signal.throwIfAborted();
				const result = await operation();
				signal.throwIfAborted();
				return result;
			},
		});
		signal.throwIfAborted();
		if (format === 'json') process.stdout.write(terminalJson(result) + '\n');
	}

	process.on('SIGINT', interrupt);
	process.stdout.on('error', handleOutputError);
	try {
		const failure = await execute().then(
			() => undefined,
			(error: unknown) => workflowFailure(error, signal),
		);
		if (failure && !outputError) write(failure.code === 130 ? 'warning' : 'error', failure.message);
		if (!outputError) {
			// Stream errors can arrive after the workflow has queued its last line.
			await new Promise<void>(resolve =>
				process.stdout.write('', 'utf8', error => {
					if (error) {
						handleOutputError(error);
						// Node emits 'error' after invoking the write callback.
						setImmediate(resolve);
					} else resolve();
				}),
			);
		}
		if (outputError) {
			if (failure && failure.message !== outputError.message) process.stderr.write(`repo-lib: ${failure.message}\n`);
			process.stderr.write(`repo-lib: ${outputError.message}\n`);
			return signal.reason === outputError ? 1 : 130;
		}
		if (!failure && signal.aborted) {
			// The workflow completed before Ctrl-C, while stdout was still flushing.
			const {code, message} = workflowFailure(signal.reason, signal);
			process.stderr.write(`repo-lib: ${message}\n`);
			return code;
		}
		return failure?.code ?? 0;
	} finally {
		process.off('SIGINT', interrupt);
		process.stdout.off('error', handleOutputError);
	}
}
