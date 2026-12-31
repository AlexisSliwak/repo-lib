import {highlights} from '../src/core/whats-new.js';
import {searchKey, searchTerms} from './catalog.js';
import {failureReasons, type Command, type FailureReason, type Workspace, type SupportPage} from './contracts.js';
import {button, errorText, group, icon, iconButton, node, searchInput, visiblePath, type Icon} from './elements.js';
import {
	checkPreferences,
	defaults,
	projectKey,
	reviewFor,
	shortcutFor,
	shortcuts,
	shortcutLabels,
	validShortcut,
	type DesktopState,
	type Preferences,
	type ReviewPreferences,
	type Shortcut,
} from './preferences.js';
import type {UpdateStatus} from './updater.js';
import {managerRows, type Choice} from './switcher.js';

const api = window.repoLib;
const sections = {
	general: 'Preferences',
	keys: 'Shortcuts',
	updates: 'Updates',
	backup: 'Backups',
	help: 'Help & logs',
};
type Section = keyof typeof sections;
const switches = ['notifications', 'automaticChecks', 'automaticDownloads', 'restoreSession', 'sidebarHidden'] as const;
type Toggle = (typeof switches)[number];
const standard = defaults();
const layoutLabel = (layout: ReviewPreferences['layout']) => (layout === 'Split' ? 'Side by side' : 'Unified');
const selectionLabel = (all: boolean) => (all ? 'All files' : 'None');
const switchLabel = (enabled: boolean) => (enabled ? 'On' : 'Off');
const projectLabel = (id: string) => (id === '.' ? 'Worktree root' : visiblePath(id));

// Index fixed controls, shortcuts and version labels only. Rendering other tabs to search
// their contents would read diagnostics, dismiss offers and expose local paths.
const destinations: [Section, string, string, string][] = [
	['general', 'appearance', 'Appearance', 'theme light dark system'],
	['general', 'project-layout', 'Project layout', 'library grid list cards view'],
	['general', 'sidebarHidden', 'Hide the sidebar', 'show collapse expand navigation sidebar'],
	['general', 'review-scope', 'Review preferences for a project', 'all projects customized overrides inherit defaults'],
	['general', 'review-project-filter', 'Find project overrides', 'review search customized projects global defaults'],
	['general', 'review-layout', 'Diff layout', 'review comparison unified side by side split project overrides'],
	['general', 'review-selection', 'Initial selection', 'review checked files select all none project overrides'],
	['general', 'restoreSession', 'Resume the last view', 'startup session open last project library page'],
	[
		'general',
		'workspace-locations',
		'Workspace details',
		'manage workspaces library worktree folders locations paths registered projects',
	],
	['general', 'preference-reset', 'Restore default preferences', 'reset pins shortcuts overrides'],
	['keys', 'find-by-key', 'Find by key', 'identify shortcut keyboard press assigned binding'],
	['updates', 'update-channel', 'Update channel', 'stable nightly release'],
	[
		'updates',
		'release-check',
		'Check for updates',
		'manual installers checksum portable restart release github check now retry',
	],
	['updates', 'releases-page', 'GitHub releases', 'browser external installers repository'],
	[
		'updates',
		'automaticChecks',
		'Check automatically',
		'background automatic checks startup consent github permissions',
	],
	['updates', 'automaticDownloads', 'Download portable updates automatically', 'background automatic downloads'],
	['updates', 'notifications', 'Show update notices', 'alerts notifications'],
	['backup', 'backup-export', 'Export backup', 'save workspace encrypted vault'],
	['backup', 'backup-import', 'Import backup', 'restore workspace'],
	['backup', 'backup-recover', 'Recover encrypted backup', 'restore workspace vault'],
	['help', 'support-links', 'Help & feedback', 'report bug github issue guide suggest improvement'],
	['help', 'diagnostic-log', 'Local diagnostics', 'failures errors troubleshoot copy clear log'],
	['help', 'diagnostic-filter', 'Filter diagnostic events', 'find search logs recovery needs attention'],
	['help', 'app-data', 'Local app data', 'uninstall remove delete settings'],
];

const recoveryTips: Record<FailureReason, string> = {
	'network or ref': 'Check the connection, restore address and branch in Repository settings.',
	authentication: 'Check that Git can sign in. Keep credentials out of repository addresses.',
	git: 'Check the repository and the operation details in Session activity.',
	'git conflict': 'Resolve Git conflicts and finish any pending Git operations before retrying.',
	diverged: 'Review local and upstream commits in Git before trying Restore again.',
	'disk full': 'Free some space and check for completed changes before retrying.',
	permissions: 'Check folder permissions and close apps using the files.',
	'missing Git': 'Install Git, make sure it is on PATH and reopen Repo Lib.',
	'partial output': 'Check the operation details for unfinished files or folders. Keep any private copies secure.',
};

export function bindingFor(event: KeyboardEvent, mac: boolean) {
	if (event.isComposing || event.altKey || event.getModifierState('AltGraph')) return;
	if (event.key === '/' && !event.shiftKey && !event.ctrlKey && !event.metaKey) return '/';
	if (!event.key || (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)) return;
	// Shift changes the reported character on number keys (for example, 1 to !).
	const digit = /^Digit([0-9])$/u.exec(event.code)?.[1];
	const key = event.code === 'Comma' ? ',' : (digit ?? event.key.toUpperCase());
	if (!/^[A-Z0-9,]$/u.test(key)) return;
	return 'Mod+' + (event.shiftKey ? 'Shift+' : '') + key;
}

