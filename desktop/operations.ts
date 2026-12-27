import {isReviewSelection, type ReadReviewFile, type WorkflowUi} from '../src/core/workflows.js';
import {GitCommandError} from '../src/core/git.js';
import {CancelledError} from '../src/core/errors.js';
import {workflowFailure} from '../src/ui/workflow-failure.js';
import type {VaultKeyring} from '../src/core/vault-keyring.js';
import {record} from './preferences.js';
import {
	lockedWorkspace,
	type Answer,
	type Outcome,
	type Preview,
	type Progress,
	type Prompt,
	type Question,
	type Workspace,
} from './contracts.js';

type Binding = Pick<Workspace, 'libraryRoot' | 'worktreeRoot' | 'vault'>;
class EditEntries extends Error {}
export function sameBinding(a: Binding | null, b: Binding | null) {
	return (
		a?.libraryRoot === b?.libraryRoot &&
		a?.worktreeRoot === b?.worktreeRoot &&
		a?.vault?.id === b?.vault?.id &&
		a?.vault?.member === b?.vault?.member
	);
}

// A key authenticates a whole library. Only the explicitly opened member may
// use it, even if the CLI changes the selection to another member of that vault.
export function vaultView(
	next: Workspace,
	previous: Workspace | null,
	keys: Pick<VaultKeyring, 'has'>,
	approved?: Workspace['vault'],
): Workspace {
	if (!next.vault) return next;
	const opened = approved?.id === next.vault.id && approved.member === next.vault.member;
	if ((previous && !sameBinding(previous, next)) || (previous?.locked !== false && !opened) || !keys.has(next.vault.id))
		return lockedWorkspace(next);
	// workspaceWithKeys associates the full profile registry with this object.
	next.locked = false;
	return next;
}

/** The main process owns the pending prompt and drains a cancelled operation before accepting another. */
export class Operations {
	private active: AbortController | undefined;
	private completion: Promise<Outcome> | undefined;
	private prompt:
		| {question: Prompt; preview?: ReadReviewFile; resolve(value: Answer): void; reject(error: Error): void}
		| undefined;
	private serial = 0;
	private comparison: {id: number; read: ReadReviewFile} | undefined;
	private previewController: AbortController | undefined;
	private previewFinished: Promise<void> = Promise.resolve();

	constructor(
		private readonly emit: (event: Progress) => void,
		private readonly vaultKeys?: WorkflowUi['vaultKeys'],
	) {}

	get running() {
		return this.active !== undefined;
	}

	get awaitingAnswer() {
		return this.prompt !== undefined;
	}

	directoryQuestion(id: number) {
		const prompt = this.prompt?.question;
		if (prompt?.kind !== 'text' || prompt.id !== id || (prompt.initial !== undefined && !prompt.localRepository))
			return;
		return prompt;
	}

	// The file browser grants one short-lived, read-only capability. Unlike a
	// pending approval it cannot be answered, and the next operation revokes it.
	presentComparison(read: ReadReviewFile) {
		const id = ++this.serial;
		this.comparison = {id, read};
		return id;
	}

	forgetComparison() {
		if (this.comparison) this.previewController?.abort();
		this.comparison = undefined;
	}

	compare(id: unknown, file: unknown): Promise<Preview> {
		if (this.running || !this.comparison || id !== this.comparison.id || typeof file !== 'string')
			return Promise.resolve({kind: 'unavailable'});
		return this.readPreview(this.comparison.read, file);
	}

	preview(id: unknown, file: unknown): Promise<Preview> {
		const pending = this.prompt;
		const read = pending?.preview;
		if (!read || pending?.question.id !== id || typeof file !== 'string') return Promise.resolve({kind: 'unavailable'});
		return this.readPreview(read, file);
	}

	private readPreview(read: ReadReviewFile, file: string): Promise<Preview> {
		this.previewController?.abort();
		const controller = new AbortController();
		this.previewController = controller;
		const result = this.previewFinished.then(async (): Promise<Preview> => {
			try {
				controller.signal.throwIfAborted();
				const value = await read(file, controller.signal);
				controller.signal.throwIfAborted();
				return value;
			} catch {
				return {kind: 'unavailable'};
			}
		});
		this.previewFinished = result.then(() => {});
		return result;
	}

