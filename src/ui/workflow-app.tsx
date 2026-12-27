import {Spinner} from '@inkjs/ui';
import {Box, Text, useApp, useInput, usePaste, useStdin, useStderr, useStdout, useWindowSize, type Key} from 'ink';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {workflowFailure} from './workflow-failure.js';
import {CancelledError} from '../core/errors.js';
import type {SelectOption, WorkflowUi} from '../core/workflows.js';
import {editSecret, privateTerminalRequired} from './line-workflow.js';
import {messageStyle, terminalText, type MessageKind} from './message-style.js';

interface Message {
	id: number;
	kind: MessageKind;
	text: string;
}

interface Prompt {
	id: number;
	input: React.JSX.Element;
}

export interface WorkflowAppProps {
	workflow(ui: WorkflowUi): Promise<unknown>;
	interactive?: boolean;
}

interface Question<T> {
	message: string;
	submit(value: T): void;
	cancel(): void;
}

function question(message: string, hint: string, input?: React.JSX.Element, warning?: string) {
	const guidance = hint + ' · Esc to cancel';
	return (
		<>
			<Text bold>{terminalText(message, 'multiline')}</Text>
			{input}
			{warning && <Text color="yellow">{warning}</Text>}
			<Text aria-label={guidance.replace('↑ ↓', 'Up and down arrows').replace('← →', 'Left and right arrows')}>
				{guidance}
			</Text>
		</>
	);
}

// Ink can deliver several keystrokes before React paints. Enter must read the latest edit.
function usePromptState<T>(initial: T) {
	const [state, setState] = useState(initial);
	const latest = useRef(initial);
	const update = (next: T) => {
		latest.current = next;
		setState(next);
	};
	return {state, latest, update};
}

function usePromptInput(cancel: () => void, handle: (input: string, key: Key) => void, paste?: (text: string) => void) {
	const {waitUntilRenderFlush} = useApp();
	const {stdout} = useStdout();
	const flushed = useRef(false);
	const [ready, setReady] = useState(false);
	const [warning, setWarning] = useState('');
	const invalid = (text: string) => {
		if (!/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) return false;
		setWarning('Ignored input. Use a single line without control characters.');
		return true;
	};
	useInput((input, key) => {
		if (!flushed.current || key.eventType === 'release' || key.meta || key.hyper || key.super || key.escape || key.tab)
			return;
		if (key.return && key.eventType === 'repeat') return;
		if (!key.return && invalid(input)) return;
		setWarning('');
		handle(input, key);
	});
	usePaste(text => {
		if (!flushed.current) return;
		if (!paste) {
			setWarning('Paste ignored. Press a key to answer.');
			return;
		}
		if (invalid(text)) return;
		setWarning('');
		paste(text);
	});
	// Install bracketed paste handling first. Ink may throttle the frame long
	// after the React commit, so ignore typeahead until stdout receives this prompt.
	useEffect(() => setReady(true), []);
	useLayoutEffect(() => {
		if (!ready) return;
		let active = true;
		void waitUntilRenderFlush().then(
			() => {
				if (!active) return;
				if (stdout.destroyed || stdout.writableEnded || stdout.writable === false) cancel();
				else flushed.current = true;
			},
			() => {
				if (active) cancel();
			},
		);
		return () => {
			active = false;
			flushed.current = false;
		};
	}, [ready, waitUntilRenderFlush, stdout, cancel]);
	return {ready, warning};
}

interface Line {
	value: string;
	cursor: number;
}

const graphemes = new Intl.Segmenter();

function replaceRange(value: string, start: number, end: number, text = ''): Line {
	value = value.slice(0, start) + text + value.slice(end);
	let cursor = start + text.length;
	// Joining the two sides can create a single grapheme across the old boundary.
	const joined = graphemes.segment(value).containing(cursor);
	if (joined && joined.index < cursor) cursor = joined.index + joined.segment.length;
	return {value, cursor};
}