function plainKey(event: KeyboardEvent) {
	return !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function control(label: string, description: string, action: HTMLElement, extra?: HTMLElement) {
	const name = node('label', '', label);
	const copy = group('setting-copy', name);
	if (action.id) name.htmlFor = action.id;
	if (description) {
		const help = node('p', 'muted', description);
		if (action.id) {
			help.id = action.id + '-help';
			action.setAttribute('aria-describedby', help.id);
		}
		copy.append(help);
	}
	return group('setting', copy, extra ? group('tool-actions', action, extra) : action);
}

function destination(id: string, el: HTMLElement) {
	el.id = id;
	el.tabIndex = -1;
	return el;
}
function select(id: string, value: string, choices: (string | [string, string])[], change: (value: string) => void) {
	const el = node('select');
	el.id = id;
	for (const choice of choices) {
		const [key, label] = typeof choice === 'string' ? [choice, choice] : choice;
		const option = node('option', '', label);
		option.value = key;
		el.append(option);
	}
	el.value = value;
	el.onchange = () => change(el.value);
	return el;
}
function badge(text: string) {
	return node('span', 'scope personal', text);
}
function title(label: string, glyph: Icon) {
	return group('settings-title', icon(glyph), node('h2', '', label));
}

export class Settings {
	state: DesktopState = {preferences: defaults(), session: null, warning: '', mac: false, askForUpdates: false};
	private section: Section = 'general';
	private target = '';
	private status: UpdateStatus = {phase: 'idle', channel: 'Stable', notify: false};
	private revision = 0;
	private running: 'Stable' | 'Nightly';
	private workspace: Workspace | null = null;
	private setup: HTMLElement | undefined;
	private host: HTMLElement | undefined;
	private saveStatus = node('p', 'preference-status');
	private refreshControls: (() => void)[] = [];
	private searchBox: {clear: () => void; refresh: () => void} | undefined;
	private readonly offeredNotes = new WeakMap<HTMLDetailsElement, string>();
	constructor(
		private readonly version: string,
		private readonly launch: (command: Command, request?: {action: 'info' | 'verify' | 'recover'}) => void,
		private readonly open: () => void,
		private readonly changed: () => void,
	) {
		this.running = version.includes('-nightly-') ? 'Nightly' : 'Stable';
	}
	async start() {
		let layout = null,
			selection = null;
		try {
			layout = localStorage.getItem('review-layout');
			selection = localStorage.getItem('review-selection');
		} catch {
			/* A disabled browser store cannot supply legacy preferences. */
		}
		try {
			this.state = await api.settings(layout, selection);
			if (!this.state.warning && (layout !== null || selection !== null)) {
				try {
					localStorage.removeItem('review-layout');
					localStorage.removeItem('review-selection');
				} catch {
					/* An inaccessible legacy store cannot override the migrated settings. */
				}
			}
			for (const allowed of [false, true]) {
				const button = document.getElementById(allowed ? 'allow-checks' : 'decline-checks')!;
				button.onclick = async () => {
					const consent = document.getElementById('update-consent')!;
					if (consent.hidden) return;
					consent.hidden = true;
					const ok = await this.save(next => {
						next.automaticChecks = allowed;
					}, true);
					if (!ok) this.updateNotice();
				};
			}
			for (const id of ['ready-update', 'review-update']) {
				document.getElementById(id)!.onclick = () => {
					this.go('updates');
					this.open();
					this.focusSetting(id === 'ready-update' ? 'pending-install' : 'release-check');
				};
			}
			document.getElementById('dismiss-update')!.onclick = () => void api.dismissUpdate();
			let received = false;
			api.onUpdate(value => {
				received = true;
				const previous = this.status;
				this.status = value;
				this.updateNotice();
				if (
					previous.channel === value.channel &&
					previous.version === value.version &&
					previous.phase === value.phase &&
					previous.refreshing === value.refreshing &&
					previous.installed === value.installed &&
					previous.installedBlocked === value.installedBlocked &&
					previous.workspaceFormat === value.workspaceFormat &&
					previous.vaultFormat === value.vaultFormat &&
					previous.projectFormat === value.projectFormat &&
					previous.checkedAt === value.checkedAt &&
					previous.message === value.message &&
					previous.cleanupWarning === value.cleanupWarning
				)
					this.downloadStatus(value);
				else {
					this.updateResult();
					this.searchBox?.refresh();
				}
			});
			const initial = await api.updateStatus();
			if (!received) this.status = initial;
		} catch {
			this.state.warning = 'Preferences are unavailable. Reopen Repo Lib to try again.';
		}
		this.updateNotice();
	}
	async pin(project: string) {
		return this.save(next => {
			if (next.pinned.includes(project)) next.pinned = next.pinned.filter(key => key !== project);
			else next.pinned.push(project);
		});
	}
	layout(layout: Partial<Pick<Preferences, 'projectLayout' | 'sidebarHidden'>>) {
		return this.save(next => Object.assign(next, layout));
	}
	private updateNotice() {
		const warning = document.getElementById('preferences-warning')!;
		warning.hidden = !this.state.warning;
		if (warning.textContent !== this.state.warning) warning.textContent = this.state.warning;
		const consent = document.getElementById('update-consent')!;
		consent.hidden = !this.state.askForUpdates;
		const channel = document.getElementById('consent-channel')!;
		if (channel.textContent !== this.preferences.channel) channel.textContent = this.preferences.channel;
		document.getElementById('ready-update')!.hidden = !this.status.installed || !!this.status.installedBlocked;
		const notice = document.getElementById('update-notice')!;
		notice.hidden =
			!this.status.notify || !this.preferences.notifications || this.status.channel !== this.preferences.channel;
		const label = document.getElementById('update-label')!;
		const text = notice.hidden ? '' : `Repo Lib ${this.status.channel} ${this.status.version} available`;
		if (label.textContent !== text) label.textContent = text;
		if (this.section === 'updates' && this.host?.isConnected && this.status.notify) void api.dismissUpdate();
	}
	get preferences() {
		return this.state.preferences;
	}
	keyLabel(action: Shortcut) {
		return this.bindingLabel(this.preferences.shortcuts[action]);
	}
	private bindingLabel(binding: string) {
		return binding.replace('Mod', this.state.mac ? '⌘' : 'Ctrl').replaceAll('+', ' + ');
	}
	private say(message: string, error = false) {
		this.saveStatus.textContent = message;
		this.saveStatus.className = 'preference-status ' + (error ? 'save-error' : '');
	}
	private async save(change: (next: Preferences) => void, answered = false) {
		const next = structuredClone(this.preferences);
		change(next);
		try {
			checkPreferences(next);
		} catch (error) {
			this.say(errorText(error), true);
			return false;
		}
		const previous = this.preferences;
		this.state.preferences = next;
		const revision = ++this.revision;
		this.say('Saving…');
		try {
			const state = await api.savePreferences(next, answered);
			if (revision === this.revision) {
				this.state = state;
				this.changed();
				if (this.host?.isConnected) for (const refresh of this.refreshControls) refresh();
				this.say(state.warning || 'Saved on this device', !!state.warning);
				this.updateNotice();
			}
			return true;
		} catch (error) {
			if (revision === this.revision) {
				this.state.preferences = previous;
				this.changed();
				if (this.host?.isConnected) {
					const focus = this.host.contains(document.activeElement) ? document.activeElement?.id : undefined;
					this.draw();
					if (focus) document.getElementById(focus)?.focus({preventScroll: true});
				}
				this.say(errorText(error), true);
			}
			return false;
		}
	}
	private action(label: string, run: () => Promise<void>, cls = 'small', glyph?: Icon) {
		return button(
			label,
			async () => {
				try {
					await run();
				} catch (error) {
					this.say(errorText(error), true);
				}
			},
			cls,
			glyph,
		);
	}
	private preference(
		label: string,
		help: string,
		input: HTMLInputElement | HTMLSelectElement,
		initial: boolean | string,
	) {
		const row = control(label, help, input);
		const value =
			typeof initial === 'boolean'
				? switchLabel(initial)
				: Array.from(input.querySelectorAll('option')).find(option => option.value === initial)!.text;
		const reset = button(
			initial === '' ? 'Use global ' + value.replace('Default', 'default') : 'Reset to ' + value,
			() => {
				input.focus({preventScroll: true});
				if (input instanceof HTMLInputElement) input.checked = initial === true;
				else input.value = String(initial);
				input.dispatchEvent(new Event('change'));
			},
			'small link reset-setting',
		);
		reset.setAttribute('aria-label', 'Reset ' + label + ' to ' + value);
		reset.setAttribute('aria-describedby', input.id + '-help');
		reset.id = 'reset-' + input.id;
		row.querySelector('.setting-copy')!.append(reset);
		const refresh = () => {
			reset.hidden = (input instanceof HTMLInputElement ? input.checked : input.value) === initial;
		};
		refresh();
		this.refreshControls.push(refresh);
		return row;
	}
	private toggle(id: Toggle, label: string, help: string) {
		const input = node('input', 'switch');
		input.type = 'checkbox';
		input.id = id;
		input.setAttribute('role', 'switch');
		input.checked = this.preferences[id];
		input.onchange = () =>
			void this.save(next => {
				next[id] = input.checked;
			});
		// Startup consent and the toolbar can also change these switches.
		this.refreshControls.push(() => {
			input.checked = this.preferences[id];
		});
		const row = this.preference(label, help, input, standard[id]);
		if (id === 'automaticDownloads') {
			const paused = node(
				'p',
				'download-paused',
				'Automatic downloads are paused until you turn on Check automatically.',
			);
			paused.id = 'downloads-paused';
			const updatePaused = () => {
				paused.hidden = !this.preferences.automaticDownloads || this.preferences.automaticChecks;
				input.setAttribute('aria-describedby', input.id + '-help' + (paused.hidden ? '' : ' ' + paused.id));
			};
			updatePaused();
			this.refreshControls.push(updatePaused);
			row.querySelector('.setting-copy')!.append(paused);
		}
		return row;
	}
	get position() {
		return {section: this.section, project: this.target};
	}
	get backupsOpen() {
		return this.section === 'backup';
	}
	go(section: Section, project = '') {
		this.section = section;
		this.target = project;
	}
	forgetWorkspace() {
		// The detached settings page can still contain project names and form text.
		this.host?.replaceChildren();
		this.host = undefined;
		this.refreshControls = [];
		this.searchBox = undefined;
		this.setup = undefined;
		this.workspace = null;
		this.target = '';
	}
	find() {
		const field = this.host?.querySelector<HTMLInputElement>('#find-setting');
		field?.focus();
		field?.select();
	}
	private focusSetting(id: string) {
		if (id === 'backup-recover' && this.workspace?.vault) id = 'backup-import';
		const target =
			this.host?.querySelector<HTMLElement>('#' + id) ??
			this.host?.querySelector<HTMLElement>(this.section === 'updates' ? '#release-check' : '#review-layout');
		const details = target?.closest('details');
		if (details) details.open = true;
		target?.focus({preventScroll: true});
		(target?.closest('.setting') ?? target)?.scrollIntoView({block: 'center'});
	}
	private modified(project: string) {
		const changed = new Map<string, string>();
		const prefs = this.preferences;
		if (prefs.theme !== standard.theme) changed.set('appearance', prefs.theme);
		if (prefs.projectLayout !== standard.projectLayout)
			changed.set('project-layout', prefs.projectLayout === 'list' ? 'List' : 'Grid');
		if (prefs.channel !== standard.channel) changed.set('update-channel', prefs.channel);
		for (const id of switches) if (prefs[id] !== standard[id]) changed.set(id, switchLabel(prefs[id]));
		const current = projectKey(this.workspace, project);
		const review = current ? prefs.overrides[current] : prefs.review;
		// Explicit project overrides count even when they happen to match today's global defaults.
		if (review?.layout !== undefined && (current || review.layout !== standard.review.layout))
			changed.set('review-layout', layoutLabel(review.layout));
		if (review?.selectAll !== undefined && (current || review.selectAll !== standard.review.selectAll))
			changed.set('review-selection', selectionLabel(review.selectAll));
		for (const action of shortcuts)
			if (prefs.shortcuts[action] !== standard.shortcuts[action]) changed.set('key-' + action, this.keyLabel(action));
		return changed;
	}
	search(term: string, changedOnly = false, workspace = this.workspace): Choice[] {
		const normalize = (text: string) =>
			text
				.toLowerCase()
				.replace(/['’]/gu, '')
				.replace(/\bcontrol\b/gu, 'ctrl')
				.replace(/\b(?:command|cmd)\b/gu, '⌘')
				.replace(/⌘(?=[a-z0-9,])/gu, '⌘+')
				.replace(/\s*\+\s*/gu, '+');
		const words = normalize(term.trim()).split(/\s+/u).filter(Boolean);
		const project = this.host?.isConnected ? this.target : '';
		const modified = this.modified(project);
		const {version, channel, phase, installed} = this.status;
		const choices: Choice[] = [];
		const add = (section: Section, id: string, label: string, keywords: string, hint = sections[section]) => {
			const value = modified.get(id);
			if (changedOnly && !value) return;
			if (value) {
				keywords += ' changed customized modified reset default';
				if (section !== 'keys') hint = sections[section] + ' · ' + value;
			}
			const text = normalize([label, keywords, hint].join(' '));
			if (!words.every(word => text.includes(word))) return;
			choices.push({
				label,
				hint,
				glyph: section === 'keys' ? 'keys' : 'settings',
				run: () => {
					if (this.host?.isConnected && section === this.section) this.searchBox?.clear();
					else {
						this.go(section);
						this.open();
					}
					// A focused search result can outlive a background check.
					const stale =
						(id === 'offered-notes' && version !== this.status.version) ||
						(id === 'pending-install' && installed !== this.status.installed);
					this.focusSetting(stale ? 'release-check' : id);
				},
			});
		};
		for (const entry of destinations) {
			if ((entry[1] === 'review-scope' || entry[1] === 'review-project-filter') && !workspace?.projects.length)
				continue;
			add(...entry);
		}
		if (workspace?.vault && !workspace.locked)
			add('backup', 'backup-verify', 'Verify saved files', 'check encrypted workspace library vault');
		const notes = (version: string, channel: string, offer: boolean) =>
			add(
				'updates',
				offer ? 'offered-notes' : 'running-notes',
				'What’s New · ' + version,
				'release notes changelog changes version build ' +
					(offer ? 'offered available' : 'running current installed offline'),
				'Updates · ' + (offer ? 'Offered ' : 'Running ') + channel,
			);
		notes(this.version, this.running, false);
		if (channel === this.preferences.channel) {
			if (phase === 'available' && version) notes(version, channel, true);
			if (installed)
				add(
					'updates',
					'pending-install',
					'Installed update · ' + installed,
					'pending restart later reminder show in folder',
				);
		}
		// Once a key has been reassigned, its default and current owners can differ.
		const original = words.includes('default');
		const bindings = original ? standard.shortcuts : this.preferences.shortcuts;
		for (const action of shortcuts) {
			const alias = action === 'find' && bindings.find === standard.shortcuts.find ? ' /' : '';
			add(
				'keys',
				'key-' + action,
				shortcutLabels[action],
				'keyboard rebind' + alias,
				'Shortcuts · ' + (original ? 'Default ' : '') + this.bindingLabel(bindings[action]),
			);
		}
		return choices;
	}
	private finder(bar: HTMLElement) {
		const input = searchInput('Find a setting');
		input.id = 'find-setting';
		input.setAttribute('aria-controls', 'setting-matches');
		let changedOnly = false;
		const filter = button(
			'Changed',
			() => {
				changedOnly = !changedOnly;
				draw();
				input.focus();
			},
			'small setting-filter',
		);
		filter.id = 'changed-settings';
		filter.title = 'Show customized preferences and shortcuts for the selected review scope';
		filter.setAttribute('aria-label', 'Show changed settings');
		filter.setAttribute('aria-controls', 'setting-matches');
		bar.append(group('tool-actions setting-finder', group('setting-search', icon('search'), input), filter));
		const results = group('setting-matches');
		results.id = 'setting-matches';
		results.hidden = true;
		const count = node('p', 'muted');
		count.setAttribute('role', 'status');
		const draw = () => {
			filter.setAttribute('aria-pressed', String(changedOnly));
			filter.classList.toggle('primary', changedOnly);
			results.hidden = !changedOnly && !input.value.trim();
			if (results.hidden) return results.replaceChildren();
			const matches = this.search(input.value, changedOnly);
			count.textContent = matches.length
				? `${matches.length} ${matches.length === 1 ? 'setting' : 'settings'} · Enter opens the first match`
				: changedOnly
					? 'No changed settings match. Turn off Changed to search all settings.'
					: 'No matching settings. Try “theme”, “shortcuts” or “downloads”.';
			if (changedOnly)
				count.textContent += this.target
					? ' · Review settings for the selected project'
					: ' · All projects’ review defaults';
			results.replaceChildren(count);
			for (const match of matches) {
				const el = button(match.label, match.run, 'setting-match', match.glyph);
				el.append(node('span', 'muted', match.hint));
				results.append(el);
			}
			results.scrollTop = 0;
		};
		const clear = () => {
			input.value = '';
			changedOnly = false;
			draw();
		};
		const refresh = () => {
			input.title = 'Find a setting · ' + this.keyLabel('find');
			if (input.isConnected && !results.hidden && !results.contains(document.activeElement)) draw();
		};
		this.searchBox = {clear, refresh};
		this.refreshControls.push(refresh);
		refresh();
		draw();
		input.oninput = draw;
		const navigate = (event: KeyboardEvent) => {
			if (results.hidden || !plainKey(event)) return;
			if (event.key === 'Escape') {
				event.preventDefault();
				clear();
				input.focus();
			} else if (event.key === 'Enter' && event.target !== filter) {
				event.preventDefault();
				if (!event.repeat) {
					if (event.target instanceof HTMLButtonElement) event.target.click();
					else results.querySelector('button')?.click();
				}
			} else if ((event.key === 'Home' || event.key === 'End') && event.target instanceof HTMLButtonElement) {
				event.preventDefault();
				results.querySelector<HTMLButtonElement>(event.key === 'Home' ? 'button' : 'button:last-child')?.focus();
			} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				const items = [input, ...results.querySelectorAll('button')];
				const index = event.target === filter ? 0 : items.findIndex(el => el === event.target);
				event.preventDefault();
				items[(index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus();
			}
		};
		input.onkeydown = filter.onkeydown = results.onkeydown = navigate;
		return results;
	}
	render(workspace: Workspace | null, setup?: HTMLElement) {
		this.workspace = workspace;
		this.setup = setup;
		this.host = group('desktop-settings');
		this.draw();
		return this.host;
	}
	private draw() {
		if (!this.host) return;
		this.refreshControls = [];
		const bar = group('settings-tabs');
		bar.setAttribute('role', 'group');
		bar.setAttribute('aria-label', 'Settings sections');
		bar.setAttribute('aria-description', 'Use Left and Right to browse headings. Press Enter to open a section.');
		for (const id of Object.keys(sections) as Section[]) {
			const tab = button(
				sections[id],
				() => {
					if (id !== this.section) {
						this.go(id);
						this.open();
					}
					this.host
						?.querySelector<HTMLButtonElement>('.settings-tab[aria-pressed="true"]')
						?.focus({preventScroll: true});
				},
				'settings-tab',
			);
			tab.setAttribute('aria-pressed', String(id === this.section));
			bar.append(tab);
		}
		// Moving between headings must not load diagnostics or dismiss an update.
		bar.onkeydown = event => {
			if (!plainKey(event) || !(event.target instanceof HTMLButtonElement) || !event.target.matches('.settings-tab'))
				return;
			const tabs = Array.from(bar.querySelectorAll<HTMLButtonElement>('.settings-tab'));
			const index = tabs.indexOf(event.target);
			let next: number;
			if (event.key === 'Home') next = 0;
			else if (event.key === 'End') next = tabs.length - 1;
			else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
			else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
			else return;
			event.preventDefault();
			tabs[next]?.focus();
		};
		this.saveStatus = node('p', 'preference-status');
		this.saveStatus.setAttribute('role', 'status');
		this.host.replaceChildren(bar, this.finder(bar), this.saveStatus);
		this.say(this.state.warning, !!this.state.warning);
		this[this.section](this.host);
	}
	private reviewProjects(workspace: Workspace, scope: HTMLSelectElement) {
		const details = node('details', 'review-projects');
		details.id = 'review-projects';
		const summary = node('summary');
		const input = searchInput('Find a project', 'Find a project by name or path');
		input.id = 'review-project-filter';
		const results = group('setting-matches');
		results.id = 'review-project-matches';
		const count = node('p', 'muted');
		count.setAttribute('role', 'status');
		let customized = false;
		const filter = button(
			'Customized',
			() => {
				customized = !customized;
				draw();
				input.focus();
			},
			'small',
		);
		filter.setAttribute('aria-label', 'Show customized projects');
		for (const el of [filter, input]) el.setAttribute('aria-controls', results.id);
		// Keep project names local to this view. Filtering must never change the editable scope.
		const index = () =>
			workspace.projects.map((id, i) => ({id, key: workspace.projectKeys[i]!, name: searchKey(projectLabel(id))}));
		let projects: ReturnType<typeof index> | undefined;
		const draw = () => {
			const prefs = this.preferences;
			const terms = searchTerms(input.value);
			const matches = (projects ??= index()).filter(
				item => (!customized || prefs.overrides[item.key]) && terms.every(term => item.name.includes(term)),
			);
			filter.setAttribute('aria-pressed', String(customized));
			count.textContent = matches.length
				? `${matches.length} of ${workspace.projects.length} projects · Enter opens the first match`
				: customized
					? 'No matching projects. Turn off Customized to search all projects.'
					: 'No matching projects. Try another name or path.';
			const {list, pager, navigate} = managerRows(
				matches,
				8,
				({id, key}) => {
					const values = reviewFor(prefs, key);
					const local = prefs.overrides[key];
					const layout = layoutLabel(values.layout) + (local?.layout === undefined ? ' (global)' : '');
					const selection = selectionLabel(values.selectAll) + (local?.selectAll === undefined ? ' (global)' : '');
					const show = button(
						'',
						() => {
							if (!show.isConnected || this.workspace !== workspace) return;
							scope.value = id;
							scope.dispatchEvent(new Event('change'));
						},
						'setting-match',
					);
					show.append(node('bdi', 'path', projectLabel(id)), node('span', 'muted', layout + ' · ' + selection));
					if (id === scope.value) show.setAttribute('aria-current', 'true');
					return group('', show);
				},
				input,
			);
			results.replaceChildren(count, list, pager);
			results.scrollTop = 0;
			input.onkeydown = event => {
				if (plainKey(event) && event.key === 'Enter') {
					event.preventDefault();
					if (!event.repeat) list.querySelector('button')?.click();
				} else navigate(event);
			};
		};
		const refresh = () => {
			const total = workspace.projectKeys.filter(key => this.preferences.overrides[key]).length;
			summary.textContent = 'Find a project · ' + total + ' customized';
			if (details.open) draw();
		};
		input.oninput = draw;
		details.ontoggle = () => {
			if (!details.isConnected || !details.open) return;
			draw();
			if (document.activeElement === summary) input.focus();
		};
		details.onkeydown = event => {
			if (!details.open || event.defaultPrevented || !plainKey(event) || event.key !== 'Escape') return;
			event.preventDefault();
			if (event.repeat) return;
			if (input.value || customized) {
				input.value = '';
				customized = false;
				draw();
				input.focus();
			} else {
				details.open = false;
				summary.focus();
			}
		};
		details.append(summary, group('tool-actions', group('setting-search', icon('search'), input), filter), results);
		return {details, refresh};
	}
	private general(host: HTMLElement) {
		const {workspace} = this;
		const current = projectKey(workspace, this.target);
		const prefs = this.preferences;
		const review = current ? (prefs.overrides[current] ?? {}) : prefs.review;
		const scopeLabel = (id: string, customized: boolean) => projectLabel(id) + (customized ? ' · Customized' : '');
		const scope = select(
			'review-scope',
			current ? this.target : '',
			[
				['', 'All projects'],
				...(workspace?.projects.map((id, index): [string, string] => [
					id,
					scopeLabel(id, !!prefs.overrides[workspace.projectKeys[index]!]),
				]) ?? []),
			],
			id => {
				this.target = id;
				this.draw();
				document.getElementById('review-scope')?.focus();
			},
		);
		scope.setAttribute('aria-label', 'Apply review preferences to');
		const finder = workspace?.projects.length ? this.reviewProjects(workspace, scope) : undefined;
		const reset = button(
			'Use global defaults',
			() => {
				if (!current) return;
				void this.save(next => {
					delete next.overrides[current];
				});
				for (const el of host.querySelectorAll<HTMLSelectElement>('#review-layout, #review-selection')) el.value = '';
				scope.focus();
				refresh();
			},
			'small reset-project-review',
		);
		const refresh = () => {
			finder?.refresh();
			if (!current) return;
			const custom = !!this.preferences.overrides[current];
			scope.selectedOptions[0]!.textContent = scopeLabel(scope.value, custom);
			reset.hidden = !custom;
		};
		refresh();
		const change = (key: keyof ReviewPreferences) => (value: string) => {
			void this.save(next => {
				const target = current ? (next.overrides[current] ??= {}) : next.review;
				if (!value && current) {
					delete target[key];
					if (!Object.keys(target).length) delete next.overrides[current];
				} else if (key === 'layout') target.layout = value === 'Split' ? 'Split' : 'Unified';
				else target.selectAll = value === 'all';
			});
			refresh();
		};
		const options = (choices: [string, string][], fallback: string): [string, string][] =>
			current ? [['', 'Default · ' + fallback], ...choices] : choices;
		const selectAll = review.selectAll === undefined ? '' : review.selectAll ? 'all' : 'none';
		host.append(
			group(
				'settings-titlebar',
				title('File review defaults', 'layers'),
				...(workspace?.projects.length ? [scope] : []),
			),
			...(finder ? [finder.details] : []),
			group(
				'panel settings-panel',
				this.preference(
					'Diff layout',
					current ? 'Choose a layout for this project.' : 'Used unless a project has an override.',
					select(
						'review-layout',
						review.layout ?? '',
						options(
							[
								['Unified', 'Unified'],
								['Split', 'Side by side'],
							],
							layoutLabel(prefs.review.layout),
						),
						change('layout'),
					),
					current ? '' : standard.review.layout,
				),
				this.preference(
					'Initial selection',
					'Choose which files start checked. Profile changes are always reviewed together.',
					select(
						'review-selection',
						selectAll,
						options(
							[
								['all', 'All files checked'],
								['none', 'Choose files individually'],
							],
							selectionLabel(prefs.review.selectAll),
						),
						change('selectAll'),
					),
					current ? '' : standard.review.selectAll ? 'all' : 'none',
				),
			),
			...(current ? [reset] : []),
			title('Display & startup', 'settings'),
			group(
				'panel settings-panel',
				this.preference(
					'Appearance',
					'Use a light or dark theme, or follow your device.',
					select('appearance', prefs.theme, ['Dark', 'Light', 'System'], value => {
						void this.save(next => {
							next.theme = value === 'System' || value === 'Light' ? value : 'Dark';
						});
					}),
					standard.theme,
				),
				this.preference(
					'Project layout',
					'Show projects as cards or as a compact list in the library.',
					select(
						'project-layout',
						prefs.projectLayout,
						[
							['grid', 'Grid'],
							['list', 'List'],
						],
						value => {
							void this.layout({projectLayout: value === 'list' ? 'list' : 'grid'});
						},
					),
					standard.projectLayout,
				),
				this.toggle('sidebarHidden', 'Hide the sidebar', 'Use the toolbar to show it again from any page.'),
				this.toggle(
					'restoreSession',
					'Resume the last view',
					'Return to your last project or library page. Turning this off clears the saved position. Searches and previews stay private.',
				),
			),
			destination('workspace-locations', title('Workspace', 'folder')),
			...(workspace
				? [
						group(
							'panel settings-panel',
							control(
								'Active workspace',
								visiblePath(workspace.name),
								button('Manage workspaces', () => this.launch('workspace'), '', 'drive'),
							),
							control('Worktree', '', node('span', 'path', visiblePath(workspace.worktreeRoot))),
							control(
								'Library',
								workspace.vault
									? `Encrypted · ${workspace.locked ? 'Locked' : 'Unlocked'}. Keep this folder private and outside Git.`
									: 'Plaintext files. Keep this folder private and outside Git.',
								node('span', 'path', visiblePath(workspace.libraryRoot)),
							),
							control(
								'Registered projects',
								'',
								node('span', 'count', workspace.locked ? 'Locked' : String(workspace.projects.length)),
							),
						),
					]
				: []),
			destination(
				'preference-reset',
				control(
					'Restore default preferences',
					'Clear pins, saved position and all project overrides. Reset appearance, layout, shortcuts and update choices on this device. Workspace files stay intact.',
					this.action('Restore defaults', async () => {
						const state = await api.resetPreferences();
						if (!state) return;
						++this.revision;
						this.state = state;
						this.changed();
						this.go('general');
						this.draw();
						this.updateNotice();
						this.say(state.warning || 'Default preferences restored.', !!state.warning);
					}),
				),
			),
		);
		if (this.setup) host.append(this.setup);
	}
	private keys(host: HTMLElement) {
		const panel = group('panel settings-panel shortcuts');
		const clearConflict = () => panel.querySelector('.shortcut-conflict')?.remove();
		const capture = (
			key: HTMLButtonElement,
			restore: () => void,
			accept: (binding: string) => void,
			slash: boolean,
		) => {
			key.onblur = restore;
			key.onkeydown = event => {
				if (!key.dataset.listening) return;
				event.stopPropagation();
				if (event.key === 'Tab') return;
				event.preventDefault();
				if (event.isComposing || event.repeat || ['Control', 'Shift', 'Meta', 'Alt'].includes(event.key)) return;
				if (event.key === 'Escape') {
					clearConflict();
					restore();
					this.say(this.state.warning, !!this.state.warning);
					return;
				}
				const binding = bindingFor(event, this.state.mac);
				if (!binding || !validShortcut(binding) || (binding === '/' && !slash)) {
					clearConflict();
					this.say('Use Ctrl or Command with a letter, digit or comma. Editing and system keys are reserved.', true);
					return;
				}
				accept(binding);
			};
		};
		const identify = button(
			'Find by key',
			() => {
				clearConflict();
				if (identify.dataset.listening) stop();
				else {
					identify.dataset.listening = 'true';
					identify.setAttribute('aria-pressed', 'true');
					identify.textContent = 'Press keys…';
					identify.focus();
				}
				this.say(this.state.warning, !!this.state.warning);
			},
			'small',
		);
		identify.id = 'find-by-key';
		identify.title = 'Press a shortcut to find its action without running or changing it. Esc cancels.';
		identify.setAttribute('aria-description', identify.title);
		const stop = () => {
			if (identify.dataset.listening) this.say(this.state.warning, !!this.state.warning);
			delete identify.dataset.listening;
			identify.setAttribute('aria-pressed', 'false');
			identify.textContent = 'Find by key';
		};
		stop();
		capture(
			identify,
			stop,
			binding => {
				const action = shortcutFor(binding, this.preferences);
				const label = this.bindingLabel(binding);
				if (!action) {
					const original = shortcutFor(binding, standard);
					const hint = original
						? shortcutLabels[original] + ' now uses ' + this.keyLabel(original) + '.'
						: 'Try another key.';
					this.say(label + ' is unassigned. ' + hint + ' Esc cancels.');
					return;
				}
				this.focusSetting('key-' + action);
				this.say(label + ' · ' + shortcutLabels[action]);
			},
			true,
		);
		host.append(
			group('settings-titlebar', title('Keyboard shortcuts', 'keys'), identify),
			node(
				'p',
				'muted help-copy',
				'Select a shortcut, then press ' +
					(this.state.mac ? 'Command' : 'Ctrl') +
					' with a letter, digit or comma. Shift is optional. Esc cancels. Project actions open their usual review.',
			),
		);
		const bindings = standard.shortcuts;
		for (const action of shortcuts) {
			const key = button(
				this.keyLabel(action),
				() => {
					clearConflict();
					key.dataset.listening = 'true';
					key.textContent = 'Press keys…';
					key.setAttribute('aria-label', 'Press keys for ' + shortcutLabels[action] + ', Escape cancels');
					key.focus();
					this.say('');
				},
				'small keycap',
			);
			key.id = 'key-' + action;
			key.title = 'Change ' + shortcutLabels[action] + ' shortcut';
			const reset = button('Reset', () => void assign(bindings[action]), 'small');
			reset.title = 'Restore ' + this.bindingLabel(bindings[action]);
			reset.setAttribute('aria-description', reset.title);
			reset.setAttribute('aria-label', 'Reset ' + shortcutLabels[action] + ' shortcut');
			const row = control(shortcutLabels[action], action === 'find' ? 'Also available with /' : '', key, reset);
			const help = row.querySelector('p');
			const original = node('p', 'muted shortcut-default', 'Default · ' + this.bindingLabel(bindings[action]));
			row.querySelector('.setting-copy')!.append(original);
			const refresh = () => {
				delete key.dataset.listening;
				key.textContent = this.keyLabel(action);
				key.setAttribute('aria-label', shortcutLabels[action] + ' shortcut, ' + this.keyLabel(action));
				reset.hidden = this.preferences.shortcuts[action] === bindings[action];
				original.hidden = reset.hidden;
				if (help) {
					help.hidden = !reset.hidden;
					if (help.hidden) key.removeAttribute('aria-describedby');
					else key.setAttribute('aria-describedby', help.id);
				}
			};
			const assign = async (binding: string) => {
				clearConflict();
				const conflict = shortcuts.find(k => k !== action && this.preferences.shortcuts[k] === binding);
				if (conflict) {
					const jump = button(
						'Show ' + shortcutLabels[conflict] + ' shortcut',
						() => {
							clearConflict();
							this.say(this.state.warning, !!this.state.warning);
							this.focusSetting('key-' + conflict);
						},
						'small link shortcut-conflict',
					);
					row.querySelector('.setting-copy')!.append(jump);
					this.say(
						'Already assigned to ' + shortcutLabels[conflict] + '. Change that shortcut first or choose another key.',
						true,
					);
					return;
				}
				delete key.dataset.listening;
				key.focus();
				await this.save(next => {
					next.shortcuts[action] = binding;
				});
				if (!key.dataset.listening && key.isConnected) refresh();
			};
			refresh();
			capture(key, refresh, assign, action === 'find');
			panel.append(row);
		}
		host.append(panel);
	}
	private notes(version: string, notes: string | readonly string[]) {
		const offered = typeof notes === 'string';
		const details = node('details', 'release-notes');
		if (offered) this.offeredNotes.set(details, notes);
		details.dataset.version = version;
		details.dataset.channel = offered ? this.status.channel : this.running;
		const label = 'What’s New · ' + version;
		const source = offered ? 'Offered · ' + this.status.channel : 'Running · ' + this.running;
		const summary = node('summary', '', label);
		summary.id = offered ? 'offered-notes' : 'running-notes';
		summary.setAttribute('aria-label', label);
		summary.setAttribute('aria-description', source);
		summary.append(' ', badge(source));
		details.append(summary);
		if (!notes.length) {
			details.append(node('p', '', 'The publisher did not include release notes for this build.'));
			return details;
		}
		const lines = offered ? notes.split('\n') : notes;
		const entries = lines.filter(line => line.trim());
		const filter = searchInput(
			'Filter release notes',
			'Filter ' + (offered ? 'offered' : 'running') + ' release notes',
		);
		filter.id = summary.id + '-filter';
		filter.title = 'Enter shows the next match in context. Shift+Enter goes back.';
		filter.setAttribute('aria-description', filter.title);
		const count = node('span', 'muted');
		count.setAttribute('role', 'status');
		const content = offered ? node('p') : node('ul');
		content.id = summary.id + '-content';
		let context = false;
		let active = 0;
		const marks: HTMLElement[] = [];
		const move = (step: number) => {
			if (!marks.length) return;
			marks[active]?.removeAttribute('aria-current');
			active = (active + step + marks.length) % marks.length;
			const mark = marks[active]!;
			mark.setAttribute('aria-current', 'true');
			count.textContent = `${active + 1} of ${marks.length} ${marks.length === 1 ? 'match' : 'matches'}`;
			// Scroll the notes only. Moving the page would displace the search field.
			const rect = mark.getBoundingClientRect();
			content.scrollTop +=
				rect.top - content.getBoundingClientRect().top - Math.max(0, (content.clientHeight - rect.height) / 2);
		};
		const toggle = button(
			'Show context',
			() => {
				context = !context;
				draw();
			},
			'small',
		);
		const previous = iconButton('Previous matching note', 'back', () => move(-1));
		const next = iconButton('Next matching note', 'right', () => move(1));
		toggle.id = summary.id + '-context';
		previous.id = summary.id + '-previous';
		next.id = summary.id + '-next';
		for (const el of [filter, toggle, previous, next]) el.setAttribute('aria-controls', content.id);
		const draw = (backwards = false) => {
			const terms = filter.value.trim().toLowerCase().split(/\s+/u).filter(Boolean);
			const matches = terms.length
				? entries.filter(line => {
						const text = line.toLowerCase();
						return terms.every(term => text.includes(term));
					})
				: entries;
			if (!terms.length) context = false;
			toggle.hidden = !terms.length || !matches.length;
			toggle.setAttribute('aria-pressed', String(context));
			previous.hidden = next.hidden = !context || matches.length < 2;
			count.textContent = matches.length ? matches.length + ' / ' + entries.length : 'No matching notes';
			content.hidden = !matches.length;
			content.classList.toggle('note-context', context);
			if (offered || context) content.tabIndex = 0;
			else content.removeAttribute('tabindex');
			marks.length = 0;
			content.replaceChildren();
			content.scrollTop = 0;
			if (!context || !matches.length) {
				if (offered) content.textContent = terms.length ? matches.join('\n') : notes;
				else content.append(...matches.map(line => node('li', '', line)));
				return;
			}
			const matched = new Set(matches);
			for (const line of lines) {
				const text = matched.has(line) ? node('mark', '', line) : line;
				if (typeof text !== 'string') marks.push(text);
				if (offered) {
					if (content.hasChildNodes()) content.append('\n');
					content.append(text);
				} else {
					const item = node('li');
					item.append(text);
					content.append(item);
				}
			}
			active = 0;
			move(backwards ? -1 : 0);
		};
		filter.oninput = () => draw();
		filter.onkeydown = event => {
			if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
			if (event.key === 'Enter' && !toggle.hidden) {
				event.preventDefault();
				if (event.repeat) return;
				if (context) move(event.shiftKey ? -1 : 1);
				else {
					context = true;
					draw(event.shiftKey);
				}
				return;
			}
			if (event.key !== 'Escape' || !plainKey(event)) return;
			event.preventDefault();
			if (event.repeat) return;
			if (filter.value) {
				filter.value = '';
				draw();
			} else {
				details.open = false;
				summary.focus();
			}
		};
		draw();
		details.append(
			group(
				'tool-actions release-filter',
				group('setting-search', icon('search'), filter),
				toggle,
				previous,
				next,
				count,
			),
			content,
		);
		return details;
	}
	private updates(host: HTMLElement) {
		const releases = this.support('GitHub releases', 'releases');
		releases.id = 'releases-page';
		const header = group('settings-titlebar', title('App updates', 'refresh'), releases);
		const result = destination('release-check', group('release-check'));
		result.setAttribute('role', 'region');
		result.setAttribute('aria-label', 'Update check');
		const selected = select('update-channel', this.preferences.channel, ['Stable', 'Nightly'], async v => {
			await this.save(next => {
				next.channel = v === 'Nightly' ? 'Nightly' : 'Stable';
			});
			this.updateResult();
		});
		host.append(
			header,
			this.notes(this.version, highlights),
			group(
				'panel settings-panel',
				this.preference(
					'Update channel',
					'Stable is the default. Nightly includes changes still being tested. Switching channels clears the portable download and starts a check if automatic checks are on.',
					selected,
					standard.channel,
				),
				result,
			),
			title('Update preferences', 'settings'),
			group(
				'panel settings-panel',
				this.toggle(
					'automaticChecks',
					'Check automatically',
					'Check GitHub now, at launch and every six hours. Turning this off stops automatic checks and discards automatic downloads.',
				),
				this.toggle(
					'automaticDownloads',
					'Download portable updates automatically',
					'With automatic checks on, a compatible offer can start downloading immediately. Turning this off discards automatic downloads. Installation always needs your approval.',
				),
				this.toggle(
					'notifications',
					'Show update notices',
					'Show an in-app notice after a background check. Hiding notices leaves checks and downloads unchanged.',
				),
			),
			node(
				'p',
				'muted help-copy',
				'Manual checks are always available. Portable downloads stay in app data until installation or quit. Installing creates a new folder and keeps your current copy.',
			),
		);
		this.updateResult();
		if (this.status.notify) void api.dismissUpdate();
	}
	private restartActions(version: string, blocked = false) {
		const open = async (restart: boolean | 'forget') => {
			const controls = actions.querySelectorAll('button');
			for (const control of controls) control.disabled = true;
			try {
				if (restart === 'forget') await api.forgetInstalled(version);
				else await api.openInstalled(restart, version);
			} catch (error) {
				this.say(errorText(error), true);
			} finally {
				for (const control of controls) control.disabled = false;
			}
		};
		const actions = group(
			'pending-install',
			node(
				'strong',
				'',
				blocked ? `Repo Lib ${version} cannot open your current workspace.` : `Repo Lib ${version} is ready to open`,
			),
			group(
				'tool-actions',
				button('Forget reminder', () => void open('forget'), 'small'),
				...(blocked
					? []
					: [
							button('Show in folder', () => void open(false), 'small', 'folder'),
							button('Update and Restart', () => void open(true), 'primary', 'refresh'),
						]),
			),
		);
		return destination('pending-install', actions);
	}
	private downloadStatus(status: UpdateStatus) {
		const panel = this.host?.querySelector<HTMLElement>('.portable-update');
		if (!panel) return;
		const {download} = status;
		const progress = panel.querySelector('progress')!;
		const message = panel.querySelector<HTMLElement>('.download-status')!;
		const start = panel.querySelector<HTMLButtonElement>('.start-download')!;
		const cancel = panel.querySelector<HTMLButtonElement>('.stop-download')!;
		const install = panel.querySelector<HTMLButtonElement>('.install-download')!;
		const focused = document.activeElement;
		const busy = download?.phase === 'downloading';
		const ready = download?.phase === 'ready';
		progress.hidden = cancel.hidden = !busy;
		panel.querySelector<HTMLButtonElement>('.discard-download')!.hidden = !ready;
		install.disabled = busy;
		start.hidden = ready || busy;
		start.textContent = download?.phase === 'error' ? 'Retry download' : 'Download in background';
		if (busy) {
			progress.value = download.percent;
			message.textContent =
				download.percent === 100 ? 'Verifying the saved download…' : `Downloading · ${download.percent}%`;
		} else if (ready) message.textContent = 'Download verified. Choose a folder to install it.';
		else if (download?.phase === 'error') message.textContent = download.message;
		else if (download?.phase === 'cancelled') message.textContent = 'Download cancelled. No installation started.';
		else message.textContent = 'Keep your current copy and install in a separate folder.';
		if (focused instanceof HTMLButtonElement && panel.contains(focused) && (focused.hidden || focused.disabled))
			message.focus({preventScroll: true});
	}
	private portableUpdate(version: string, size: number) {
		const request = async (action: 'start' | 'cancel' | 'discard') => {
			try {
				await api.backgroundDownload(version, action);
			} catch (error) {
				this.say(errorText(error), true);
			}
		};
		const progress = node('progress');
		progress.max = 100;
		progress.setAttribute('aria-label', 'Portable update download');
		const message = node('p', 'muted download-status');
		message.tabIndex = -1;
		message.setAttribute('role', 'status');
		return group(
			'portable-update',
			node('strong', '', `Portable copy · ${Math.ceil(size / 1048576)} MiB`),
			message,
			progress,
			group(
				'tool-actions',
				button('Download in background', () => void request('start'), 'small start-download'),
				button('Cancel download', () => void request('cancel'), 'small stop-download'),
				button('Discard download', () => void request('discard'), 'small discard-download'),
				button('Install in new folder…', () => this.launch('installUpdate'), 'small install-download', 'restore'),
			),
		);
	}
	private updateResult() {
		const result = this.host?.querySelector<HTMLElement>('#release-check');
		if (!result) return;
		const selected = this.preferences.channel;
		const status =
			this.status.channel === selected
				? this.status
				: ({channel: selected, phase: 'idle', notify: false} as UpdateStatus);
		const switching = selected !== this.running;
		const previous = result.querySelector<HTMLDetailsElement>('details[data-version]');
		const scroll = previous?.querySelector('p')?.scrollTop ?? 0;
		const sameVersion = previous?.dataset.channel === selected && previous.dataset.version === status.version;
		const focused =
			result.contains(document.activeElement) && document.activeElement instanceof HTMLElement
				? document.activeElement
				: undefined;
		const expanded = Array.from(
			result.querySelectorAll('details[open]'),
			el => el.querySelector('summary')?.textContent,
		);
		const check = button(
			status.phase === 'checking' || status.refreshing
				? 'Checking…'
				: status.phase === 'error'
					? 'Try again'
					: 'Check now',
			async () => {
				try {
					await api.checkUpdates();
				} catch {
					this.say('Could not start the check. Reopen Repo Lib and try again.', true);
				}
			},
			status.phase === 'available' ? 'small' : 'primary',
			'refresh',
		);
		check.disabled = status.phase === 'checking' || !!status.refreshing;
		const actions = group('tool-actions', check);
		const description = group('setting-copy');
		description.setAttribute('role', 'status');
		if (switching)
			description.append(
				node('p', 'pending', `Switch pending · Running ${this.running} until you open a ${selected} build.`),
			);
		const headline =
			status.phase === 'available'
				? `${selected} ${status.version} available`
				: status.phase === 'checking'
					? 'Checking ' + selected + ' releases…'
					: status.phase === 'current'
						? 'You’re up to date on ' + selected
						: status.phase === 'error'
							? 'Update check failed'
							: 'Check GitHub for the latest ' + selected + ' build';
		description.append(node('strong', '', headline));
		const offer = group('release-offer');
		if (status.installed) offer.append(this.restartActions(status.installed, status.installedBlocked));
		// Keep an open note readable during a recheck, but remove every stale delivery action.
		if (status.phase === 'checking' && previous?.open && previous.dataset.channel === selected) offer.append(previous);
		if (status.phase === 'available' && status.version) {
			const version = status.version;
			const registryBlocked =
				this.workspace?.multiWorkspace && (status.legacy || status.workspaceFormat !== 'repo-lib-workspaces-1');
			const vaultBlocked =
				this.workspace?.vaultRegistry && (registryBlocked || status.vaultFormat !== 'repo-lib-vaults-1');
			// Reuse the reader only while both the offer and its text are unchanged.
			const body = status.notes ?? '';
			const notes = sameVersion && this.offeredNotes.get(previous) === body ? previous : this.notes(version, body);
			if (sameVersion && notes !== previous) {
				const before = previous.querySelector('input');
				const after = notes.querySelector('input');
				if (before && after) {
					after.value = before.value;
					after.dispatchEvent(new Event('input'));
					after.setSelectionRange(before.selectionStart, before.selectionEnd, before.selectionDirection ?? 'none');
				}
			}
			offer.append(notes);
			const installers = status.installers ?? [];
			const choices = group('tool-actions installer-actions');
			const formats = {
				exe: 'Windows installer',
				pkg: 'macOS installer',
				deb: 'Debian / Ubuntu (.deb)',
				rpm: 'Fedora (.rpm)',
			};
			if (status.incompatible) description.append(node('p', 'pending', status.incompatible));
			else if (this.workspace?.needsProjectArchives && status.projectFormat !== 'repo-lib-projects-3')
				description.append(
					node(
						'p',
						'pending',
						'This build cannot confirm support for archived projects. Keep this copy or choose a compatible release.',
					),
				);
			else if (vaultBlocked)
				description.append(
					node(
						'p',
						'pending',
						'This build cannot confirm support for encrypted libraries. Keep this copy or choose a compatible release.',
					),
				);
			else if (registryBlocked)
				description.append(
					node(
						'p',
						'pending',
						'This build cannot confirm support for multiple workspaces. Keep this copy or choose a compatible release.',
					),
				);
			else if (status.legacy && this.workspace?.usesProfiles)
				description.append(
					node(
						'p',
						'pending',
						'This build cannot read your profiles. Keep using this copy or choose a release that supports version 2 workspaces.',
					),
				);
			else {
				for (const asset of installers) {
					const download = this.action(
						'Download ' + formats[asset.format],
						async () => {
							await api.downloadInstaller(version, asset.name, asset.digest);
							this.say(
								'Download requested in your browser. Verify the checksum and quit Repo Lib before running the installer.',
							);
						},
						'primary',
						'external',
					);
					download.title = asset.name;
					choices.append(download);
				}
				if (installers.length) {
					const hashes = node('details', 'release-notes');
					hashes.append(node('summary', '', 'Installer checksums (SHA-256)'));
					for (const asset of installers) hashes.append(node('p', 'path', asset.name + '\n' + asset.digest));
					offer.append(
						choices,
						node(
							'p',
							'muted',
							'Verify the download, then quit Repo Lib and run the installer to update your application menu copy.',
						),
						hashes,
					);
				}
				if (version !== status.installed) offer.append(this.portableUpdate(version, status.size ?? 0));
			}
		}
		if (status.cleanupWarning) offer.append(node('p', 'pending', status.cleanupWarning));
		if (status.message) description.append(node('p', 'muted', status.message));
		if (status.checkedAt)
			description.append(node('p', 'muted', 'Checked ' + new Date(status.checkedAt).toLocaleString()));
		result.replaceChildren(description, actions, offer);
		this.downloadStatus(status);
		for (const el of result.querySelectorAll('details'))
			el.open = expanded.includes(el.querySelector('summary')?.textContent);
		const content = result.querySelector<HTMLElement>('#offered-notes-content');
		if (content && (sameVersion || previous?.isConnected)) content.scrollTop = scroll;
		if (focused && focused !== result) {
			// Never transfer the caret or keyboard focus to a different offer's controls.
			const changedOffer = previous && !sameVersion && !previous.isConnected;
			const replacement = changedOffer
				? undefined
				: Array.from(
						result.querySelectorAll<HTMLElement>('button:enabled:not([hidden]),summary,input,[tabindex]'),
					).find(el => (focused.id ? el.id === focused.id : el.textContent === focused.textContent));
			(replacement ?? result).focus({preventScroll: true});
		}
	}
	private backup(host: HTMLElement) {
		const encrypted = !!this.workspace?.vault;
		const create = this.workspace?.locked
			? button('Unlock library', () => this.launch('vault', {action: 'info'}), 'primary', 'hide')
			: button('Export backup…', () => this.launch('exportWorkspace'), 'primary', 'store');
		create.disabled = !this.workspace;
		host.append(
			title('Private workspace backups', 'archive'),
			...(this.workspace && !this.workspace.locked
				? [
						node(
							'p',
							'muted',
							this.workspace.lastBackup
								? 'Last verified backup from this app · ' + new Date(this.workspace.lastBackup).toLocaleString()
								: 'No verified backup recorded for this workspace on this device.',
						),
					]
				: []),
			...(this.workspace?.archivedCount
				? [
						node(
							'p',
							'pending',
							'Archived projects are excluded. Unarchive them in the project library to include them.',
						),
					]
				: []),
			...(this.workspace ? [node('p', 'muted', 'Active workspace · ' + visiblePath(this.workspace.name))] : []),
			group(
				'privacy-note',
				icon('drive'),
				group(
					'',
					node('h3', '', encrypted ? 'Encrypted workspace backup' : 'Plaintext files may contain secrets'),
					node('p', '', 'Keep backups outside Git. Store them privately and import only copies you trust.'),
				),
			),
			group(
				'panel settings-panel',
				destination(
					'backup-export',
					control(
						'Export workspace',
						encrypted
							? (this.workspace?.locked ? 'Unlock the library to export. ' : '') +
									'Save this workspace and the shared files it inherits in an encrypted backup. Other workspaces stay separate.'
							: 'Save active projects, shared files, all profile versions and restore addresses in a new folder.',
						create,
					),
				),
				destination(
					'backup-import',
					control(
						encrypted ? 'Recover an encrypted backup' : 'Import a plaintext backup',
						encrypted
							? 'Choose the matching worktree and a new encrypted library folder. Recovery leaves your checkout and other workspaces intact.'
							: 'Verify a backup against matching Git checkouts, then activate a new library for this workspace. Existing files and other workspaces stay intact.',
						button('Import backup…', () => this.launch('importWorkspace'), '', 'restore'),
					),
				),
				...(!encrypted
					? [
							destination(
								'backup-recover',
								control(
									'Recover an encrypted backup',
									'Use the backup passphrase and matching checkouts to create a new encrypted library. Existing libraries stay in place.',
									button('Recover encrypted backup…', () => this.launch('vault', {action: 'recover'}), '', 'hide'),
								),
							),
						]
					: this.workspace?.locked
						? []
						: [
								destination(
									'backup-verify',
									control(
										'Check the current library',
										'Verify saved files, profiles and restore addresses for this workspace without changing them.',
										button('Verify saved files', () => this.launch('vault', {action: 'verify'}), '', 'scan'),
									),
								),
							]),
			),
			node(
				'p',
				'muted help-copy',
				'Backups exclude Git source, unsaved worktree changes, app preferences and diagnostics.' +
					(encrypted ? '' : ' A previous workspace configuration is preserved beside the imported library.'),
			),
		);
	}
	private support(label: string, page: SupportPage) {
		const el = this.action(label, () => api.support(page), 'small', 'external');
		el.title = 'Open in your browser';
		return el;
	}
	private help(host: HTMLElement) {
		const log = node('pre', 'diagnostic-log');
		log.id = 'diagnostic-log';
		log.tabIndex = 0;
		log.setAttribute('aria-label', 'Redacted diagnostic events');
		const count = node('span', 'muted diagnostic-count');
		count.setAttribute('role', 'status');
		const advice = group('diagnostic-advice');
		advice.hidden = true;
		const refresh = button('Refresh log', () => void diagnostic('read'), 'small diagnostic-refresh', 'refresh');
		const copy = button('Copy diagnostics', () => void diagnostic('copy'), 'small');
		const clear = button('Clear log', () => void diagnostic('clear'), 'small');
		const input = searchInput('Search events', 'Filter diagnostic events by date, action, outcome or reason');
		input.id = 'diagnostic-filter';
		input.setAttribute('aria-controls', log.id);
		let report = '';
		let attention = false;
		const filter = button(
			'Needs attention',
			() => {
				attention = !attention;
				draw();
			},
			'small',
		);
		filter.setAttribute('aria-controls', log.id);
		const draw = () => {
			const [header, ...events] = report.split('\n');
			const terms = input.value.trim().toLowerCase().split(/\s+/u).filter(Boolean);
			const filtered = attention || !!terms.length;
			const matches = terms.length
				? events.filter(line => {
						const action = line.split('  ')[1];
						const label = action === 'pull' || action === 'push' ? shortcutLabels[action] : '';
						const text = (line + ' ' + label).toLowerCase();
						return terms.every(term => text.includes(term));
					})
				: events;
			// A cancelled operation can also leave files needing recovery.
			const issues = matches.filter(line => line.includes('  failed') || line.endsWith('  partial output'));
			const shown = attention ? issues : matches;
			count.textContent = `${filtered ? shown.length + ' of ' : ''}${events.length} ${events.length === 1 ? 'event' : 'events'}`;
			if (filtered && !shown.length) count.textContent += ' · No matches';
			filter.setAttribute('aria-pressed', String(attention));
			copy.textContent = filtered ? 'Copy all diagnostics' : 'Copy diagnostics';
			clear.textContent = filtered ? 'Clear entire log' : 'Clear log';
			log.textContent = [header, ...shown].join('\n');
			log.scrollTop = log.scrollHeight;
			advice.hidden = !attention && (!filtered || !issues.length);
			advice.replaceChildren();
			if (advice.hidden) return;
			for (const reason of failureReasons) {
				if (issues.some(line => line.endsWith('  ' + reason)))
					advice.append(group('help-copy', node('strong', '', reason + ' · '), recoveryTips[reason]));
			}
			if (!advice.childElementCount)
				advice.append(
					node(
						'p',
						'help-copy',
						issues.length
							? 'Check Session activity for details of recent operations.'
							: terms.length
								? 'No issues match this search.'
								: 'No issues in the current log.',
					),
				);
		};
		input.oninput = draw;
		input.onkeydown = event => {
			if (!plainKey(event) || event.key !== 'Escape') return;
			event.preventDefault();
			if (event.repeat) return;
			if (input.value) input.value = '';
			else attention = false;
			draw();
		};
		const diagnostic = async (action: 'read' | 'copy' | 'clear') => {
			const controls = [refresh, copy, clear];
			const focused = controls.find(el => el === document.activeElement);
			for (const el of controls) el.disabled = true;
			try {
				report = await api.diagnostics(action);
				if (!log.isConnected) return;
				draw();
				if (action === 'copy') this.say('Redacted diagnostics copied.');
			} catch (error) {
				if (log.isConnected) this.say(errorText(error), true);
			} finally {
				for (const el of controls) el.disabled = false;
				if (focused?.isConnected && document.activeElement === document.body) focused.focus({preventScroll: true});
			}
		};
		host.append(
			destination('support-links', title('Help & feedback', 'help')),
			group(
				'panel settings-panel',
				node(
					'p',
					'help-copy',
					'Need a hand? Open the guide or start a GitHub issue. Review your message and remove private details before posting.',
				),
				group(
					'tool-actions',
					this.support('Read the guide', 'guide'),
					this.support('Report a bug', 'report'),
					this.support('Suggest an improvement', 'suggest'),
				),
			),
			title('Local diagnostics', 'activity'),
			node(
				'p',
				'muted help-copy',
				'The last 100 events stay on this device. Logs exclude file contents, paths, addresses, input and raw error messages. Nothing is sent automatically.',
			),
			group('tool-actions diagnostic-controls', group('setting-search', icon('search'), input), filter, refresh, count),
			log,
			advice,
			group('tool-actions', copy, clear),
			title('Removing Repo Lib', 'drive'),
			group(
				'panel settings-panel',
				destination(
					'app-data',
					control(
						'Local app data',
						'Uninstalling normally keeps preferences and diagnostics. You can delete this desktop profile’s data before uninstalling. Projects, private files and installed copies stay in place.',
						this.action('Review deletion…', () => api.removeAppData()),
					),
				),
			),
		);
		void diagnostic('read');
	}
	identity() {
		return group('running-build', badge(this.running), node('span', 'path', 'Repo Lib ' + this.version));
	}
}