	answer(id: number, value: unknown, saveText?: (text: string) => void): boolean {
		const pending = this.prompt;
		if (!pending || pending.question.id !== id) return false;
		const q = pending.question;
		if (
			q.canEdit &&
			record(value) &&
			Object.keys(value).length === 1 &&
			Object.hasOwn(value, 'edit') &&
			value.edit === true
		) {
			this.prompt = undefined;
			pending.reject(new EditEntries());
			return true;
		}
		if (q.kind === 'review') {
			if (value !== false && !isReviewSelection(q.plan, value)) return false;
		} else if (q.kind === 'confirm') {
			if (typeof value !== 'boolean') return false;
		} else if (typeof value !== 'string') return false;
		if (q.kind === 'select' && !q.options.some(option => option.value === value)) return false;
		if (q.kind === 'secret' && (typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value))) return false;
		if (q.kind === 'text') {
			if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return false;
			saveText?.(value);
		}
		this.prompt = undefined;
		this.previewController?.abort();
		pending.resolve(value);
		return true;
	}

	cancel(): Promise<Outcome> | undefined {
		const reason = new CancelledError('Cancelled. Any completed Git updates, pruning or file copies remain.');
		this.forgetComparison();
		this.active?.abort(reason);
		this.previewController?.abort();
		this.prompt?.reject(reason);
		this.prompt = undefined;
		return this.completion;
	}

	run(work: (ui: WorkflowUi, editing: boolean) => Promise<Omit<Outcome, 'status'>>, quiet = false): Promise<Outcome> {
		if (this.active) throw new Error('Another operation is already running.');
		this.forgetComparison();
		const controller = new AbortController();
		this.active = controller;
		const {signal} = controller;
		const ask = (question: Question, preview?: ReadReviewFile): Promise<Answer> => {
			signal.throwIfAborted();
			// A background listing has no operation dialog to answer a prompt.
			if (quiet) throw new Error('Unlock the library before continuing.');
			const prompt = {...question, id: ++this.serial};
			return new Promise((resolve, reject) => {
				this.prompt = {question: prompt, resolve, reject, ...(preview && {preview})};
				this.emit({kind: 'prompt', prompt});
			});
		};
		const ui: WorkflowUi = {
			signal,
			...(this.vaultKeys && {vaultKeys: this.vaultKeys}),
			secret: async (message, minimumCharacters) =>
				String(await ask({kind: 'secret', message, ...(minimumCharacters && {minimumCharacters})})),
			text: async (message, placeholder = '', field) =>
				String(await ask({kind: 'text', message, placeholder, ...field})),
			select: async (message, options) => String(await ask({kind: 'select', message, options})),
			confirm: async (message, acceptLabel = 'Yes, continue') =>
				(await ask({kind: 'confirm', message, acceptLabel})) === true,
			reviewTransfer: async (message, acceptLabel, transfer) =>
				(await ask({kind: 'confirm', message, acceptLabel, transfer})) === true,
			reviewSync: async (plan, preview) => {
				const approved = await ask({kind: 'review', plan}, preview);
				await this.previewFinished;
				return Array.isArray(approved) ? approved : false;
			},
			info: message => {
				if (!quiet) this.emit({kind: 'message', level: 'info', message});
			},
			warn: message => this.emit({kind: 'message', level: 'warn', message}),
			success: message => this.emit({kind: 'message', level: 'success', message}),
			progress: message => this.emit({kind: 'busy', message}),
			busy: async (message, operation) => {
				signal.throwIfAborted();
				this.emit({kind: 'busy', message});
				try {
					return await operation();
				} finally {
					this.emit({kind: 'busy', message: ''});
				}
			},
		};
		this.completion = Promise.resolve().then(async (): Promise<Outcome> => {
			try {
				signal.throwIfAborted();
				if (this.previewController) await this.previewFinished;
				signal.throwIfAborted();
				let editing = false;
				for (;;) {
					signal.throwIfAborted();
					try {
						const data = await work(ui, editing);
						signal.throwIfAborted();
						return {status: 'completed', ...data};
					} catch (error) {
						// Let the abandoned attempt unwind before opening a fresh form.
						// A cancellation or cleanup error must still end the operation.
						if (!(error instanceof EditEntries)) throw error;
						editing = true;
					}
				}
			} catch (error) {
				this.forgetComparison();
				if (!signal.aborted && error instanceof GitCommandError) {
					return {
						status: 'failed',
						reason: error.reason,
						message: error.message,
						...((error.reason === 'authentication' || error.reason === 'network or ref') && {retryRemote: true}),
					};
				}
				const failure = workflowFailure(error, signal);
				return {
					status: failure.code === 130 ? 'cancelled' : 'failed',
					message: failure.message,
					...('reason' in failure && {reason: failure.reason}),
				};
			} finally {
				this.previewController?.abort();
				await this.previewFinished;
				this.previewController = undefined;
				this.active = undefined;
				this.prompt = undefined;
				this.completion = undefined;
			}
		});
		return this.completion;
	}
}