function insert({value, cursor}: Line, text: string) {
	return replaceRange(value, cursor, cursor, text);
}

function moveCursor({value, cursor}: Line, backward: boolean, byWord: boolean) {
	const characters = graphemes.segment(value);
	let inWord = false;
	// Skip leading separators, then one word. Keep punctuation in names like .env.local.
	while (true) {
		const character = characters.containing(backward ? cursor - 1 : cursor);
		if (!character) return cursor;
		if (/^[\s/\\]/u.test(character.segment)) {
			if (inWord) return cursor;
		} else inWord = true;
		cursor = backward ? character.index : character.index + character.segment.length;
		if (!byWord) return cursor;
	}
}

function editLine(line: Line, input: string, key: Key): Line {
	const {value, cursor} = line;
	if (key.ctrl && input === 'u') return {value: '', cursor: 0};
	if (key.ctrl && input === 'k') return {value: value.slice(0, cursor), cursor};
	if (key.home || (key.ctrl && input === 'a')) return {value, cursor: 0};
	if (key.end || (key.ctrl && input === 'e')) return {value, cursor: value.length};
	const eraseWord = key.ctrl && input === 'w';
	const backward = key.leftArrow || key.backspace || eraseWord;
	if (backward || key.rightArrow || key.delete) {
		const next = moveCursor(line, backward, key.ctrl);
		if (key.backspace || key.delete || eraseWord)
			return replaceRange(value, Math.min(next, cursor), Math.max(next, cursor));
		return {value, cursor: next};
	}
	return input && !key.ctrl ? insert(line, input) : line;
}

function lineText({value, cursor}: Line, endCursor = ' ') {
	const character = graphemes.segment(value).containing(cursor)?.segment ?? '';
	return (
		<>
			{terminalText(value.slice(0, cursor))}
			<Text inverse>{terminalText(character) || endCursor}</Text>
			{terminalText(value.slice(cursor + character.length))}
		</>
	);
}

function searchKey(text: string) {
	// Preserve displayed control escapes, but allow Windows folders followed
	// by ordinary filenames such as u1234.json.
	return terminalText(text)
		.normalize()
		.toLowerCase()
		.replace(/\\(?:u(?:[\da-f]{4}|\{[\da-f]{1,6}\}))?/gu, match => {
			if (match.length === 1) return '/';
			const code = Number.parseInt(match[2] === '{' ? match.slice(3, -1) : match.slice(2), 16);
			if (code <= 0x10ffff) {
				const value = String.fromCodePoint(code);
				if (terminalText(value) !== value) return match;
			}
			return '/' + match.slice(1);
		});
}

