import {highlights} from '../src/core/whats-new.js';
import {failureReasons, type Command, type FailureReason, type Workspace, type SupportPage} from './contracts.js';
import {button, errorText, group, icon, node, searchInput, visiblePath, type Icon} from './elements.js';
import {
	checkPreferences,
	defaults,
	projectKey,
	shortcuts,
	shortcutLabels,
	validShortcut,
	type DesktopState,
	type Preferences,
	type ReviewPreferences,
	type Shortcut,
} from './preferences.js';
import type {UpdateStatus} from './updater.js';
import type {Choice} from './switcher.js';

const api = window.repoLib;
const sections = {
	general: 'Preferences',
	keys: 'Shortcuts',
	updates: 'Updates',
	backup: 'Backups',
	help: 'Help & logs',
};
type Section = keyof typeof sections;

// Index only fixed controls and shortcut labels. Rendering other tabs to search
// their contents would read diagnostics, dismiss offers and expose local paths.
const destinations: [Section, string, string, string][] = [
	['general', 'appearance', 'Appearance', 'theme light dark system'],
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
	['updates', 'update-channel', 'Update channel', 'stable nightly release'],
	['updates', 'release-check', 'Check for updates', 'manual installers checksum portable restart release'],
	['updates', 'automaticChecks', 'Check automatically', 'background automatic checks startup'],
	['updates', 'automaticDownloads', 'Download portable updates automatically', 'background automatic downloads'],
	['updates', 'notifications', 'Show update notices', 'alerts notifications'],
	['backup', 'backup-export', 'Export backup', 'save workspace encrypted vault'],
	['backup', 'backup-import', 'Import backup', 'restore workspace recover encrypted vault'],
	['help', 'support-links', 'Help & feedback', 'report bug github issue guide suggest improvement'],
	['help', 'diagnostic-log', 'Local diagnostics', 'failures errors troubleshoot copy clear log'],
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
	const key = event.code === 'Comma' ? ',' : event.key.toUpperCase();
	if (!/^[A-Z0-9,]$/u.test(key)) return;
	return 'Mod+' + (event.shiftKey ? 'Shift+' : '') + key;
}

