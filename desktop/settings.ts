import type {Command, Workspace, SupportPage} from './contracts.js';
import {button, group, icon, node, type Icon} from './elements.js';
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

const api = window.repoLib;
const sections = {
	general: 'Preferences',
	keys: 'Shortcuts',
	updates: 'Updates',
	backup: 'Backups',
	help: 'Help & logs',
};
type Section = keyof typeof sections;

export function bindingFor(event: KeyboardEvent, mac: boolean) {
	if (event.isComposing || event.altKey || event.getModifierState('AltGraph')) return;
	if (event.key === '/' && !event.shiftKey && !event.ctrlKey && !event.metaKey) return '/';
	if (!event.key || (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)) return;
	const key = event.code === 'Comma' ? ',' : event.key.toUpperCase();
	if (!/^[A-Z0-9,]$/u.test(key)) return;
	return 'Mod+' + (event.shiftKey ? 'Shift+' : '') + key;
}

function control(label: string, description: string, action: HTMLElement) {
	const name = node('label', '', label);
	if (action.id) name.htmlFor = action.id;
	return group(
		'setting',
		group('setting-copy', name, ...(description ? [node('p', 'muted', description)] : [])),
		action,
	);
}
function select(id: string, value: string, choices: string[][], change: (value: string) => void) {
	const el = node('select');
	el.id = id;
	for (const [key, label] of choices) {
		const option = node('option', '', label);
		option.value = key!;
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
function formatError(error: unknown) {
	return error instanceof Error
		? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
		: 'Please try again.';
}

export class Settings {
	state: DesktopState = {preferences: defaults(), session: null, warning: '', mac: false};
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
			this.status = await api.updateStatus();
			api.onUpdate(value => {
				this.status = value;
				this.updateNotice();
				this.updateResult();
			});
			this.updateNotice();
		} catch {
			this.state.warning = 'Preferences are unavailable. Reopen Repo Lib to try again.';
		}
	}
	async pin(project: string) {
		return this.save(next => {
			if (next.pinned.includes(project)) next.pinned = next.pinned.filter(key => key !== project);
			else next.pinned.push(project);
		});
	}
	private updateNotice() {
		const notice = document.getElementById('update-notice')!;
		notice.hidden = !this.status.notify || !this.preferences.notifications;
		notice.onclick = () => {
			this.go('updates');
			this.open();
		};
		notice.title = `Repo Lib ${this.status.version ?? ''} is ready to install`;
		if (this.section === 'updates' && this.host?.isConnected && this.status.notify) void api.dismissUpdate();
	}
	get preferences() {
		return this.state.preferences;
	}
	keyLabel(action: Shortcut) {
		return this.preferences.shortcuts[action].replace('Mod', this.state.mac ? '⌘' : 'Ctrl').replaceAll('+', ' + ');
	}
	private say(message: string, error = false) {
		this.saveStatus.textContent = message;
		this.saveStatus.className = 'preference-status ' + (error ? 'save-error' : '');
	}
	private async save(change: (next: Preferences) => void) {
		const next = structuredClone(this.preferences);
		change(next);
		try {
			checkPreferences(next);
		} catch (error) {
			this.say(formatError(error), true);
			return false;
		}
		const previous = this.preferences;
		this.state.preferences = next;
		const revision = ++this.revision;
		this.say('Saving…');
		try {
			const state = await api.savePreferences(next);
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
				this.say(formatError(error), true);
			}
			return false;
		}
	}
	private toggle(id: 'notifications' | 'automaticChecks' | 'restoreSession', label: string, help: string) {
		const input = node('input', 'switch');
		input.type = 'checkbox';
		input.id = id;
		input.setAttribute('role', 'switch');
		input.checked = this.preferences[id];
		input.onchange = () =>
			void this.save(next => {
				next[id] = input.checked;
			});
		return control(label, help, input);
	}
	get backupsOpen() {
		return this.section === 'backup';
	}
	go(section: Section, project = '') {
		this.section = section;
		this.target = project;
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
		this.host.replaceChildren(bar, this.saveStatus);
		this.say(this.state.warning, !!this.state.warning);
		if (this.section === 'general') this.general(this.host);
		if (this.section === 'keys') this.keys(this.host);
		if (this.section === 'backup') this.backup(this.host);
		if (this.section === 'updates') this.updates(this.host);
		if (this.section === 'help') this.help(this.host);
	}
	private general(host: HTMLElement) {
		const {workspace} = this;
		const current = projectKey(workspace, this.target);
		const prefs = this.preferences;
		const review = current ? (prefs.overrides[current] ?? {}) : prefs.review;
		const scope = select(
			'review-scope',
			current ? this.target : '',
			[['', 'All projects'], ...(workspace?.projects ?? []).map(id => [id, id === '.' ? 'Worktree root' : id])],
			id => {
				this.target = id;
				this.draw();
				document.getElementById('review-scope')?.focus();
			},
		);
		scope.setAttribute('aria-label', 'Apply review preferences to');
		const change = (values: Partial<ReviewPreferences>) =>
			this.save(next => {
				if (!current) {
					Object.assign(next.review, values);
					return;
				}
				const override = {...next.overrides[current], ...values};
				if (Object.keys(override).length) next.overrides[current] = override;
				else delete next.overrides[current];
			});
		const inherit = (key: keyof ReviewPreferences) =>
			this.save(next => {
				const override = next.overrides[current!];
				if (!override) return;
				delete override[key];
				if (!Object.keys(override).length) delete next.overrides[current!];
			});
		const options = (choices: string[][], fallback: string) =>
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
						v => void (v ? change({layout: v === 'Split' ? 'Split' : 'Unified'}) : inherit('layout')),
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
						v => void (v ? change({selectAll: v === 'all'}) : inherit('selectAll')),
					),
				),
			),
			title('Workspace', 'folder'),
			group(
				'panel settings-panel',
				control(
					'Appearance',
					'Use a light or dark theme, or follow your device.',
					select(
						'appearance',
						prefs.theme,
						[
							['Dark', 'Dark'],
							['Light', 'Light'],
							['System', 'System'],
						],
						value => {
							void this.save(next => {
								next.theme = value === 'System' || value === 'Light' ? value : 'Dark';
							});
						},
					),
				),
				this.toggle(
					'restoreSession',
					'Resume the last view',
					'Return to your last project or library page, even after visiting settings. Searches and previews stay private.',
				),
				...(workspace
					? [
							control('Worktree', '', node('span', 'path', workspace.worktreeRoot)),
							control(
								'Library',
								'Plaintext files. Keep this folder private and outside Git.',
								node('span', 'path', workspace.libraryRoot),
							),
							control('Registered projects', '', node('span', 'count', String(workspace.projects.length))),
						]
					: []),
			),
			control(
				'Restore default preferences',
				'Reset preferences, shortcuts, pinned projects and overrides. Keep all workspace files.',
				button(
					'Restore defaults',
					async () => {
						try {
							const state = await api.resetPreferences();
							if (!state) return;
							++this.revision;
							this.state = state;
							this.changed();
							this.go('general');
							this.draw();
							this.updateNotice();
							this.say(state.warning || 'Default preferences restored.', !!state.warning);
						} catch (error) {
							this.say(formatError(error), true);
						}
					},
					'small',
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
			const row = control(shortcutLabels[action], action === 'find' ? 'Also available with /' : '', key);
			const refresh = () => {
				key.textContent = this.keyLabel(action);
				const alias = row.querySelector('p');
				if (alias) alias.hidden = this.preferences.shortcuts.find !== 'Mod+F';
			};
			refresh();
			key.onblur = () => {
				delete key.dataset.listening;
				key.textContent = this.keyLabel(action);
			};
			key.onkeydown = async event => {
				if (!key.dataset.listening) return;
				event.stopPropagation();
				if (event.key === 'Tab') return;
				event.preventDefault();
				if (event.key === 'Escape') {
					key.blur();
					return;
				}
				if (['Control', 'Shift', 'Meta', 'Alt'].includes(event.key) || event.repeat) return;
				const binding = bindingFor(event, this.state.mac);
				if (!binding || !validShortcut(binding) || (binding === '/' && action !== 'find')) {
					this.say('Use Ctrl or Command with a letter, digit or comma. Editing and system keys are reserved.', true);
					return;
				}
				const conflict = shortcuts.find(k => k !== action && this.preferences.shortcuts[k] === binding);
				if (conflict) {
					this.say('Already assigned to ' + shortcutLabels[conflict] + '. Choose another key.', true);
					return;
				}
				delete key.dataset.listening;
				await this.save(next => {
					next.shortcuts[action] = binding;
				});
				refresh();
			};
			panel.append(row);
		}
		host.append(panel);
	}
	private updates(host: HTMLElement) {
		const header = group(
			'settings-titlebar',
			title('App updates', 'refresh'),
			this.support('Release notes', 'releases'),
		);
		const result = group('release-check');
		result.id = 'release-check';
		result.setAttribute('role', 'status');
		const selected = select(
			'update-channel',
			this.preferences.channel,
			[
				['Stable', 'Stable'],
				['Nightly', 'Nightly'],
			],
			async v => {
				await this.save(next => {
					next.channel = v === 'Nightly' ? 'Nightly' : 'Stable';
				});
				this.updateResult();
			},
		);
		host.append(
			header,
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
					'notifications',
					'Show update notices',
					'Show an in-app notice when a background check finds a new build.',
				),
			),
			node(
				'p',
				'muted help-copy',
				'Manual checks are always available. Downloads go into a new portable folder. Your library and the app you are using stay in place.',
			),
		);
		this.updateResult();
		if (this.status.notify) void api.dismissUpdate();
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
			status.phase === 'checking' ? 'Checking…' : status.phase === 'error' ? 'Try again' : 'Check now',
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
		check.disabled = status.phase === 'checking';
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
		if (status.phase === 'available') {
			actions.prepend(button('Install in new folder…', () => this.launch('installUpdate'), 'primary', 'restore'));
			description.append(
				node('p', 'muted', `${Math.ceil((status.size ?? 0) / 1048576)} MiB · SHA-256 verified before installation`),
			);
			if (status.legacy && this.workspace?.usesProfiles)
				description.append(
					node('p', 'pending', 'This older build cannot open this workspace. Keep it separate from your profiles.'),
				);
		}
		if (status.message) description.append(node('p', 'muted', status.message));
		if (status.checkedAt)
			description.append(node('p', 'muted', 'Checked ' + new Date(status.checkedAt).toLocaleString()));
		result.replaceChildren(description, actions);
	}
	private backup(host: HTMLElement) {
		const create = button('Export backup…', () => this.launch('exportWorkspace'), 'primary', 'store');
		create.disabled = !this.workspace;
		host.append(
			title('Private workspace backups', 'archive'),
			group(
				'privacy-note',
				icon('drive'),
				group(
					'',
					node('h3', '', 'Plaintext files may contain secrets'),
					node('p', '', 'Keep backups outside Git. Store them privately and import only copies you trust.'),
				),
			),
			group(
				'panel settings-panel',
				control(
					'Export workspace',
					'Save registered projects, shared files, profile versions, archived profiles and restore addresses in a new folder.',
					create,
				),
				control(
					'Import workspace',
					'Verify a backup against matching Git checkouts, then activate a new library. Your existing library and checkout stay intact.',
					button('Import backup…', () => this.launch('importWorkspace'), '', 'restore'),
				),
			),
			node(
				'p',
				'muted help-copy',
				'Backups exclude Git source, unsaved worktree changes, app preferences and diagnostics. A previous workspace configuration is preserved beside the imported library.',
			),
		);
	}
	private support(label: string, page: SupportPage) {
		const el = button(
			label,
			async () => {
				try {
					await api.support(page);
				} catch (error) {
					this.say(formatError(error), true);
				}
			},
			'small',
			'external',
		);
		el.title = 'Open in your browser';
		return el;
	}
	private help(host: HTMLElement) {
		const log = node('pre', 'diagnostic-log');
		log.tabIndex = 0;
		log.setAttribute('aria-label', 'Redacted diagnostic events');
		const diagnostic = async (action: 'read' | 'copy' | 'clear') => {
			try {
				const value = await api.diagnostics(action);
				log.textContent = value;
				log.scrollTop = log.scrollHeight;
				if (action === 'copy') this.say('Redacted diagnostics copied.');
			} catch (error) {
				this.say(formatError(error), true);
			}
		};
		host.append(
			title('Help & feedback', 'help'),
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
			log,
			group(
				'tool-actions',
				button('Copy diagnostics', () => void diagnostic('copy'), 'small'),
				button('Clear log', () => void diagnostic('clear'), 'small'),
			),
		);
		void diagnostic('read');
	}
	identity() {
		return group('running-build', badge(this.running), node('span', 'path', 'Repo Lib ' + this.version));
	}
}
