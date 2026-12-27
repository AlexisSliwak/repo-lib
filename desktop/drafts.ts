import type {SafeStorage} from 'electron';
import {connectionAddress} from '../src/core/remote-url.js';
import {isProfileRequest} from '../src/core/requests.js';
import {formCommands, type Draft, type Prompt, type Outcome, type Workspace} from './contracts.js';
import {record} from './preferences.js';
import {draftScope, type DesktopStore} from './state.js';

type Keyring = Pick<
	SafeStorage,
	'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptStringAsync' | 'decryptStringAsync'
>;
type Snapshot = Draft & {workspace: string; active: string; fields: {label: string; value: string}[]};
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 32768 && !/[\r\n\0]/u.test(v);

// Rebuild the context instead of trusting a stored command or a renderer-supplied action.
// Recovery may only reopen an editable form, never supply options, selections or approvals.
function form(command: unknown, project: unknown, request: unknown): Draft | undefined {
	const kind = formCommands.find(item => item === command);
	if (!kind) return;
	if (kind === 'workspace') {
		if (!record(request)) return;
		if (request.workspace === 'add') return {command: kind, request: {workspace: 'add'}};
		if (request.workspace === 'rename' && text(request.target) && request.target)
			return {command: kind, request: {workspace: 'rename', target: request.target}};
		return;
	}
	if (kind !== 'profile' && kind !== 'addRemote' && kind !== 'setUpstream') return {command: kind};
	if (!text(project) || !project) return;
	if (kind !== 'profile') return {command: kind, project};
	if (
		!isProfileRequest(request) ||
		request.name !== undefined ||
		!['create', 'duplicate', 'rename'].includes(request.action)
	)
		return;
	const {action, target} = request;
	return {command: kind, project, request: {action, ...(target && {target})}};
}

function readSnapshot(value: unknown): Snapshot | undefined {
	if (
		!record(value) ||
		!text(value.workspace) ||
		!text(value.active) ||
		!Array.isArray(value.fields) ||
		value.fields.length > (value.command === 'workspace' ? 4 : 3)
	)
		return;
	const draft = form(value.command, value.project, value.request);
	if (!draft) return;
	const fields: Snapshot['fields'] = [];
	for (const field of value.fields) {
		if (!record(field) || !text(field.label) || !text(field.value)) return;
		fields.push({label: field.label, value: field.value});
	}
	return {...draft, workspace: value.workspace, active: value.active, fields};
}

const changed = 'The draft or workspace changed. Reload the workspace and start a new form.';
const notCleared = 'The saved form could not be cleared. Check free space and app data permissions, then try again.';