function control(label: string, description: string, action: HTMLElement, extra?: HTMLElement) {
	const name = node('label', '', label);
	if (action.id) name.htmlFor = action.id;
	return group(
		'setting',
		group('setting-copy', name, ...(description ? [node('p', 'muted', description)] : [])),
		extra ? group('tool-actions', action, extra) : action,
	);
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
	constructor(
		private readonly version: string,
		private readonly launch: (command: Command) => void,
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
					const toggle = document.querySelector<HTMLInputElement>('#automaticChecks');
					if (toggle) toggle.checked = this.preferences.automaticChecks;
				};
			}
			document.getElementById('ready-update')!.onclick = document.getElementById('review-update')!.onclick = () => {
				this.go('updates');
				this.open();
			};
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
					previous.checkedAt === value.checkedAt &&
					previous.message === value.message &&
					previous.cleanupWarning === value.cleanupWarning
				)
					this.downloadStatus(value);
				else this.updateResult();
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
		const paused = this.host?.querySelector<HTMLElement>('.download-paused');
		if (paused) paused.hidden = !this.preferences.automaticDownloads || this.preferences.automaticChecks;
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
				this.say(state.warning || 'Saved on this device', !!state.warning);
				this.updateNotice();
			}
			return true;
		} catch (error) {
			if (revision === this.revision) {
				this.state.preferences = previous;
				this.changed();
				this.draw();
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
	private toggle(
		id: 'notifications' | 'automaticChecks' | 'automaticDownloads' | 'restoreSession',
		label: string,
		help: string,
	) {
		const input = node('input', 'switch');
		input.type = 'checkbox';
		input.id = id;
		input.setAttribute('role', 'switch');
		input.checked = this.preferences[id];
		input.onchange = () =>
			void this.save(next => {
				next[id] = input.checked;
			});
		const row = control(label, help, input);
		if (id === 'automaticDownloads') {
			const paused = node(
				'p',
				'download-paused',
				'Automatic downloads are paused until you turn on Check automatically.',
			);
			paused.hidden = !this.preferences.automaticDownloads || this.preferences.automaticChecks;
			row.querySelector('.setting-copy')!.append(paused);
		}
		return row;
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
		this.setup = undefined;
		this.workspace = null;
		this.target = '';
	}
	find() {
		const field = this.host?.querySelector<HTMLInputElement>('#find-setting');
		field?.focus();
		field?.select();
	}
	search(term: string): Choice[] {
		const words = term.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
		const choices: Choice[] = [];
		const add = (section: Section, id: string, label: string, keywords: string, hint = sections[section]) => {
			const text = [label, keywords, hint].join(' ').toLocaleLowerCase();
			if (!words.every(word => text.includes(word))) return;
			choices.push({
				label,
				hint,
				glyph: section === 'keys' ? 'keys' : 'settings',
				run: () => {
					const project = section === 'general' && this.host?.isConnected ? this.target : '';
					this.go(section, project);
					this.open();
					const target = this.host?.querySelector<HTMLElement>('#' + id);
					target?.focus({preventScroll: true});
					(target?.closest('.setting') ?? target)?.scrollIntoView({block: 'center'});
				},
			});
		};
		for (const entry of destinations) add(...entry);
		for (const action of shortcuts) {
			const binding = this.keyLabel(action);
			add(
				'keys',
				'key-' + action,
				shortcutLabels[action],
				'keyboard ' + binding.replaceAll(' ', ''),
				'Shortcuts · ' + binding,
			);
		}
		return choices;
	}
	private finder(bar: HTMLElement) {
		const input = searchInput('Find a setting');
		input.id = 'find-setting';
		input.setAttribute('aria-controls', 'setting-matches');
		bar.append(group('setting-search', icon('search'), input));
		const results = group('setting-matches');
		results.id = 'setting-matches';
		results.hidden = true;
		const count = node('p', 'muted');
		count.setAttribute('role', 'status');
		const draw = () => {
			results.hidden = !input.value.trim();
			if (results.hidden) return results.replaceChildren();
			const matches = this.search(input.value);
			count.textContent = matches.length
				? `${matches.length} ${matches.length === 1 ? 'setting' : 'settings'} · Enter opens the first match`
				: 'No matching settings. Try “theme”, “shortcuts” or “downloads”.';
			results.replaceChildren(count);
			for (const match of matches) {
				const el = button(match.label, match.run, 'setting-match', match.glyph);
				el.append(node('span', 'muted', match.hint));
				results.append(el);
			}
			results.scrollTop = 0;
		};
		input.oninput = draw;
		input.onkeydown = results.onkeydown = event => {
			if (results.hidden || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
				return;
			if (event.key === 'Escape') {
				event.preventDefault();
				input.value = '';
				draw();
				input.focus();
			} else if (event.key === 'Enter' && event.target === input) {
				event.preventDefault();
				if (!event.repeat) results.querySelector('button')?.click();
			} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				const items = [input, ...results.querySelectorAll('button')];
				const index = items.findIndex(el => el === event.target);
				event.preventDefault();
				items[(index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus();
			}
		};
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
		const bar = group('settings-tabs');
		bar.setAttribute('role', 'group');
		bar.setAttribute('aria-label', 'Settings sections');
		for (const id of Object.keys(sections) as Section[]) {
			const tab = button(
				sections[id],
				() => {
					this.go(id);
					this.open();
					this.host?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({preventScroll: true});
				},
				'settings-tab',
			);
			tab.setAttribute('aria-pressed', String(id === this.section));
			bar.append(tab);
		}
		this.saveStatus = node('p', 'preference-status');
		this.saveStatus.setAttribute('role', 'status');
		this.host.replaceChildren(bar, this.finder(bar), this.saveStatus);
		this.say(this.state.warning, !!this.state.warning);
		this[this.section](this.host);
	}
	private general(host: HTMLElement) {
		const {workspace} = this;
		const current = projectKey(workspace, this.target);
		const prefs = this.preferences;
		const review = current ? (prefs.overrides[current] ?? {}) : prefs.review;
		const projectLabel = (id: string, customized: boolean) =>
			(id === '.' ? 'Worktree root' : visiblePath(id)) + (customized ? ' · Customized' : '');
		const scope = select(
			'review-scope',
			current ? this.target : '',
			[
				['', 'All projects'],
				...(workspace?.projects.map((id, index): [string, string] => [
					id,
					projectLabel(id, !!prefs.overrides[workspace.projectKeys[index]!]),
				]) ?? []),
			],
			id => {
				this.target = id;
				this.draw();
				document.getElementById('review-scope')?.focus();
			},
		);
		scope.setAttribute('aria-label', 'Apply review preferences to');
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
			if (!current) return;
			const custom = !!this.preferences.overrides[current];
			scope.selectedOptions[0]!.textContent = projectLabel(scope.value, custom);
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
			group(
				'panel settings-panel',
				control(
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
							prefs.review.layout === 'Split' ? 'Side by side' : 'Unified',
						),
						change('layout'),
					),
				),
				control(
					'Initial selection',
					'Profile changes are always reviewed together.',
					select(
						'review-selection',
						selectAll,
						options(
							[
								['all', 'All files checked'],
								['none', 'Choose files individually'],
							],
							prefs.review.selectAll ? 'All files' : 'None',
						),
						change('selectAll'),
					),
				),
			),
			...(current ? [reset] : []),
			destination('workspace-locations', title('Workspace', 'folder')),
			group(
				'panel settings-panel',
				control(
					'Appearance',
					'Use a light or dark theme, or follow your device.',
					select('appearance', prefs.theme, ['Dark', 'Light', 'System'], value => {
						void this.save(next => {
							next.theme = value === 'System' || value === 'Light' ? value : 'Dark';
						});
					}),
				),
				this.toggle(
					'restoreSession',
					'Resume the last view',
					'Return to your last project or library page, even after visiting settings. Searches and previews stay private.',
				),
				...(workspace
					? [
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
						]
					: []),
			),
			destination(
				'preference-reset',
				control(
					'Restore default preferences',
					'Reset preferences, shortcuts, pinned projects and overrides. Keep all workspace files.',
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
		host.append(
			title('Keyboard shortcuts', 'keys'),
			node(
				'p',
				'muted help-copy',
				'Select a shortcut, then press a new combination. Esc cancels. Project actions open their usual review.',
			),
		);
		const panel = group('panel settings-panel shortcuts');
		const standard = defaults().shortcuts;
		for (const action of shortcuts) {
			const key = button(
				this.keyLabel(action),
				() => {
					key.dataset.listening = 'true';
					key.textContent = 'Press keys…';
					key.focus();
					this.say('');
				},
				'small keycap',
			);
			key.id = 'key-' + action;
			const reset = button('Reset', () => void assign(standard[action]), 'small');
			reset.title = 'Restore ' + this.bindingLabel(standard[action]);
			reset.setAttribute('aria-label', 'Reset ' + shortcutLabels[action] + ' shortcut');
			const row = control(shortcutLabels[action], action === 'find' ? 'Also available with /' : '', key, reset);
			const refresh = () => {
				delete key.dataset.listening;
				key.textContent = this.keyLabel(action);
				reset.hidden = this.preferences.shortcuts[action] === standard[action];
				const alias = row.querySelector('p');
				if (alias) alias.hidden = this.preferences.shortcuts.find !== standard.find;
			};
			const assign = async (binding: string) => {
				const conflict = shortcuts.find(k => k !== action && this.preferences.shortcuts[k] === binding);
				if (conflict) {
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
				if (!key.dataset.listening) refresh();
			};
			refresh();
			key.onblur = refresh;
			key.onkeydown = event => {
				if (!key.dataset.listening) return;
				event.stopPropagation();
				if (event.key === 'Tab') return;
				event.preventDefault();
				if (event.key === 'Escape') {
					refresh();
					this.say(this.state.warning, !!this.state.warning);
					return;
				}
				if (['Control', 'Shift', 'Meta', 'Alt'].includes(event.key) || event.repeat) return;
				const binding = bindingFor(event, this.state.mac);
				if (!binding || !validShortcut(binding) || (binding === '/' && action !== 'find')) {
					this.say('Use Ctrl or Command with a letter, digit or comma. Editing and system keys are reserved.', true);
					return;
				}
				void assign(binding);
			};
			panel.append(row);
		}
		host.append(panel);
	}
	private notes(version: string, notes: string | readonly string[]) {
		const details = node('details', 'release-notes');
		details.append(node('summary', '', 'What’s New · ' + version));
		if (typeof notes === 'string')
			details.append(node('p', '', notes || 'The publisher did not include release notes for this build.'));
		else {
			const list = node('ul');
			for (const highlight of notes) list.append(node('li', '', highlight));
			details.append(list);
		}
		return details;
	}
	private updates(host: HTMLElement) {
		const header = group(
			'settings-titlebar',
			title('App updates', 'refresh'),
			this.support('GitHub releases', 'releases'),
		);
		const result = destination('release-check', group('release-check'));
		result.setAttribute('role', 'status');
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
				control('Update channel', 'Stable is the default. Nightly includes changes still being tested.', selected),
				result,
			),
			title('Update preferences', 'settings'),
			group(
				'panel settings-panel',
				this.toggle(
					'automaticChecks',
					'Check automatically',
					'Contact GitHub when Repo Lib opens and every six hours. No automatic installs.',
				),
				this.toggle(
					'automaticDownloads',
					'Download portable updates automatically',
					'With automatic checks on, download and verify the selected build in the background. Turn this off to stop automatic downloads. Installation always needs your approval.',
				),
				this.toggle(
					'notifications',
					'Show update notices',
					'Show an in-app notice when a background check finds a new build.',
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
		return actions;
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
		if (status.phase === 'available' && status.version) {
			const version = status.version;
			const registryBlocked =
				this.workspace?.multiWorkspace && (status.legacy || status.workspaceFormat !== 'repo-lib-workspaces-1');
			const vaultBlocked =
				this.workspace?.vaultRegistry && (registryBlocked || status.vaultFormat !== 'repo-lib-vaults-1');
			offer.append(this.notes(version, status.notes ?? ''));
			const installers = status.installers ?? [];
			const choices = group('tool-actions installer-actions');
			const formats = {
				exe: 'Windows installer',
				pkg: 'macOS installer',
				deb: 'Debian / Ubuntu (.deb)',
				rpm: 'Fedora (.rpm)',
			};
			if (status.incompatible) description.append(node('p', 'pending', status.incompatible));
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
		const expanded = Array.from(
			result.querySelectorAll('details[open]'),
			el => el.querySelector('summary')?.textContent,
		);
		const focused =
			document.activeElement !== result && result.contains(document.activeElement)
				? document.activeElement?.textContent
				: null;
		result.replaceChildren(description, actions, offer);
		this.downloadStatus(status);
		for (const el of result.querySelectorAll('details'))
			el.open = expanded.includes(el.querySelector('summary')?.textContent);
		if (focused) {
			const replacement = Array.from(result.querySelectorAll<HTMLElement>('button:enabled:not([hidden]),summary')).find(
				el => el.textContent === focused,
			);
			(replacement ?? result).focus({preventScroll: true});
		}
	}
	private backup(host: HTMLElement) {
		const encrypted = !!this.workspace?.vault;
		const create = button('Export backup…', () => this.launch('exportWorkspace'), 'primary', 'store');
		create.disabled = !this.workspace || !!this.workspace.locked;
		host.append(
			title('Private workspace backups', 'archive'),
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
							: 'Save the active workspace’s registered projects, shared files, profile versions, archived profiles and restore addresses in a new folder.',
						create,
					),
				),
				destination(
					'backup-import',
					control(
						'Import workspace',
						encrypted
							? 'Choose the matching worktree and a new encrypted library folder. Recovery leaves your checkout and other workspaces intact.'
							: 'Verify a backup against matching Git checkouts, then activate a new library for this workspace. Existing files and other workspaces stay intact.',
						button('Import backup…', () => this.launch('importWorkspace'), '', 'restore'),
					),
				),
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
		let report = '';
		let filtered = false;
		const filter = button(
			'Needs attention',
			() => {
				filtered = !filtered;
				draw();
			},
			'small',
		);
		filter.setAttribute('aria-controls', log.id);
		const draw = () => {
			const [header, ...events] = report.split('\n');
			// A cancelled operation can also leave files needing recovery.
			const issues = events.filter(line => line.includes('  failed') || line.endsWith('  partial output'));
			const shown = filtered ? issues : events;
			count.textContent = `${filtered ? shown.length + ' of ' : ''}${events.length} ${events.length === 1 ? 'event' : 'events'}`;
			filter.setAttribute('aria-pressed', String(filtered));
			copy.textContent = filtered ? 'Copy all diagnostics' : 'Copy diagnostics';
			clear.textContent = filtered ? 'Clear entire log' : 'Clear log';
			log.textContent = [header, ...shown].join('\n');
			log.scrollTop = log.scrollHeight;
			advice.hidden = !filtered;
			advice.replaceChildren();
			if (!filtered) return;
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
							: 'No issues in the current log.',
					),
				);
		};
		const diagnostic = async (action: 'read' | 'copy' | 'clear') => {
			for (const el of [refresh, copy, clear]) el.disabled = true;
			try {
				report = await api.diagnostics(action);
				if (!log.isConnected) return;
				draw();
				if (action === 'copy') this.say('Redacted diagnostics copied.');
			} catch (error) {
				if (log.isConnected) this.say(errorText(error), true);
			} finally {
				for (const el of [refresh, copy, clear]) el.disabled = false;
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
			group('tool-actions diagnostic-controls', filter, refresh, count),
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
