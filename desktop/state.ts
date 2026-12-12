import {createHash} from 'node:crypto';
import {lstat, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {replaceFileAtomic} from '../src/core/atomic-file.js';
import {payloadPathIdentity} from '../src/core/path-policy.js';
import {getConfigPath, type ProjectProfile, type ConfigPathOptions} from '../src/core/config.js';
import {assertSafePath, getPathType} from '../src/core/filesystem.js';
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
	shortcuts: {quick, ...shortcuts},
	...preferences
}: DesktopState['preferences']) {
	return {preferences: {...preferences, shortcuts}, navigation: {theme, pinned, quick}};
}

function loadSettings(value: unknown, navigation: unknown) {
	if (!record(value) || !record(value.shortcuts)) throw new Error('Invalid desktop preferences.');
	if (navigation !== undefined && !record(navigation)) throw new Error('Invalid navigation preferences.');
	const used = new Set(Object.values(value.shortcuts));
	// Users of the previous build could already have assigned Ctrl/Cmd+K.
	const fallback = ['K', 'P', 'L', 'B', 'E']
		.flatMap(key => ['Mod+' + key, 'Mod+Shift+' + key])
		.find(binding => !used.has(binding));
	const extra = navigation ?? {theme: 'Dark', pinned: [], quick: fallback};
	const settings = {
		...value,
		theme: extra.theme,
		pinned: extra.pinned,
		shortcuts: {...value.shortcuts, quick: extra.quick},
	};
	checkPreferences(settings);
	return settings;
}

interface Stored {
	version: 1;
	preferences: DesktopState['preferences'];
	frame: Frame | null;
	session: SavedSession | null;
	log: Diagnostic[];
	migrated: boolean;
}
const initial = (): Stored => ({
	version: 1,
	preferences: defaults(),
	frame: null,
	session: null,
	log: [],
	migrated: false,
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
	}
	async load() {
		try {
			await this.checkFile();
			if ((await getPathType(this.file)) === 'missing') return;
			const stat = await lstat(this.file);
			if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error();
			const data: unknown = JSON.parse(await readFile(this.file, 'utf8'));
			if (!record(data) || data.version !== 1 || typeof data.migrated !== 'boolean') throw new Error();
			const preferences = loadSettings(data.preferences, data.navigation);
			this.state = {
				version: 1,
				preferences,
				frame: validFrame(data.frame) ? data.frame : null,
				session: preferences.restoreSession && validSession(data.session) ? data.session : null,
				log: Array.isArray(data.log) ? data.log.filter(diagnostic).slice(-maxEvents) : [],
				migrated: data.migrated,
			};
		} catch (error) {
			this.warning = error instanceof Error && error.message === conflict ? conflict : unreadable;
			this.blocked = true;
		}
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
	async setPreferences(preferences: unknown) {
		checkPreferences(preferences);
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
		this.state = {...initial(), migrated: true, log: this.state.log, frame: this.frame};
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
	private write() {
		if (this.blocked) return this.pending;
		this.pending = this.pending.then(async () => {
			try {
				await this.checkFile();
				const data = JSON.stringify({...this.state, ...storedSettings(this.preferences)});
				if (Buffer.byteLength(data) > 4 * 1024 * 1024) throw new Error();
				await replaceFileAtomic(this.file, async temp => {
					await writeFile(temp, data, {mode: 0o600, flag: 'wx'});
					await this.checkFile();
				});
				this.warning = '';
			} catch (error) {
				this.warning = error instanceof Error && error.message === conflict ? conflict : unavailable;
			}
		});
		return this.pending;
	}
}
