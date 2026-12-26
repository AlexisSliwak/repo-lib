import {createHash} from 'node:crypto';
import {lstat, readFile, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {replaceFileAtomic} from '../src/core/atomic-file.js';
import {payloadPathIdentity} from '../src/core/path-policy.js';
import {getConfigPath, type ProjectProfile, type ConfigPathOptions} from '../src/core/config.js';
import {assertSafePath, fileState, sameFileState, type FileState} from '../src/core/filesystem.js';
import type {InstallReceipt} from './installer.js';
import {isReleaseVersion} from './releases.js';
import {commands, failureReasons, type FailureReason, type Workspace, type Outcome} from './contracts.js';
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

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function workspaceWithKeys(
	{libraryRoot, worktreeRoot, projects}: Pick<Workspace, 'libraryRoot' | 'worktreeRoot' | 'projects'>,
	usesProfiles = false,
	profiles: readonly ProjectProfile[] = [],
): Workspace {
	const active = new Map(profiles.filter(p => p.active).map(p => [payloadPathIdentity(p.project), p.name]));
	const key = hash(libraryRoot, worktreeRoot);
	return {
		libraryRoot,
		worktreeRoot,
		projects,
		key,
		usesProfiles,
		activeProfiles: projects.map(id => active.get(payloadPathIdentity(id)) ?? 'Shared'),
		projectKeys: projects.map(project => hash(key, project)),
	};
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
	return {version: value.version, stamp: value.stamp, directory: value.directory};
}

interface Stored {
	version: 1;
	preferences: DesktopState['preferences'];
	frame: Frame | null;
	session: SavedSession | null;
	log: Diagnostic[];
	migrated: boolean;
	askedAboutUpdates: boolean;
	pendingInstall: InstallReceipt | null;
	encryptedDraft: string | null;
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
const unavailable =
	'Changes apply to this window only. Check free space and permissions in the app data folder, then try again.';
const conflict =
	'REPO_LIB_CONFIG points to the preferences file. Choose a separate configuration path and reopen Repo Lib. Your file has been preserved.';
const unreadable =
	'Saved preferences could not be read. Defaults apply for now. Restore defaults to replace the damaged preferences file.';

export class DesktopStore {
	private state = initial();
	private warning = '';
	private blocked = false;
	private pending = Promise.resolve();
	private file: string;
	private known: FileState | null | undefined;
	private removed = false;
	constructor(
		private readonly root: string,
		private readonly options: ConfigPathOptions = {},
	) {
		this.file = path.join(root, 'repo-lib-desktop.json');
	}
	private async checkFile() {
		// An explicit REPO_LIB_CONFIG can point anywhere, including our JSON.
		if (path.resolve(this.file).toLowerCase() === getConfigPath(this.options).toLowerCase()) throw new Error(conflict);
		await assertSafePath(this.root, this.file);
		const current = await fileState(this.file, 'destination');
		if (this.known !== undefined && !sameFileState(this.known, current)) throw new Error('Desktop file changed.');
		if (current && (await lstat(this.file)).nlink !== 1) throw new Error('Shared desktop file.');
		return current;
	}
	async load() {
		try {
			this.known = await this.checkFile();
			if (!this.known) return;
			if (this.known.size > 4n * 1024n * 1024n) throw new Error();
			const data: unknown = JSON.parse(await readFile(this.file, 'utf8'));
			if (!record(data) || data.version !== 1 || typeof data.migrated !== 'boolean') throw new Error();
			const preferences = loadSettings(data.preferences, data.navigation, data.updates);
			this.state = {
				version: 1,
				preferences,
				frame: validFrame(data.frame) ? data.frame : null,
				session: preferences.restoreSession && validSession(data.session) ? data.session : null,
				log: Array.isArray(data.log) ? data.log.filter(diagnostic).slice(-maxEvents) : [],
				migrated: data.migrated,
				askedAboutUpdates: data.askedAboutUpdates === true || preferences.automaticChecks,
				pendingInstall: installReceipt(data.pendingInstall),
				encryptedDraft:
					typeof data.encryptedDraft === 'string' && data.encryptedDraft.length <= 512 * 1024
						? data.encryptedDraft
						: null,
			};
		} catch (error) {
			this.warning = error instanceof Error && error.message === conflict ? conflict : unreadable;
			this.blocked = true;
		}
	}
	// Before setup there are no workspace roots to identify a draft.
	get setupKey() {
		return hash('setup', getConfigPath(this.options));
	}
	get encryptedDraft() {
		return this.state.encryptedDraft;
	}
	saveDraft(value: string | null) {
		if (this.state.encryptedDraft === value) return this.pending;
		this.state.encryptedDraft = value;
		return this.write();
	}
	get pendingInstall() {
		return this.state.pendingInstall;
	}
	rememberInstallation(receipt: InstallReceipt | null) {
		this.state.pendingInstall = installReceipt(receipt);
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
		this.state.session = value;
		return this.write();
	}
	frameChanged(frame: Frame) {
		if (!validFrame(frame)) return;
		this.state.frame = frame;
		return this.write();
	}
	note(action: Action, result: Diagnostic['result'], reason?: FailureReason) {
		const entry = {at: Date.now(), action, result, ...(reason && {reason})};
		if (!diagnostic(entry)) return;
		this.state.log = [...this.state.log.slice(1 - maxEvents), entry];
		return this.write();
	}
	async reset() {
		this.blocked = false;
		this.state = {
			...initial(),
			migrated: true,
			askedAboutUpdates: this.state.askedAboutUpdates,
			pendingInstall: this.state.pendingInstall,
			encryptedDraft: this.state.encryptedDraft,
			log: this.state.log,
			frame: this.frame,
		};
		await this.note('resetPreferences', 'completed');
		return this.current;
	}
	clearLog() {
		this.state.log = [];
		return this.write();
	}
	flush() {
		return this.pending;
	}
	// Serialize the confirmation with preference writes, including late resize
	// events during shutdown. Removing a profile never means deleting its folder.
	remove(confirm: () => Promise<boolean>) {
		const removing = this.pending.then(async () => {
			try {
				if (this.blocked || this.warning || this.removed) throw new Error();
				if (!this.known || !(await this.checkFile())) return false;
				if (!(await confirm())) return false;
				await this.checkFile();
				await unlink(this.file);
				this.removed = true;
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
		if (this.blocked) return this.pending;
		this.pending = this.pending.then(async () => {
			if (this.removed) return;
			try {
				await this.checkFile();
				const data = JSON.stringify({...this.state, ...storedSettings(this.preferences)});
				if (Buffer.byteLength(data) > 4 * 1024 * 1024) throw new Error();
				await replaceFileAtomic(this.file, async temp => {
					await writeFile(temp, data, {mode: 0o600, flag: 'wx'});
					await this.checkFile();
				});
				this.known = await fileState(this.file, 'destination');
				this.warning = '';
			} catch (error) {
				this.warning = error instanceof Error && error.message === conflict ? conflict : unavailable;
			}
		});
		return this.pending;
	}
}