function SelectInput({message, options, submit, cancel}: Question<string> & {options: readonly SelectOption[]}) {
	const {rows} = useWindowSize();
	// Leave room for the question, the focused option's description and shortcuts.
	const page = Math.max(1, Math.min(7, rows - 9));
	const {state, latest, update} = usePromptState({query: {value: '', cursor: 0}, matches: options, index: 0});
	// Only index displayed labels, lazily and for this prompt's lifetime.
	const searchLabels = useRef<string[]>([]);
	const filter = (query: Line) => {
		const previous = latest.current;
		if (query.value === previous.query.value) {
			if (query.cursor !== previous.query.cursor) update({...previous, query});
			return;
		}
		const terms = searchKey(query.value)
			.split(/\s+/u)
			.map(term => term.replace(/^(?:\.\/)+/u, ''))
			.filter(Boolean);
		const matches = terms.length
			? options.filter((option, index) => {
					const label = (searchLabels.current[index] ??= searchKey(option.label));
					return terms.every(term => label.includes(term));
				})
			: options;
		const focused = previous.matches[previous.index];
		update({query, matches, index: focused ? Math.max(0, matches.indexOf(focused)) : 0});
	};
	const {ready, warning} = usePromptInput(
		cancel,
		(input, key) => {
			const {query, matches, index} = latest.current;
			const move = (next: number) => {
				const position = Math.max(0, Math.min(next, matches.length - 1));
				if (position !== index) update({query, matches, index: position});
			};
			if (key.ctrl) filter(editLine(query, input, key));
			else if (key.return) {
				const selected = matches[index];
				if (selected) submit(selected.value);
			} else if (key.upArrow) move(index - 1);
			else if (key.downArrow) move(index + 1);
			else if (key.pageUp) move(index - page);
			else if (key.pageDown) move(index + page);
			else if (key.home) move(0);
			else if (key.end) move(matches.length - 1);
			else filter(editLine(query, input, key));
		},
		text => filter(insert(latest.current.query, text)),
	);
	if (!ready) return null;
	const {index, matches, query} = state;
	const start = Math.max(0, Math.min(index - Math.floor(page / 2), matches.length - page));
	const selected = matches[index];
	const hint = selected
		? '↑ ↓ move · ' +
			(query.value ? '← → edit · Ctrl+U clear' : 'Type to filter (words in any order)') +
			' · Enter to choose'
		: query.value
			? '← → move · Backspace to edit · Ctrl+W delete word · Ctrl+U clear'
			: 'No options available';
	return question(
		message,
		hint,
		<>
			<Text>
				{query.value && <>Filter “{lineText(query, '')}” · </>}
				{selected ? index + 1 + ' of ' + matches.length : 'No matches'}
				{query.value && ' (' + options.length + ' total)'}
			</Text>
			{matches.slice(start, start + page).map((option, offset) => {
				const focused = start + offset === index;
				const label = terminalText(option.label);
				return (
					<Text
						key={start + offset}
						bold={focused}
						wrap={focused ? 'wrap' : 'truncate-middle'}
						aria-label={focused ? 'Selected ' + label : label}
					>
						{focused ? '> ' : '  '}
						{label}
					</Text>
				);
			})}
			{selected?.detail && <Text color="cyan">{terminalText(selected.detail)}</Text>}
			{matches.length > page && <Text>PgUp/PgDn page · Home/End jump</Text>}
		</>,
		warning,
	);
}

function TextInput({
	message,
	initial,
	example,
	detail,
	submit,
	cancel,
}: Question<string> & {
	initial: string;
	example: string;
	detail: string;
}) {
	const {state, latest, update} = usePromptState({value: initial, cursor: initial.length});
	const {ready, warning} = usePromptInput(
		cancel,
		(input, key) => {
			if (key.return && !key.ctrl) submit(latest.current.value);
			else update(editLine(latest.current, input, key));
		},
		text => update(insert(latest.current, text)),
	);
	if (!ready) return null;
	const {value, cursor} = state;
	const hint = value
		? '← → edit · Ctrl+Left/Right by word' +
			(/[/\\]/u.test(value) ? ' or folder' : '') +
			' · Home/End jump' +
			(cursor < value.length ? ' · Ctrl+K clear rest' : '') +
			'\nCtrl+W delete word · Ctrl+U clear · Enter to submit'
		: 'Type or paste one line · Enter to submit';
	return question(
		message,
		hint,
		<>
			{detail && <Text>{terminalText(detail)}</Text>}
			<Text>
				<Text aria-hidden color="cyan">
					{'> '}
				</Text>
				{lineText(state)}
				{!value && example && <Text dimColor>{'Example · ' + terminalText(example)}</Text>}
			</Text>
		</>,
		warning,
	);
}

function Confirmation({
	message,
	acceptLabel,
	submit,
	cancel,
	consecutive,
}: Question<boolean> & {acceptLabel: string; consecutive: boolean}) {
	// A held Y looks exactly like fresh keystrokes in ordinary terminals.
	const [needsSpace, setNeedsSpace] = useState(consecutive);
	const {ready, warning} = usePromptInput(cancel, (input, key) => {
		if (key.ctrl || key.eventType === 'repeat') return;
		if (key.return || input === 'n' || input === 'N') submit(false);
		else if (needsSpace) {
			if (input === ' ' && !key.shift && key.eventType === undefined) setNeedsSpace(false);
		} else if (input === 'y' || input === 'Y') submit(true);
	});
	return ready
		? question(
				message,
				(needsSpace ? 'Space then Y for ' : 'Y for ') + terminalText(acceptLabel) + ' · N or Enter for No',
				undefined,
				warning,
			)
		: null;
}

