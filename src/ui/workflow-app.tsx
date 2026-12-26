import {ConfirmInput, Select, Spinner, TextInput} from '@inkjs/ui';
import {Box, Text, useApp, useInput} from 'ink';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {workflowFailure} from './workflow-failure.js';
import {CancelledError} from '../core/errors.js';
import type {WorkflowUi} from '../core/workflows.js';
import {messageStyle, type MessageKind} from './message-style.js';

interface Message {
	id: number;
	kind: MessageKind;
	text: string;
}

interface Prompt {
	id: number;
	message: string;
	hint: string;
	input: React.JSX.Element;
}

export interface WorkflowAppProps {
	workflow(ui: WorkflowUi): Promise<unknown>;
	interactive?: boolean;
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

	const ask = async <T,>(
		message: string,
		hint: string,
		input: (answer: (value: T) => void) => React.JSX.Element,
	): Promise<T> => {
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
			setPrompt({id: sequence.current++, message, hint, input: input(answer)});
		});
	};

	const ui = useMemo<WorkflowUi>(
		() => ({
			signal: cancellation.current.signal,
			text: (message, placeholder, field) =>
				ask<string>(message, field?.detail ? field.detail + ' · Enter to submit' : 'Enter to submit', answer => (
					<TextInput
						defaultValue={field?.initial ?? placeholder ?? ''}
						placeholder={field?.initial !== undefined ? (placeholder ?? '') : ''}
						onSubmit={answer}
					/>
				)),
			select: (message, options) =>
				ask<string>(message, '↑ ↓ to move · Enter to choose', answer => (
					<Select options={[...options]} visibleOptionCount={Math.min(7, options.length)} onChange={answer} />
				)),
			confirm: (message, acceptLabel) =>
				ask<boolean>(message, `Y for ${acceptLabel ?? 'Yes'} · Enter for No`, answer => (
					<ConfirmInput defaultChoice="cancel" onConfirm={() => answer(true)} onCancel={() => answer(false)} />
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
			if ((key.ctrl && input === 'c') || (key.escape && prompt)) {
				const error = new CancelledError('Cancelled; any completed changes remain.');
				cancellation.current.abort(error);
				setPrompt(undefined);
			}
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
					<Text bold>{prompt.message}</Text>
					{prompt.input}
					<Text color="gray">{prompt.hint} · Esc to cancel</Text>
				</Box>
			)}
		</Box>
	);
}