export class FormDrafts {
	private saved: Snapshot | undefined;
	private interrupted = false;
	private working: Snapshot | undefined;
	private field: {id: number; label: string} | undefined;
	private readonly visited = new Set<string>();
	private reviewed = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private pending = Promise.resolve();
	private revision = 0;
	constructor(
		private readonly store: DesktopStore,
		private readonly keyring: Keyring,
	) {}
	private async secure() {
		return (
			(await this.keyring.isAsyncEncryptionAvailable()) &&
			(process.platform !== 'linux' || !['basic_text', 'unknown'].includes(this.keyring.getSelectedStorageBackend()))
		);
	}
	async load() {
		const data = this.store.encryptedDraft;
		if (!data) return;
		try {
			if (await this.secure()) {
				const {result} = await this.keyring.decryptStringAsync(Buffer.from(data, 'base64'));
				this.saved = readSnapshot(JSON.parse(result));
			}
		} catch {
			/* A locked keyring or unreadable draft must never prevent startup. */
		}
	}
	summary(workspace: Workspace | null) {
		const data = this.saved;
		if (
			!data ||
			workspace?.locked ||
			data.workspace !== (workspace?.key ?? this.store.setupKey) ||
			data.active !== draftScope(workspace, data)
		)
			return;
		return form(data.command, data.project, data.request);
	}
	begin(command: unknown, workspace: Workspace | null, project: unknown, request: unknown, recover = false) {
		this.interrupted = false;
		this.reviewed = false;
		this.visited.clear();
		this.working = undefined;
		const draft = workspace?.locked ? undefined : form(command, project, request);
		if (recover) {
			if (!draft || JSON.stringify(draft) !== JSON.stringify(this.summary(workspace))) throw new Error(changed);
			this.working = this.saved;
		} else {
			const current = draft && draftScope(workspace, draft);
			this.working =
				draft && current !== undefined
					? {...draft, workspace: workspace?.key ?? this.store.setupKey, active: current, fields: []}
					: undefined;
		}
	}
	validateRecovery(workspace: Workspace | null) {
		if (this.working !== this.saved || !this.summary(workspace)) throw new Error(changed);
	}
	prompt(prompt: Prompt) {
		this.field = undefined;
		// Setup can switch from an ordinary form to encrypted library creation.
		// Never attach a passphrase to a draft or reopen a passphrase step.
		if (prompt.kind === 'secret') {
			if (this.working && this.saved === this.working) void this.clear();
			this.working = undefined;
			return;
		}
		// Only the part before the first review is repeatable. Later questions
		// may already follow changes to Git, the library or the workspace.
		if (this.working && this.working === this.saved && this.visited.size && !this.reviewed && prompt.kind !== 'review')
			prompt.canEdit = true;
		if (prompt.kind === 'confirm' || prompt.kind === 'review') this.reviewed = true;
		if (!this.working || prompt.kind !== 'text') return;
		this.field = {id: prompt.id, label: prompt.message};
		this.visited.add(prompt.message);
		const previous = this.working.fields.find(field => field.label === prompt.message);
		if (previous) prompt.draft = previous.value;
	}
	edit(id: unknown, value: unknown) {
		const draft = this.working;
		if (!this.field || this.field.id !== id || !draft || !text(value)) return;
		const {label} = this.field;
		const existing = draft.fields.find(field => field.label === label);
		if (existing) existing.value = value;
		else {
			// A different setup mode or upstream remote can change which fields apply.
			if (draft.command === 'workspace' || draft.command === 'init' || draft.command === 'setUpstream')
				draft.fields = draft.fields.filter(field => this.visited.has(field.label));
			if (draft.fields.length >= (draft.command === 'workspace' ? 4 : 3)) return;
			draft.fields.push({label, value});
		}
		this.saved = draft;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.flush(), 200);
	}
	answered(id: number, value: unknown) {
		this.edit(id, value);
		this.field = undefined;
	}
	interrupt() {
		this.interrupted = true;
		this.field = undefined;
	}
	lock(workspace: Workspace) {
		this.interrupt();
		this.working = undefined;
		if (this.saved?.workspace === workspace.key) void this.clear();
	}
	finish(outcome: Outcome) {
		if (this.saved && this.working === this.saved) {
			if (outcome.status === 'failed' && outcome.reason !== 'partial output') outcome.draftAvailable = true;
			else if (!this.interrupted || outcome.status !== 'cancelled' || outcome.reason === 'partial output')
				void this.clear();
		}
		this.working = undefined;
		this.field = undefined;
	}
	private clear() {
		this.saved = undefined;
		this.revision++;
		clearTimeout(this.timer);
		this.timer = undefined;
		return this.store.saveDraft(null);
	}
	async discard() {
		const saved = this.saved;
		await this.clear();
		if (this.store.pendingDraftRemoval) {
			this.saved ??= saved;
			throw new Error(notCleared);
		}
	}
	async checkRestart() {
		await this.flush();
		await this.store.flush();
		if (!this.saved && this.store.pendingDraftRemoval) await this.store.saveDraft(null);
		if (this.store.pendingDraftRemoval) throw new Error(notCleared);
		if (this.saved && (!this.store.encryptedDraft || this.store.current.warning))
			throw new Error('This unfinished form is only in memory. Finish or discard it before restarting.');
	}
	flush() {
		if (!this.timer) return this.pending;
		clearTimeout(this.timer);
		this.timer = undefined;
		const revision = ++this.revision;
		const draft = this.saved;
		this.pending = this.pending.then(async () => {
			if (!draft || revision !== this.revision) return;
			let encrypted = null;
			try {
				// Keep an invalid address available for correction in memory only.
				if (draft.command === 'clone' || draft.command === 'addRemote') {
					const url = draft.fields[draft.command === 'clone' ? 0 : 1];
					if (url) connectionAddress(url.value);
					if (draft.command === 'addRemote' && !/^[a-zA-Z0-9._-]+$/u.test(draft.fields[0]?.value ?? ''))
						return await this.store.saveDraft(null);
				}
				const json = JSON.stringify(draft);
				if (await this.secure()) encrypted = (await this.keyring.encryptStringAsync(json)).toString('base64');
			} catch {
				/* No secure OS storage: retain only the in-memory copy. */
			}
			if (revision === this.revision) await this.store.saveDraft(encrypted);
		});
		return this.pending;
	}
}