function SecretInput({message, submit, cancel}: Question<string>) {
	const {stdin} = useStdin();
	const [ready, setReady] = useState(false);
	const characters = useRef<string[]>([]);
	const accept = (input: string) => {
		const result = editSecret(characters.current, input);
		if (result === 'cancel') cancel();
		if (result === 'submit') {
			submit(characters.current.join(''));
			characters.current.length = 0;
		}
	};
	useInput((input, key) => {
		if (key.eventType === 'release') return;
		if (key.ctrl || key.escape || key.meta || key.tab) cancel();
		else if (key.return) accept('\r');
		else if (key.backspace) accept('\b');
		else accept(input);
	});
	usePaste(text => {
		// A paste cannot submit this prompt or answer the next one.
		if (/\p{Cc}/u.test(text)) cancel();
		else accept(text);
	});
	useEffect(() => {
		if (!stdin.isTTY || !stdin.isRaw) {
			cancel();
			return;
		}
		// Ink attaches input handlers after the first frame. A paste can arrive as soon as the prompt appears.
		setReady(true);
		return () => {
			characters.current.length = 0;
		};
	}, [stdin, cancel]);
	return ready ? question(message, 'Input hidden · Enter to submit') : null;
}

export function WorkflowApp({
	workflow,
	interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
}: WorkflowAppProps): React.JSX.Element {
	const {exit} = useApp();
	const {stdin} = useStdin();
	const {stdout} = useStdout();
	const {stderr} = useStderr();
	const [messages, setMessages] = useState<Message[]>([]);
	const [prompt, setPrompt] = useState<Prompt>();
	const [busyLabel, setBusyLabel] = useState<string>();
	const [finishedCode, setFinishedCode] = useState<number>();
	const [cancelling, setCancelling] = useState(false);
	const sequence = useRef(0);
	const pendingMessages = useRef<Message[]>([]);
	const started = useRef(false);
	const pendingPrompt = useRef<number | undefined>(undefined);
	const previousApproval = useRef(false);
	const cancellation = useRef(new AbortController());
	const cancel = useCallback(() => {
		if (cancellation.current.signal.aborted) return;
		cancellation.current.abort(new CancelledError('Cancelled; any completed changes remain.'));
		pendingPrompt.current = undefined;
		setCancelling(true);
		setPrompt(undefined);
	}, []);

	useEffect(() => {
		if (!interactive || finishedCode !== undefined) return;
		stdin.on('end', cancel);
		stdin.on('close', cancel);
		stdin.on('error', cancel);
		return () => {
			stdin.off('end', cancel);
			stdin.off('close', cancel);
			stdin.off('error', cancel);
		};
	}, [cancel, finishedCode, interactive, stdin]);

	const append = (kind: MessageKind, text: string): void => {
		const pending = pendingMessages.current;
		pending.push({id: sequence.current++, kind, text: terminalText(text, 'multiline')});
		if (pending.length !== 1) return;
		// Previews can emit a synchronous burst. Merge it once instead of copying the
		// growing message history for every file, while retaining every message.
		queueMicrotask(() => {
			pendingMessages.current = [];
			setMessages(previous => [...previous, ...pending]);
		});
	};

	const ask = async <T,>(input: (answer: (value: T) => void) => React.JSX.Element): Promise<T> => {
		const {signal} = cancellation.current;
		signal.throwIfAborted();
		if (!interactive) throw new Error('This command requires an interactive terminal for input.');
		return new Promise<T>((resolve, reject) => {
			// Cancellation owns the pending promise even before its prompt renders.
			const id = sequence.current++;
			pendingPrompt.current = id;
			const onAbort = (): void => reject(signal.reason);
			signal.addEventListener('abort', onAbort, {once: true});
			const answer = (value: T): void => {
				if (pendingPrompt.current !== id) return;
				pendingPrompt.current = undefined;
				previousApproval.current = value === true;
				signal.removeEventListener('abort', onAbort);
				setPrompt(undefined);
				resolve(value);
			};
			setPrompt({id, input: input(answer)});
		});
	};

	const ui = useMemo<WorkflowUi>(
		() => ({
			signal: cancellation.current.signal,
			secret: async message => {
				if (!stdin.isTTY || !stdout.isTTY || !stderr.isTTY) throw new Error(privateTerminalRequired);
				return ask<string>(answer => <SecretInput message={message} submit={answer} cancel={cancel} />);
			},
			text: (message, placeholder, field) =>
				ask<string>(answer => (
					<TextInput
						message={message}
						initial={field?.initial ?? placeholder ?? ''}
						example={field?.initial !== undefined ? (placeholder ?? '') : ''}
						detail={field?.detail ?? ''}
						cancel={cancel}
						submit={answer}
					/>
				)),
			select: (message, options) =>
				ask<string>(answer => <SelectInput message={message} options={options} submit={answer} cancel={cancel} />),
			confirm: (message, acceptLabel) =>
				ask<boolean>(answer => (
					<Confirmation
						message={message}
						acceptLabel={acceptLabel ?? 'Yes'}
						submit={answer}
						cancel={cancel}
						consecutive={previousApproval.current}
					/>
				)),
			info: message => append('info', message),
			warn: message => append('warning', message),
			success: message => append('success', message),
			progress: setBusyLabel,
			busy: async <T,>(message: string, operation: () => Promise<T>) => {
				cancellation.current.signal.throwIfAborted();
				setBusyLabel(message);
				try {
					const result = await operation();
					cancellation.current.signal.throwIfAborted();
					return result;
				} finally {
					setBusyLabel(undefined);
				}
			},
		}),
		[cancel, interactive, stdin, stdout, stderr],
	);

	useEffect(() => {
		if (started.current) {
			return;
		}
		started.current = true;
		async function run(): Promise<void> {
			let code = 0;
			try {
				await workflow(ui);
				cancellation.current.signal.throwIfAborted();
			} catch (error) {
				const failure = workflowFailure(error, cancellation.current.signal);
				code = failure.code;
				append(code === 130 ? 'warning' : 'error', failure.message);
			}
			setPrompt(undefined);
			setBusyLabel(undefined);
			setFinishedCode(code);
		}
		void run();
	}, [ui, workflow]);

	useEffect(() => {
		if (finishedCode === undefined) {
			return;
		}
		const timer = setTimeout(() => exit(finishedCode), 0);
		return () => {
			clearTimeout(timer);
		};
	}, [exit, finishedCode]);

	useInput(
		(input, key) => {
			if (key.eventType === 'release') return;
			const endPrompt = key.escape || (key.ctrl && input === 'd');
			if ((key.ctrl && input === 'c') || (endPrompt && pendingPrompt.current !== undefined)) cancel();
		},
		{isActive: interactive && finishedCode === undefined},
	);

	return (
		<Box flexDirection="column">
			<Text bold color="cyan">
				repo-lib
			</Text>
			{messages.map(message => {
				const style = messageStyle[message.kind];
				return (
					<Text key={message.id} color={style.color}>
						{style.icon} {message.text}
					</Text>
				);
			})}
			{cancelling && finishedCode === undefined ? (
				<Text color="yellow">Cancelling… Waiting for the current step to finish.</Text>
			) : busyLabel === undefined ? null : (
				<>
					<Spinner label={terminalText(busyLabel)} />
					{interactive && !prompt && <Text>Ctrl+C to cancel</Text>}
				</>
			)}
			{prompt === undefined ? null : (
				<Box key={prompt.id} flexDirection="column" marginTop={1}>
					{prompt.input}
				</Box>
			)}
		</Box>
	);
}
