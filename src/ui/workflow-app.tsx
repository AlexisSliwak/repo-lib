import {ConfirmInput, Select, Spinner, TextInput} from '@inkjs/ui';
import {Box, Text, useApp, useInput, usePaste, useStdin} from 'ink';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {workflowFailure} from './workflow-failure.js';
import {CancelledError} from '../core/errors.js';
import type {WorkflowUi} from '../core/workflows.js';
import {editSecret} from './line-workflow.js';
import {messageStyle, type MessageKind} from './message-style.js';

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

function question(message: string, hint: string, input?: React.JSX.Element) {
	return (
		<>
			<Text bold>{message}</Text>
			{input}
			<Text color="gray">{hint} · Esc to cancel</Text>
		</>
	);
}

function SecretInput({message, submit, cancel}: {message: string; submit(value: string): void; cancel(): void}) {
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
		stdin.on('end', cancel);
		stdin.on('close', cancel);
		stdin.on('error', cancel);
		// Ink attaches input handlers after the first frame. A paste can arrive as soon as the prompt appears.
		setReady(true);
		return () => {
			characters.current.length = 0;
			stdin.off('end', cancel);
			stdin.off('close', cancel);
			stdin.off('error', cancel);
		};
	}, [stdin, cancel]);
	return ready ? question(message, 'Input hidden · Enter to submit') : null;
}

export function WorkflowApp({
	workflow,
	interactive = Boolean(process.stdin.isTTY),
}: WorkflowAppProps): React.JSX.Element {
	const {exit} = useApp();
	const [messages, setMessages] = useState<Message[]>([]);
	const [prompt, setPrompt] = useState<Prompt>();
	const [busyLabel, setBusyLabel] = useState<string>();
	const [finishedCode, setFinishedCode] = useState<number>();
	const sequence = useRef(0);
	const pendingMessages = useRef<Message[]>([]);
	const started = useRef(false);
	const cancellation = useRef(new AbortController());
	const cancel = (): void => {
		cancellation.current.abort(new CancelledError('Cancelled; any completed changes remain.'));
		setPrompt(undefined);
	};

	const append = (kind: MessageKind, text: string): void => {
		const pending = pendingMessages.current;
		pending.push({id: sequence.current++, kind, text});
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
			const onAbort = (): void => reject(signal.reason);
			signal.addEventListener('abort', onAbort, {once: true});
			const answer = (value: T): void => {
				signal.removeEventListener('abort', onAbort);
				setPrompt(undefined);
				resolve(value);
			};
			setPrompt({id: sequence.current++, input: input(answer)});
		});
	};

	const ui = useMemo<WorkflowUi>(
		() => ({
			signal: cancellation.current.signal,
			secret: message => ask<string>(answer => <SecretInput message={message} submit={answer} cancel={cancel} />),
			text: (message, placeholder, field) =>
				ask<string>(answer =>
					question(
						message,
						field?.detail ? field.detail + ' · Enter to submit' : 'Enter to submit',
						<TextInput
							defaultValue={field?.initial ?? placeholder ?? ''}
							placeholder={field?.initial !== undefined ? (placeholder ?? '') : ''}
							onSubmit={answer}
						/>,
					),
				),
			select: (message, options) =>
				ask<string>(answer =>
					question(
						message,
						'↑ ↓ to move · Enter to choose',
						<Select options={[...options]} visibleOptionCount={Math.min(7, options.length)} onChange={answer} />,
					),
				),
			confirm: (message, acceptLabel) =>
				ask<boolean>(answer =>
					question(
						message,
						`Y for ${acceptLabel ?? 'Yes'} · Enter for No`,
						<ConfirmInput defaultChoice="cancel" onConfirm={() => answer(true)} onCancel={() => answer(false)} />,
					),
				),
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
		[interactive],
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
			if ((key.ctrl && input === 'c') || (key.escape && prompt)) cancel();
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
			{busyLabel === undefined ? null : <Spinner label={busyLabel} />}
			{prompt === undefined ? null : (
				<Box key={prompt.id} flexDirection="column" marginTop={1}>
					{prompt.input}
				</Box>
			)}
		</Box>
	);
}
