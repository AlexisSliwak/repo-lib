import {hash} from 'node:crypto';
import {readFile, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {replaceFileAtomic} from '../src/core/atomic-file.js';
import {nativeFileStat} from '../src/core/vault-io.js';
import {payloadPathIdentity} from '../src/core/path-policy.js';
import {
	activeConfig,
	canonicalizePath,
	getConfigPath,
	workspaceRegistry,
	needsProjectArchives,
	workspaceSummary,
	type ConfigFile,
	type ConfigPathOptions,
	type ProjectProfile,
	type RepoLibConfig,
} from '../src/core/config.js';
import {checkedPath, sameFileState, type FileState} from '../src/core/filesystem.js';
import type {InstallReceipt} from './installer.js';
import {isReleaseVersion, vaultFormat, workspaceFormat, projectFormat} from './releases.js';
import {
	commands,
	failureReasons,
	type Command,
	type Draft,
	type FailureReason,
	type Workspace,
	type Outcome,
} from './contracts.js';
import {defaults, checkPreferences, record, validSession, type DesktopState, type SavedSession} from './preferences.js';

interface Rectangle {
	x: number;
	y: number;
	width: number;
	height: number;
}
export interface Frame extends Rectangle {
	maximized: boolean;
}
function validFrame(value: unknown): value is Frame {
	return (
		record(value) &&
		Object.keys(value).length === 5 &&
		typeof value.maximized === 'boolean' &&
		[value.x, value.y, value.width, value.height].every(Number.isSafeInteger) &&
		Number(value.width) > 0 &&
		Number(value.height) > 0
	);
}

// Use the display with the greatest visible area, falling back to the primary.
// Work areas are already measured in Electron's device-independent pixels.
export function windowFrame(frame: Frame | null, [primary, ...others]: Rectangle[]) {
	if (!primary) throw new Error('There is no display available.');
	const area = (r: Rectangle) =>
		frame
			? Math.max(0, Math.min(frame.x + frame.width, r.x + r.width) - Math.max(frame.x, r.x)) *
				Math.max(0, Math.min(frame.y + frame.height, r.y + r.height) - Math.max(frame.y, r.y))
			: 0;
	const display = others.reduce((best, r) => (area(r) > area(best) ? r : best), primary);
	const minWidth = Math.min(840, display.width),
		minHeight = Math.min(580, display.height);
	const width = Math.min(display.width, Math.max(minWidth, frame?.width ?? 1220));
	const height = Math.min(display.height, Math.max(minHeight, frame?.height ?? 820));
	const centered = !frame || area(display) === 0;
	const x = centered
		? display.x + Math.floor((display.width - width) / 2)
		: Math.min(Math.max(frame.x, display.x), display.x + display.width - width);
	const y = centered
		? display.y + Math.floor((display.height - height) / 2)
		: Math.min(Math.max(frame.y, display.y), display.y + display.height - height);
	return {x, y, width, height, minWidth, minHeight};
}

// Keep keys compatible with existing pins, sessions, encrypted drafts and review overrides.
const identity = (...parts: string[]) => hash('sha256', JSON.stringify(parts), 'hex');
function workspaceKey({
	libraryRoot,
	worktreeRoot,
	vault,
}: Pick<RepoLibConfig, 'libraryRoot' | 'worktreeRoot' | 'vault'>) {
	return vault ? identity(libraryRoot, worktreeRoot, vault.id, vault.member) : identity(libraryRoot, worktreeRoot);
}
export const profileKey = (id?: string) => (id ? identity(id) : '');
// Keep inactive profile names and IDs in the main process, off the IPC snapshot.
const profileRegistry = new WeakMap<Workspace, readonly ProjectProfile[]>();
export function workspaceWithKeys(file: ConfigFile, previous?: Workspace | null): Workspace {
	const config = activeConfig(file);
	const {libraryRoot, worktreeRoot, vault, projects, profiles = []} = config;
	const registry = workspaceRegistry(file);
	const active = new Map(profiles.filter(p => p.active).map(p => [payloadPathIdentity(p.project), p]));
	const key = workspaceKey(config);
	const unchanged =
		previous?.key === key &&
		previous.projects.length === projects.length &&
		projects.every((project, index) => project === previous.projects[index]);
	const workspace = {
		name: registry.active,
		workspaces: workspaceSummary(registry),
		multiWorkspace: 'workspaces' in file,
		vaultRegistry: registry.format === vaultFormat,
		...(needsProjectArchives(file) && {needsProjectArchives: true}),
		...(vault && {vault}),
		libraryRoot,
		worktreeRoot,
		projects: unchanged ? previous.projects : [...projects],
		key,
		usesProfiles: !!profiles.length,
		...(config.archivedProjects && {archivedCount: config.archivedProjects.length}),
		activeProfiles: projects.map(id => active.get(payloadPathIdentity(id))?.name ?? 'Shared'),
		activeProfileKeys: projects.map(id => profileKey(active.get(payloadPathIdentity(id))?.id)),
		projectKeys: unchanged ? previous.projectKeys : projects.map(project => identity(key, project)),
	};
	profileRegistry.set(workspace, profiles);
	return workspace;
}

// A name can be reused after a rename. Bind the encrypted form to the original
// root pair or profile IDs as well as the active workspace and project.
export function draftScope(workspace: Workspace | null, {command, project, request}: Draft) {
	const target = request && 'target' in request ? request.target : undefined;
	if (command === 'workspace') {
		if (!workspace) return;
		if (!target) return '';
		const entry = workspace.workspaces.find(item => item.name === target);
		return entry && workspaceKey(entry);
	}
	if (!project) return '';
	if (!workspace) return;
	const name = workspace.activeProfiles[workspace.projects.indexOf(project)];
	if (!name) return;
	if (name === 'Shared' && !target) return name;
	const key = payloadPathIdentity(project);
	const profileId = (label: string) =>
		profileRegistry.get(workspace)?.find(item => item.name === label && payloadPathIdentity(item.project) === key)?.id;
	const activeId = name === 'Shared' ? '' : profileId(name);
	const targetId = target ? profileId(target) : '';
	if (activeId === undefined || targetId === undefined) return;
	return identity(name, activeId, targetId);
}

// Reconstruct every log line from closed sets, even on reads. Paths, URLs, input,
// filenames, exception text, diffs and environment values never enter the journal.
const actions = [...commands, 'launch', 'checkUpdate', 'support', 'resetPreferences', 'renderer'] as const;
type Action = (typeof actions)[number];
const outcomes = ['completed', 'failed', 'cancelled'] as const;
export interface Diagnostic {
	at: number;
	action: Action;
	result: Outcome['status'];
	reason?: FailureReason;
}
function diagnostic(value: unknown): value is Diagnostic {
	return (
		record(value) &&
		Object.keys(value).every(key => ['at', 'action', 'result', 'reason'].includes(key)) &&
		(value.reason === undefined || failureReasons.some(item => item === value.reason)) &&
		typeof value.at === 'number' &&
		Number.isSafeInteger(value.at) &&
		value.at >= 0 &&
		value.at <= 8640000000000000 &&
		actions.some(item => item === value.action) &&
		outcomes.some(item => item === value.result)
	);
}
const maxEvents = 100;
export function diagnosticText(log: readonly Diagnostic[], version: string) {
	return [
		`Repo Lib ${version} · ${process.platform} ${process.arch}`,
		...log
			.filter(diagnostic)
			.map(e => `${new Date(e.at).toISOString()}  ${e.action}  ${e.result}${e.reason ? '  ' + e.reason : ''}`),
	].join('\n');
}

// Keep the original preference shape readable by the previous portable
// build. Pins are device-local project hashes, never paths or file names.
function storedSettings({
	theme,
	pinned,
	projectLayout,
	sidebarHidden,
	automaticDownloads,
	shortcuts: {quick, ...shortcuts},
	...preferences
}: DesktopState['preferences']) {
	return {
		preferences: {...preferences, shortcuts},
		navigation: {theme, pinned, quick, projectLayout, sidebarHidden},
		updates: {automaticDownloads},
	};
}

function loadSettings(value: unknown, navigation: unknown, updates: unknown) {
	if (!record(value) || !record(value.shortcuts)) throw new Error('Invalid desktop preferences.');
	if (navigation !== undefined && !record(navigation)) throw new Error('Invalid navigation preferences.');
	const used = new Set(Object.values(value.shortcuts));
	// Users of the previous build could already have assigned Ctrl/Cmd+K.
	const fallback = ['K', 'P', 'L', 'B', 'E']
		.flatMap(key => ['Mod+' + key, 'Mod+Shift+' + key])
		.find(binding => !used.has(binding));
	const extra: Record<string, unknown> = navigation ?? {theme: 'Dark', pinned: [], quick: fallback};
	const settings = {
		...value,
		automaticDownloads: record(updates) && updates.automaticDownloads === true,
		projectLayout: extra.projectLayout ?? 'grid',
		sidebarHidden: extra.sidebarHidden ?? false,
		theme: extra.theme,
		pinned: extra.pinned,
		shortcuts: {...value.shortcuts, quick: extra.quick},
	};
	checkPreferences(settings);
	return settings;
}

function installReceipt(value: unknown): InstallReceipt | null {
	if (
		!record(value) ||
		!isReleaseVersion(value.version) ||
		(value.workspaceFormat !== undefined && value.workspaceFormat !== workspaceFormat) ||
		(value.projectFormat !== undefined && value.projectFormat !== projectFormat) ||
		(value.vaultFormat !== undefined &&
			(value.vaultFormat !== vaultFormat || value.workspaceFormat !== workspaceFormat)) ||
		(value.target !== undefined && (typeof value.target !== 'string' || !/^[a-f0-9]{64}$/u.test(value.target))) ||
		(value.packageDigest !== undefined &&
			(!value.target || typeof value.packageDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(value.packageDigest))) ||
		typeof value.stamp !== 'string' ||
		!/^[a-f0-9]{64}$/u.test(value.stamp) ||
		typeof value.directory !== 'string' ||
		!path.isAbsolute(value.directory) ||
		path.resolve(value.directory) !== value.directory ||
		/[\p{Cc}\p{Cf}]/u.test(value.directory)
	)
		return null;
	const name = path.basename(value.directory);
	if (
		!name.startsWith('Repo Lib ' + value.version + '-') ||
		!/^[a-zA-Z0-9]{6}$/u.test(name.slice(('Repo Lib ' + value.version + '-').length))
	)
		return null;
	return {
		version: value.version,
		stamp: value.stamp,
		...(value.target && {target: value.target}),
		...(value.packageDigest && {packageDigest: value.packageDigest}),
		directory: value.directory,
		...(value.workspaceFormat && {workspaceFormat: value.workspaceFormat}),
		...(value.vaultFormat && {vaultFormat: value.vaultFormat}),
		...(value.projectFormat && {projectFormat: value.projectFormat}),
	};
}

const mutating = commands.filter(command => !['list', 'compareAll', 'checkProject', 'repository'].includes(command));

function encryptedDraft(value: unknown) {
	return typeof value === 'string' &&
		value.length > 0 &&
		value.length <= 512 * 1024 &&
		Buffer.from(value, 'base64').toString('base64') === value
		? value
		: null;
}

function backupDates(value: unknown): Record<string, number> {
	const dates: Record<string, number> = {};
	if (record(value)) {
		for (const [key, date] of Object.entries(value).slice(-128))
			if (
				/^[0-9a-f]{64}$/u.test(key) &&
				typeof date === 'number' &&
				Number.isSafeInteger(date) &&
				date > 0 &&
				date <= 8640000000000000
			)
				dates[key] = date;
	}
	return dates;
}

interface Stored {
	version: 1;
	preferences: DesktopState['preferences'];
	frame: Frame | null;
	session: SavedSession | null;
	log: Diagnostic[];
	backupDates?: Record<string, number>;
	migrated: boolean;
	askedAboutUpdates: boolean;
	pendingInstall: InstallReceipt | null;
	encryptedDraft: string | null;
	interrupted?: Command;
}
const initial = (): Stored => ({
	version: 1,
	preferences: defaults(),
	frame: null,
	session: null,
	log: [],
	migrated: false,
	askedAboutUpdates: false,
	pendingInstall: null,
	encryptedDraft: null,
});
const savedDefaults = storedSettings(defaults());
const stateFields = [...Object.keys(initial()), ...Object.keys(savedDefaults), 'interrupted', 'backupDates'];
function unknownFields(value: unknown, allowed: readonly string[]) {
	return record(value) && Object.keys(value).some(key => !allowed.includes(key));
}
// A launch event writes the whole file. Protect unfamiliar data before that
// first write, otherwise a later removal could mistake it for our own state.
function unsupportedState(data: Record<string, unknown>) {
	return (
		data.version !== 1 ||
		unknownFields(data, stateFields) ||
		unknownFields(data.preferences, Object.keys(savedDefaults.preferences)) ||
		(record(data.preferences) &&
			unknownFields(data.preferences.shortcuts, Object.keys(savedDefaults.preferences.shortcuts))) ||
		unknownFields(data.navigation, Object.keys(savedDefaults.navigation)) ||
		unknownFields(data.updates, Object.keys(savedDefaults.updates)) ||
		unknownFields(data.frame, ['x', 'y', 'width', 'height', 'maximized']) ||
		unknownFields(data.session, ['workspace', 'view', 'project', 'descending', 'page']) ||
		unknownFields(data.pendingInstall, [
			'version',
			'stamp',
			'target',
			'packageDigest',
			'directory',
			'workspaceFormat',
			'vaultFormat',
			'projectFormat',
		])
	);
}
const unavailable =
	'Changes apply to this window only. Check free space and permissions in the app data folder, then try again.';
const conflict =
	'REPO_LIB_CONFIG points to the preferences file. Choose a separate configuration path and reopen Repo Lib. Your file has been preserved.';
const unreadable =
	'Saved preferences could not be read. Defaults apply for now. Restore defaults to replace the damaged preferences file.';

export class DesktopStore {
	private state = initial();
	private draftOnDisk = false;
	private warning = '';
	private blocked: 'unsupported' | 'unreadable' | undefined;
	private pending = Promise.resolve();
	private scheduled = false;
	private file: string;
	private known: FileState | null | undefined;
	private removed = false;
	constructor(
		private readonly root: string,
		private readonly options: ConfigPathOptions = {},
	) {
		this.file = path.join(root, 'repo-lib-desktop.json');
	}
	private async checkFile(action: 'load' | 'write' | 'remove' = 'write') {
		// An explicit REPO_LIB_CONFIG can point anywhere, including our JSON.
		const file = path.resolve(this.file).toLowerCase();
		const config = getConfigPath(this.options);
		if (file === config.toLowerCase() || file === (await canonicalizePath(config)).toLowerCase())
			throw new Error(conflict);
		const {entry} = await checkedPath(this.root, this.file, action === 'remove' ? {location: 'library'} : {});
		const current = entry === 'missing' ? null : entry;
		if (typeof current === 'string' || (current && current.nlink !== 1n)) throw new Error('Unsafe desktop file.');
		if ((action !== 'load' || this.known !== undefined) && !sameFileState(this.known ?? null, current))
			throw new Error('Desktop file changed.');
		return current;
	}
	async load() {
		try {
			this.known = await this.checkFile('load');
			if (!this.known) return;
			if (this.known.size > 4n * 1024n * 1024n) throw new Error();
			const data: unknown = JSON.parse(await readFile(this.file, 'utf8'));
			await this.checkFile();
			if (!record(data)) throw new Error();
			if (unsupportedState(data)) {
				this.blocked = 'unsupported';
				this.warning =
					'The desktop file contains unsupported data. It was preserved. Changes apply to this window only.';
				return;
			}
			if (typeof data.migrated !== 'boolean') throw new Error();
			const preferences = loadSettings(data.preferences, data.navigation, data.updates);
			const interrupted = mutating.find(command => command === data.interrupted);
			this.state = {
				version: 1,
				preferences,
				frame: validFrame(data.frame) ? data.frame : null,
				session: preferences.restoreSession && validSession(data.session) ? data.session : null,
				log: Array.isArray(data.log) ? data.log.filter(diagnostic).slice(-maxEvents) : [],
				...(record(data.backupDates) && {backupDates: backupDates(data.backupDates)}),
				migrated: data.migrated,
				askedAboutUpdates: data.askedAboutUpdates === true || preferences.automaticChecks,
				pendingInstall: installReceipt(data.pendingInstall),
				encryptedDraft: encryptedDraft(data.encryptedDraft),
				...(interrupted && {interrupted}),
			};
			this.draftOnDisk = !!this.state.encryptedDraft;
		} catch (error) {
			this.warning = error instanceof Error && error.message === conflict ? conflict : unreadable;
			this.blocked = 'unreadable';
		}
	}
	// Before setup there are no workspace roots to identify a draft.
	get setupKey() {
		return identity('setup', getConfigPath(this.options));
	}
	get encryptedDraft() {
		return this.state.encryptedDraft;
	}
	get pendingDraftRemoval() {
		return this.draftOnDisk && !this.state.encryptedDraft;
	}
	saveDraft(value: string | null) {
		const draft = encryptedDraft(value);
		if (this.state.encryptedDraft === draft && !this.warning) return this.pending;
		this.state.encryptedDraft = draft;
		return this.write();
	}
	get pendingInstall() {
		return this.state.pendingInstall;
	}
	rememberInstallation(receipt: InstallReceipt | null) {
		this.state.pendingInstall = installReceipt(receipt);
		return this.write();
	}
	lastBackup(key: string) {
		return this.state.backupDates?.[key];
	}
	recordBackup(key: string) {
		const dates = {...this.state.backupDates};
		delete dates[key];
		dates[key] = Date.now();
		this.state.backupDates = backupDates(dates);
		return this.write();
	}
	get frame() {
		return this.state.frame;
	}
	get preferences() {
		return this.state.preferences;
	}
	get log() {
		return this.state.log.slice();
	}
	get current(): DesktopState {
		return {
			preferences: this.preferences,
			session: this.state.session,
			warning: this.warning,
			mac: process.platform === 'darwin',
			askForUpdates: !this.state.askedAboutUpdates && !this.blocked,
		};
	}
	async migrate(layout: unknown, selection: unknown) {
		if (!this.state.migrated) {
			if (layout === 'Split') this.preferences.review.layout = 'Split';
			if (selection === 'none') this.preferences.review.selectAll = false;
			this.state.migrated = true;
			await this.write();
		}
		await this.pending;
		return this.current;
	}
	async setPreferences(preferences: unknown, answered = false) {
		checkPreferences(preferences);
		if (answered || preferences.automaticChecks) this.state.askedAboutUpdates = true;
		this.state.preferences = structuredClone(preferences);
		this.state.migrated = true;
		if (!preferences.restoreSession) this.state.session = null;
		await this.write();
		return this.current;
	}
	saveSession(value: unknown, current: Workspace | null) {
		if (
			!this.preferences.restoreSession ||
			!current ||
			!validSession(value) ||
			value.workspace !== current.key ||
			(value.view !== 'library' && !current.projectKeys.includes(value.project))
		)
			return;
		this.state.session = {...value};
		return this.write();
	}
	frameChanged(frame: Frame) {
		if (!validFrame(frame)) return;
		this.state.frame = {...frame};
		return this.write();
	}
	// A crash leaves only the operation name. An editable draft, if any, is
	// protected separately and neither record supplies selections or approvals.
	get interrupted() {
		return this.state.interrupted;
	}
	begin(command: Command) {
		if (!mutating.includes(command)) return this.pending;
		this.state.interrupted = command;
		return this.write();
	}
	acknowledge() {
		if (!this.state.interrupted) return this.pending;
		delete this.state.interrupted;
		return this.write();
	}
	note(action: Action, result: Diagnostic['result'], reason?: FailureReason) {
		const entry = {at: Date.now(), action, result, ...(reason && {reason})};
		if (!diagnostic(entry)) return;
		if (action === this.state.interrupted) delete this.state.interrupted;
		this.state.log = [...this.state.log.slice(1 - maxEvents), entry];
		return this.write();
	}
	async reset() {
		if (this.blocked === 'unreadable') this.blocked = undefined;
		this.state = {...this.state, preferences: defaults(), session: null, migrated: true};
		await this.note('resetPreferences', 'completed');
		return this.current;
	}
	clearLog() {
		this.state.log = [];
		return this.write();
	}
	async flush() {
		// A final resize or draft can arrive while shutdown awaits an earlier save.
		let last;
		do {
			last = this.pending;
			await last;
		} while (last !== this.pending);
	}
	// Serialize the confirmation with preference writes, including late resize
	// events during shutdown. Removing a profile never means deleting its folder.
	remove(confirm: () => Promise<boolean>) {
		const removing = this.pending.then(async () => {
			try {
				if (this.blocked || this.warning || this.removed) throw new Error();
				if (!(await this.checkFile('remove'))) return false;
				if (!(await confirm())) return false;
				await this.checkFile('remove');
				await unlink(this.file);
				this.removed = true;
				this.draftOnDisk = false;
				return true;
			} catch {
				throw new Error(
					'Local app data was preserved. Check the desktop preferences file and its permissions, then reopen Repo Lib.',
				);
			}
		});
		this.pending = removing.then(
			() => {},
			() => {},
		);
		return removing;
	}
	private write() {
		// Coalesce until the snapshot. Changes during replacement queue one
		// more write behind it, in the same sequence as removal confirmations.
		if (this.blocked || this.removed || this.scheduled) return this.pending;
		this.scheduled = true;
		this.pending = this.pending.then(async () => {
			this.scheduled = false;
			if (this.removed) return;
			try {
				const hasDraft = !!this.state.encryptedDraft;
				const data = JSON.stringify({...this.state, ...storedSettings(this.preferences)});
				if (Buffer.byteLength(data) > 4 * 1024 * 1024) throw new Error();
				await this.checkFile();
				let staged: FileState | undefined;
				await replaceFileAtomic(this.file, async temp => {
					await writeFile(temp, data, {mode: 0o600, flag: 'wx'});
					staged = await nativeFileStat(temp);
					await this.checkFile();
				});
				// A rename can change ctime. Never adopt an unrelated replacement
				// as the file we may subsequently update or delete.
				const saved = await nativeFileStat(this.file);
				if (
					!staged ||
					!saved.isFile() ||
					saved.nlink !== 1n ||
					!sameFileState({...staged, ctimeNs: saved.ctimeNs}, saved)
				)
					throw new Error('Desktop file changed.');
				this.known = saved;
				this.draftOnDisk = hasDraft;
				this.warning = '';
			} catch (error) {
				this.warning = error instanceof Error && error.message === conflict ? conflict : unavailable;
			}
		});
		return this.pending;
	}
}
