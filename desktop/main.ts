import {app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, screen, session, shell} from 'electron';
import {isDeepStrictEqual} from 'node:util';
import {unwatchFile, watchFile} from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
	type ProjectProfile,
	activeConfig,
	assertCanonicalConfig,
	canonicalizePath,
	getConfigPath,
} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {assertSafePath, checkedPath} from '../src/core/filesystem.js';
import {fromPortablePath, pathCrossesNestedProject} from '../src/core/path-policy.js';
import {projectProfiles} from '../src/core/profiles.js';
import {checkoutTrackedPathMatcher} from '../src/core/git.js';
import {isProfileRequest, isVaultRequest, type WorkspaceRequest} from '../src/core/requests.js';
import {VaultKeyring} from '../src/core/vault-keyring.js';
import {projectPaths, relativeProjectPath, resolveCurrentProject, getProjectBoundaries} from '../src/core/projects.js';
import {
	addWorkflow,
	checkProjectsWorkflow,
	workspaceWorkflow,
	transferWorkflow,
	vaultWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	projectWorkflow,
	pullWorkflow,
	restoreWorkflow,
	removeWorkflow,
	pushWorkflow,
	discoverWorkflow,
	registerWorkflow,
	cloneRepositoryWorkflow,
	configureRemoteWorkflow,
	repositoryInfoWorkflow,
} from '../src/core/workflows.js';
import {
	commands,
	lockedWorkspace,
	projectCheck,
	type Command,
	type HandleRequest,
	type Outcome,
	type ProjectCheck,
	type Progress,
	type Workspace,
} from './contracts.js';
import type {FormDrafts} from './drafts.js';
import {Operations, sameBinding, vaultView} from './operations.js';
import {DesktopStore, profileKey, windowFrame, workspaceWithKeys} from './state.js';
import {readWorkspaceFile} from './replacement.js';
import {reviewRemoval, startServices} from './services.js';

// Payload may itself be an .asar file. Use native filesystem semantics for the unpacked app.
process.noAsar = true;
const directory = path.dirname(fileURLToPath(import.meta.url));
const page = pathToFileURL(path.join(directory, 'index.html')).href;
let window: BrowserWindow | undefined;
let quitting = false;
let displayed: Workspace | null = null;
let drafts: FormDrafts;
let interrupted = false;
let services: Awaited<ReturnType<typeof startServices>>;
let progressSequence = 0;
let privateOperation = false;
function send(event: Progress) {
	if (event.kind === 'prompt') {
		if (event.prompt.kind === 'secret') privateOperation = true;
		drafts.prompt(event.prompt);
	}
	if (window && !window.webContents.isDestroyed() && !window.webContents.isCrashed()) {
		window.webContents.send('repo:progress', event, progressSequence + 1);
		progressSequence++;
	}
}
const vaultKeys = new VaultKeyring();
const operations = new Operations(send, vaultKeys);
const displayedProfiles = new Map<string, ProjectProfile[]>();
let displayedFiles:
	| {cwd: string; files: Map<string, {override: boolean; linked: boolean; missing: boolean}>}
	| undefined;
let changingWorkspace = false;
let watching: string | undefined;

function forgetView() {
	if (watching) unwatchFile(watching, checkBinding);
	watching = undefined;
	operations.forgetComparison();
	displayedProfiles.clear();
	displayedFiles = undefined;
	if (displayed?.vault) drafts.lock(displayed);
}

function forgetLibrary() {
	forgetView();
	vaultKeys.clear();
	if (displayed?.vault) displayed = lockedWorkspace(displayed);
}

// Start watching as soon as unlock succeeds. The result dialog itself can
// contain private filenames, before the renderer refreshes the catalog.
async function loadWorkspace(opened?: Workspace['vault'], signal?: AbortSignal) {
	if (!opened && operations.running) throw new Error('Finish the current operation first.');
	operations.forgetComparison();
	displayedFiles = undefined;
	const previous = displayed;
	const file = await readWorkspaceFile().catch(error => {
		forgetLibrary();
		if (opened) send({kind: 'locked'});
		throw error;
	});
	signal?.throwIfAborted();
	if ((!opened && operations.running) || displayed !== previous)
		throw new Error('Reload the workspace before continuing.');
	const changedMember = opened && (opened.id !== previous?.vault?.id || opened.member !== previous.vault.member);
	const next = file && vaultView(workspaceWithKeys(file, previous), changedMember ? null : previous, vaultKeys, opened);
	if (opened && (next?.vault?.id !== opened.id || next.vault.member !== opened.member || next.locked)) {
		forgetLibrary();
		send({kind: 'locked'});
		throw new Error('The workspace changed. Reload the library before continuing.');
	}
	if (previous?.key !== next?.key || next?.locked) forgetView();
	if (!next?.vault || next.locked) vaultKeys.clear();
	else if (!watching) {
		watching = getConfigPath();
		watchFile(watching, {persistent: false, interval: 1000}, checkBinding);
	}
	if (next && !next.locked) {
		const backup = services.store.lastBackup(next.key);
		if (backup) next.lastBackup = backup;
	}
	displayed = next;
	services.workspaceChanged(file);
	return displayed;
}

// The CLI can replace the configuration while a comparison or a review is open.
// Watch the path across atomic replacements, only while private files are visible.
async function checkBinding() {
	const previous = displayed;
	// Ignore our own configuration write, but keep watching during setup questions.
	const writing = () => changingWorkspace && !operations.awaitingAnswer;
	if (writing() || !previous?.vault || previous.locked) return;
	const file = await readWorkspaceFile().catch(() => null);
	if (
		writing() ||
		displayed !== previous ||
		(vaultKeys.has(previous.vault.id) && sameBinding(previous, file && activeConfig(file)))
	)
		return;
	revokeLibrary();
}

function revokeLibrary() {
	forgetLibrary();
	void operations.cancel();
	send({kind: 'locked'});
}

// Revoke the key synchronously, including an unlock or setup still in progress.
// A resume event also covers platforms that missed the suspend notification.
function lockForSleep() {
	if (privateOperation || (displayed?.vault && !displayed.locked)) revokeLibrary();
}

async function interruptWork(win: BrowserWindow) {
	drafts.interrupt();
	forgetLibrary();
	const outcome = await operations.cancel();
	// The renderer cannot show an unfinished private folder after it closes.
	if (outcome?.reason === 'partial output' && !win.isDestroyed())
		await dialog.showMessageBox(win, {
			type: 'warning',
			message: 'Check for unfinished changes before trying again.',
			detail: outcome.message ?? 'Cleanup could not finish. Check the destination for private files.',
			buttons: ['OK'],
		});
}

// The renderer can choose only a displayed workspace. Names and directories
// for new entries come from the main process's pending setup questions.
function workspaceRequest(value: unknown): WorkspaceRequest {
	if (value && typeof value === 'object' && 'workspace' in value) {
		const action = value.workspace;
		if (action === 'add' && Object.keys(value).length === 1) return {action};
		if (
			(action === 'switch' || action === 'rename' || action === 'archive' || action === 'unarchive') &&
			'target' in value &&
			typeof value.target === 'string' &&
			Object.keys(value).length === 2
		) {
			const target = value.target;
			if (displayed?.workspaces.some(entry => entry.name === target)) return {action, target};
		}
	}
	throw new Error('Invalid workspace request. Reload the workspace list.');
}

async function run(command: Command, project: unknown, request: unknown, recover: boolean): Promise<Outcome> {
	const owner = window!;
	if (command === 'lock') {
		forgetLibrary();
		if (displayed?.vault) send({kind: 'locked'});
		return {status: 'completed'};
	}
	if (command === 'checkProject') {
		const checks: (ProjectCheck | null)[] = [];
		const outcome = await operations.run(async ui => {
			if (!displayed) throw new Error('Reload the library before checking projects.');
			if (displayed.locked) throw new Error('Unlock the library before checking projects.');
			if (displayed.vault) {
				const file = await readWorkspaceFile();
				if (!sameBinding(displayed, file && activeConfig(file)))
					throw new Error('The workspace changed. Reload the library before checking projects.');
			}
			let selection: string[] | undefined;
			if (request !== undefined) {
				if (
					!request ||
					typeof request !== 'object' ||
					!('projects' in request) ||
					!Array.isArray(request.projects) ||
					!request.projects.every(id => typeof id === 'string')
				)
					throw new Error('Choose projects from this workspace.');
				selection = request.projects;
			}
			await checkProjectsWorkflow(
				ui,
				displayed,
				(id, result) => {
					checks.push(result ? projectCheck(result.rows, result.profile, profileKey(result.profileId)) : null);
					ui.progress?.(id);
				},
				selection ? {selection} : {},
			);
			return {};
		}, true);
		return outcome.status === 'failed' ? outcome : {...outcome, checks};
	}
	const browsing = command === 'list' || command === 'compareAll';
	return operations.run(
		async (ui, editing) => {
			privateOperation = command === 'vault';
			ui.onVaultSetup = () => {
				privateOperation = true;
			};
			const vault = command === 'vault' && isVaultRequest(request) && !('name' in request) ? request : undefined;
			if (command === 'vault' && !vault) throw new Error('Invalid encrypted library request.');
			if (
				displayed?.locked &&
				command !== 'workspace' &&
				command !== 'installUpdate' &&
				(!vault || 'file' in vault || vault.action === 'backup' || vault.action === 'verify')
			)
				throw new Error('Unlock the library before continuing.');
			// A fresh listing may reflect a CLI profile switch since the library last loaded.
			const projectForm = command === 'profile' || command === 'addRemote' || command === 'setUpstream';
			const restoreForm = editing || recover;
			const checkedFile = projectForm || restoreForm ? await readWorkspaceFile() : undefined;
			const fresh =
				checkedFile === undefined
					? displayed
					: checkedFile && vaultView(workspaceWithKeys(checkedFile, displayed), displayed, vaultKeys);
			drafts.begin(command, fresh, project, request, restoreForm);
			// An inline edit is bound to the fresh scope checked in begin. Only a
			// recovered draft also needs to match the workspace shown at restart.
			if (recover && !editing) drafts.validateRecovery(displayed);
			if (
				!browsing &&
				command !== 'repository' &&
				vault?.action !== 'info' &&
				vault?.action !== 'verify' &&
				!(command === 'profile' && isProfileRequest(request) && request.action === 'list')
			) {
				if (!editing) await services.store.begin(command);
				ui.signal?.throwIfAborted();
			}
			if (command === 'installUpdate') return services.install(ui);
			if (command === 'workspace') {
				if (!displayed) throw new Error('Set up your first library before adding a workspace.');
				const choice = workspaceRequest(request);
				const binding = await workspaceWorkflow(ui, choice, {cwd: homedir()}, displayed.workspaces);
				ui.signal?.throwIfAborted();
				if (binding) await loadWorkspace(binding, ui.signal);
				else if (choice.action === 'switch' || choice.action === 'add') forgetLibrary();
				displayedProfiles.clear();
				displayedFiles = undefined;
				return {};
			}
			if (command === 'exportWorkspace' || command === 'importWorkspace') {
				if (displayed?.vault) throw new Error('Use encrypted backups for this library.');
				await transferWorkflow(ui, command === 'exportWorkspace' ? 'export' : 'import', {cwd: homedir()}, displayed);
				if (command === 'importWorkspace') displayedProfiles.clear();
				else if (displayed) await services.store.recordBackup(displayed.key);
				return {};
			}
			const file = checkedFile === undefined ? await readWorkspaceFile() : checkedFile;
			const current = file && activeConfig(file);
			if (!sameBinding(current, displayed))
				throw new Error('The workspace changed. Reload the library before continuing.');
			if (vault && !('file' in vault)) {
				const binding = await vaultWorkflow(ui, vault, {cwd: homedir()}, displayed);
				ui.signal?.throwIfAborted();
				if (vault.action === 'backup' && displayed) await services.store.recordBackup(displayed.key);
				if (binding && vault.action !== 'backup' && vault.action !== 'verify') await loadWorkspace(binding, ui.signal);
				return {};
			}
			if (current) await assertCanonicalConfig(current);
			if (command === 'init') {
				if (current) throw new Error('A library is already configured. Reload the workspace.');
				const created = await initWorkflow(ui, {cwd: homedir(), reviewFolders: true});
				ui.signal?.throwIfAborted();
				if (created.vault) await loadWorkspace(created.vault, ui.signal);
				return {};
			}
			if (!current || !displayed) {
				throw new Error('The workspace changed. Reload the library before continuing.');
			}
			if (command === 'clone') return {project: await cloneRepositoryWorkflow(ui, current)};
			if (command === 'unarchiveProject') {
				if (!displayed.archivedCount || !current.archivedProjects?.length)
					throw new Error('Reload the library to check for archived projects.');
				const target = await ui.select(
					'Choose a project to unarchive',
					current.archivedProjects.map(id => ({value: id, label: id})),
				);
				await projectWorkflow(ui, {action: 'unarchive', target}, {}, current);
				return {project: target};
			}
			if (command === 'register') {
				const choice = await dialog.showOpenDialog(owner, {
					title: 'Choose Git projects in your worktree',
					defaultPath: current.worktreeRoot,
					properties: ['openDirectory', 'multiSelections', 'dontAddToRecent'],
				});
				if (choice.canceled || !choice.filePaths.length) throw new CancelledError();
				const selected = [...new Set(choice.filePaths)];
				const registered: string[] = [];
				try {
					for (const cwd of selected) {
						ui.signal?.throwIfAborted();
						await assertSafePath(current.worktreeRoot, cwd, {allowRoot: true, allowMissing: false});
						const root = await canonicalizePath(cwd);
						const selectedProject = {
							root,
							worktreeRoot: current.worktreeRoot,
							libraryRoot: current.libraryRoot,
							...(current.vault && {vault: current.vault}),
						};
						registered.push(await registerWorkflow(ui, {cwd, selectedProject}));
					}
				} catch (error) {
					if (registered.length)
						ui.warn(
							`${registered.length} of ${selected.length} projects registered before stopping. Completed registrations stay in place.`,
						);
					throw error;
				}
				return registered.length === 1 ? {project: registered[0]!} : {};
			}
			if (typeof project !== 'string' || !current.projects.includes(project) || !displayed.projects.includes(project))
				throw new Error('This project is no longer registered. Reload the library.');
			if (command === 'archiveProject' || command === 'recloneProject' || command === 'moveProject') {
				let result: string | undefined;
				if (command === 'moveProject') {
					const choice = await dialog.showOpenDialog(owner, {
						title: 'Choose the moved Git checkout in this worktree',
						defaultPath: current.worktreeRoot,
						properties: ['openDirectory', 'dontAddToRecent'],
					});
					if (choice.canceled || !choice.filePaths[0]) throw new CancelledError();
					const destination = relativeProjectPath(current, choice.filePaths[0]);
					result = await projectWorkflow(ui, {action: 'move', target: project, destination}, {}, current);
				} else {
					const action = command === 'archiveProject' ? 'archive' : 'reclone';
					result = await projectWorkflow(ui, {action, target: project}, {}, current);
				}
				displayedProfiles.clear();
				displayedFiles = undefined;
				return result ? {project: result} : {};
			}
			const cwd = projectPaths(current, project).worktreePath;
			await assertSafePath(current.worktreeRoot, cwd, {allowRoot: true, allowMissing: false});
			const root = await canonicalizePath(cwd);
			const seen = !browsing && displayedProfiles.get(cwd);
			const options = {
				cwd,
				selectedProject: {
					root,
					worktreeRoot: current.worktreeRoot,
					libraryRoot: current.libraryRoot,
					...(current.vault && {vault: current.vault}),
					...(seen && {activeProfile: seen.find(item => item.active)?.id ?? ''}),
					...(seen && (command === 'profile' || command === 'remove' || command === 'restore') && {profiles: seen}),
				},
			};
			ui.signal?.throwIfAborted();
			switch (command) {
				case 'vault':
					if (
						!current.vault ||
						!vault ||
						!('file' in vault) ||
						displayedFiles?.cwd !== cwd ||
						(vault.action === 'join'
							? vault.file !== ''
							: vault.action === 'sync' && !vault.file
								? ![...displayedFiles.files.values()].some(row => row.linked)
								: displayedFiles.files.get(vault.file)?.override !== false ||
									displayedFiles.files.get(vault.file)?.linked !== (vault.action !== 'share'))
					)
						throw new Error('Choose a saved file from the current project.');
					await vaultWorkflow(ui, vault, options, displayed);
					displayedFiles = undefined;
					return {};
				case 'repository': {
					const {profileId, ...details} = await repositoryInfoWorkflow(options, ui.signal, ui);
					return {repository: {...details, profileKey: profileKey(profileId)}};
				}
				case 'addRemote':
				case 'chooseRemote':
				case 'setUpstream':
					if (request !== undefined) {
						if (
							command !== 'chooseRemote' ||
							!request ||
							typeof request !== 'object' ||
							Object.keys(request).length !== 2 ||
							!('remote' in request) ||
							typeof request.remote !== 'string' ||
							!('address' in request) ||
							typeof request.address !== 'string'
						)
							throw new Error('Choose a fetch URL from repository settings.');
						await configureRemoteWorkflow(ui, command, options, {remote: request.remote, address: request.address});
					} else await configureRemoteWorkflow(ui, command, options);
					return {};
				case 'list':
				case 'compareAll': {
					displayedFiles = undefined;
					const {profile, rows, read} = await inspectProjectWorkflow(ui, options, command === 'compareAll');
					ui.signal?.throwIfAborted();
					displayedProfiles.set(cwd, profile.profiles);
					const overrides = new Set(profile.overrides);
					const files = new Map<string, {override: boolean; linked: boolean; missing: boolean}>();
					for (const row of rows)
						if (row.condition !== 'blocked' && row.condition !== 'tracked')
							files.set(row.file, {
								override: overrides.has(row.file),
								linked: !!row.linked,
								missing: row.condition === 'missing',
							});
					displayedFiles = {cwd, files};
					return {
						profile,
						inspection: {
							id: operations.presentComparison(read),
							rows,
							profileKey: profileKey(profile.profiles.find(item => item.active)?.id),
						},
					};
				}
				case 'profile':
					if (!isProfileRequest(request)) throw new Error('Invalid profile request.');
					await profileWorkflow(ui, request, options);
					return {};
				case 'remove':
				case 'restore': {
					if (command === 'restore' && request === undefined) return {summary: await restoreWorkflow(ui, options)};
					if (
						!request ||
						typeof request !== 'object' ||
						!('file' in request) ||
						typeof request.file !== 'string' ||
						Object.keys(request).length !== 1 ||
						displayedFiles?.cwd !== cwd
					)
						throw new Error('Choose a saved file from the current project.');
					const expected = displayedFiles.files.get(request.file);
					if (!expected) throw new Error('Reload the project and choose an available saved file.');
					displayedFiles = undefined;
					const summary =
						command === 'remove'
							? await removeWorkflow(ui, request.file, options, expected)
							: await restoreWorkflow(ui, options, [request.file], expected);
					return {summary};
				}
				case 'pull':
					return {summary: await pullWorkflow(ui, options)};
				case 'push':
					return {summary: await pushWorkflow(ui, false, options)};
				case 'discover':
					return {summary: await discoverWorkflow(ui, options)};
				case 'addFiles':
				case 'addFolder': {
					const folder = command === 'addFolder';
					const choice = await dialog.showOpenDialog(owner, {
						title: folder ? 'Choose a folder to store' : 'Choose files to store',
						defaultPath: cwd,
						properties: [
							folder ? 'openDirectory' : 'openFile',
							'multiSelections',
							'showHiddenFiles',
							'dontAddToRecent',
						],
					});
					if (choice.canceled || !choice.filePaths.length) throw new CancelledError();
					return {summary: await addWorkflow(ui, choice.filePaths, options)};
				}
			}
		},
		browsing || command === 'repository',
	);
}

// Only a native menu click can copy or reveal a checkout path. Recheck the
// displayed selection on the click because a menu can outlive a lock or switch.
function checkoutMenu(project: string, file?: string) {
	const owner = window;
	const workspace = displayed;
	const listing = displayedFiles;
	if (
		!workspace ||
		!owner ||
		workspace.locked ||
		operations.running ||
		typeof project !== 'string' ||
		!workspace.projects.includes(project)
	)
		return;
	const row = file !== undefined && typeof file === 'string' ? listing?.files.get(file) : undefined;
	if (file !== undefined && !row) return;
	const current = () =>
		window === owner &&
		!owner.isDestroyed() &&
		!operations.running &&
		displayed === workspace &&
		(file === undefined || listing === displayedFiles);
	const use = async (action: 'show' | 'copy' | 'relative') => {
		if (!current()) return;
		try {
			const state = await readWorkspaceFile();
			const config = state && activeConfig(state);
			if (!config || !sameBinding(config, workspace) || !config.projects.includes(project)) throw new Error();
			await assertCanonicalConfig(config);
			const root = projectPaths(config, project).worktreePath;
			await assertSafePath(config.worktreeRoot, root, {allowRoot: true, allowMissing: false});
			const context = await resolveCurrentProject(config, root);
			if (context.gitRoot !== root || context.relativePath !== project) throw new Error();
			let target = root;
			if (file !== undefined) {
				if (listing?.cwd !== root || !isDeepStrictEqual(projectProfiles(config, project), displayedProfiles.get(root)))
					throw new Error();
				const index = new Set<string>();
				const children = await getProjectBoundaries(config, project, undefined, context.nestedProjects, index);
				target = path.join(root, fromPortablePath(file));
				if (
					pathCrossesNestedProject(
						target,
						children.map(child => child.worktreePath),
					) ||
					(await checkoutTrackedPathMatcher(root, index))(file)
				)
					throw new Error();
				const {type} = await checkedPath(root, target, {rejectNested: true});
				if (type !== 'file' && !(type === 'missing' && action !== 'show')) throw new Error();
			}
			if (!isDeepStrictEqual(state, await readWorkspaceFile()) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target))
				throw new Error();
			if (!current()) return;
			if (action === 'show') shell.showItemInFolder(target);
			else clipboard.writeText(action === 'relative' ? (file ?? project) : target);
		} catch {
			if (current())
				await dialog.showMessageBox(owner, {
					type: 'warning',
					message: 'This checkout path is unavailable or has changed. Reload the project and try again.',
				});
		}
	};
	Menu.buildFromTemplate([
		{label: 'Show in folder', enabled: !row?.missing, click: () => void use('show')},
		{label: 'Copy checkout path', click: () => void use('copy')},
		{label: 'Copy relative path', click: () => void use('relative')},
	]).popup({window: owner});
}

// All renderer requests, including file previews and preferences, share the same origin check.
const handle: HandleRequest = (name, listener) => {
	ipcMain.handle('repo:' + name, (event, ...args: Parameters<typeof listener>) => {
		if (
			!window ||
			event.sender !== window.webContents ||
			event.senderFrame !== window.webContents.mainFrame ||
			event.senderFrame.url !== page
		) {
			throw new Error('Unexpected desktop window.');
		}
		if (
			services.restarting() &&
			['run', 'removeAppData', 'resetPreferences', 'savePreferences', 'edit', 'discardDraft'].includes(name)
		)
			throw new Error('An update restart is in progress.');
		return listener(...args);
	});
};

function createWindow() {
	const {store} = services;
	const areas = () => [
		screen.getPrimaryDisplay().workArea,
		...screen.getAllDisplays().map(display => display.workArea),
	];
	const win = new BrowserWindow({
		title: 'Repo Lib',
		...windowFrame(store.frame, areas()),
		backgroundColor: '#15181b',
		show: false,
		autoHideMenuBar: true,
		icon: path.join(directory, 'assets', 'icon.png'),
		webPreferences: {
			preload: path.join(directory, 'preload.cjs'),
			sandbox: true,
			nodeIntegration: false,
			contextIsolation: true,
			webviewTag: false,
		},
	});
	window = win;
	win.on('focus', checkBinding);
	win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
	win.webContents.on('will-navigate', event => event.preventDefault());
	win.webContents.on('will-attach-webview', event => event.preventDefault());
	let lastCrash = 0;
	win.webContents.on('render-process-gone', () => {
		if (closing || quitting || win.isDestroyed()) return;
		void store.note('renderer', 'failed');
		interrupted = true;
		void (async () => {
			await interruptWork(win);
			if (closing || quitting || win.isDestroyed()) return;
			displayed = null;
			displayedProfiles.clear();
			if (Date.now() - lastCrash < 30_000) {
				const {response} = await dialog.showMessageBox(win, {
					type: 'warning',
					message: 'Repo Lib stopped responding again.',
					detail:
						'Close this window or try to reopen it. Completed changes will remain. No operation will resume automatically.',
					buttons: ['Close', 'Reopen'],
					defaultId: 0,
					cancelId: 0,
				});
				if (win.isDestroyed() || closing || quitting) return;
				if (!response) {
					win.close();
					return;
				}
			}
			lastCrash = Date.now();
			await win.loadURL(page);
		})().catch(() => {
			if (!win.isDestroyed()) win.close();
		});
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const remember = () => {
		clearTimeout(timer);
		if (!win.isDestroyed() && !win.isMinimized() && !win.isFullScreen())
			void store.frameChanged({...win.getNormalBounds(), maximized: win.isMaximized()});
	};
	const schedule = () => {
		clearTimeout(timer);
		timer = setTimeout(remember, 300);
	};
	win.on('resize', schedule);
	win.on('move', schedule);
	win.on('maximize', schedule);
	win.on('unmaximize', schedule);
	const fit = () => {
		if (win.isDestroyed() || win.isFullScreen()) return;
		const {minWidth, minHeight, ...bounds} = windowFrame(
			{...win.getNormalBounds(), maximized: win.isMaximized()},
			areas(),
		);
		win.setMinimumSize(minWidth, minHeight);
		if (!win.isMaximized()) win.setBounds(bounds);
	};
	screen.on('display-removed', fit);
	screen.on('display-metrics-changed', fit);
	let closing = false,
		readyToClose = false;
	win.on('close', event => {
		if (readyToClose) return;
		event.preventDefault();
		if (closing) return;
		closing = true;
		remember();
		void (async () => {
			await interruptWork(win);
			await drafts.flush();
			if (quitting || process.platform !== 'darwin') await services.stopUpdates();
			await store.flush();
			if (store.pendingDraftRemoval && !win.isDestroyed()) {
				await store.saveDraft(null);
				if (store.pendingDraftRemoval && !win.isDestroyed())
					await dialog.showMessageBox(win, {
						type: 'warning',
						message: 'An older encrypted form may reappear on the next launch.',
						detail:
							'Repo Lib could not remove it from the desktop data folder. Check disk space and folder permissions, then discard the old draft. No operation will restart automatically.',
						buttons: ['Close'],
					});
			}
			readyToClose = true;
			if (quitting) app.quit();
			else if (!win.isDestroyed()) win.close();
		})();
	});
	win.on('closed', () => {
		clearTimeout(timer);
		screen.removeListener('display-removed', fit);
		screen.removeListener('display-metrics-changed', fit);
		forgetLibrary();
		window = undefined;
		displayed = null;
	});
	win.once('ready-to-show', () => {
		if (store.frame?.maximized) win.maximize();
		win.show();
		if (
			process.connected &&
			(app.commandLine.hasSwitch('update-restart') || app.commandLine.hasSwitch('update-failed'))
		)
			process.send?.('repo-lib-ready');
		if (app.commandLine.hasSwitch('update-failed'))
			void dialog.showMessageBox(win, {
				type: 'warning',
				message: 'The update could not be applied.',
				detail:
					'Repo Lib reopened your previous version. Check available disk space and installation permissions, then try again from Updates.',
				buttons: ['OK'],
			});
	});
	void win.loadURL(page);
}

app.setName('Repo Lib');
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on('before-quit', () => {
		quitting = true;
		vaultKeys.clear();
	});
	app.on('second-instance', () => {
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});
	app.whenReady().then(async () => {
		if (app.commandLine.hasSwitch('review-uninstall')) {
			const store = new DesktopStore(app.getPath('userData'));
			try {
				await store.load();
				await reviewRemoval(store);
			} catch {
				dialog.showErrorBox(
					'Repo Lib desktop data was kept',
					'The preferences file could not be safely removed. Your projects and library have not changed.',
				);
			}
			app.quit();
			return;
		}
		services = await startServices(
			handle,
			() => window,
			() => displayed,
			() => operations.running,
			send,
		);
		drafts = services.drafts;
		powerMonitor.on('suspend', lockForSleep);
		powerMonitor.on('resume', lockForSleep);
		session.defaultSession.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		const viewMenu: Electron.MenuItemConstructorOptions = {
			label: 'View',
			submenu: [{role: 'zoomIn'}, {role: 'zoomOut'}, {role: 'resetZoom'}],
		};
		Menu.setApplicationMenu(
			Menu.buildFromTemplate(
				process.platform === 'darwin'
					? [{role: 'appMenu'}, {role: 'editMenu'}, viewMenu, {role: 'windowMenu'}]
					: [{role: 'editMenu'}, viewMenu],
			),
		);
		handle('workspace', () => loadWorkspace());
		handle('recovery', () => {
			const {interrupted: command} = services.store;
			const draft = drafts.summary(displayed);
			const result = {...(draft && {draft}), interrupted: interrupted || !!command, ...(command && {command})};
			interrupted = false;
			return result;
		});
		handle('acknowledge', () => (operations.running ? undefined : services.store.acknowledge()));
		handle('discardDraft', async () => {
			if (operations.running || !drafts.summary(displayed)) return false;
			const {response} = await dialog.showMessageBox(window!, {
				type: 'warning',
				message: 'Discard the unfinished form?',
				detail: 'This clears the saved text. Your projects and files will stay untouched.',
				buttons: ['Cancel', 'Discard draft'],
				defaultId: 0,
				cancelId: 0,
			});
			if (!response || operations.running) return false;
			await drafts.discard();
			await services.store.acknowledge();
			return true;
		});
		handle('edit', (id, value) => {
			drafts.edit(id, value);
		});
		handle('run', async (command, project, request, recover) => {
			if (!commands.includes(command)) throw new Error('Unknown desktop command.');
			if (operations.running) throw new Error('Finish the current operation first.');
			const start = progressSequence;
			changingWorkspace =
				command === 'workspace' ||
				(command === 'vault' &&
					isVaultRequest(request) &&
					!('file' in request) &&
					request.action !== 'info' &&
					request.action !== 'verify' &&
					request.action !== 'backup');
			try {
				const result = await run(command, project, request, recover === true);
				drafts.finish(result);
				if (result.status !== 'completed' && (!displayed?.vault || displayed.locked)) vaultKeys.clear();
				// A library scan can visit hundreds of checkouts. Don't write a preference
				// file or evict prior diagnostics for each row in that read-only scan.
				if (command !== 'checkProject') void services.store.note(command, result.status, result.reason);
				if (progressSequence !== start) result.lastProgress = progressSequence;
				return result;
			} finally {
				privateOperation = false;
				changingWorkspace = false;
				void checkBinding();
			}
		});
		handle('answer', (id, value) => {
			return operations.answer(id, value, text => drafts.answered(id, text));
		});
		handle('compare', (id, file) => {
			return operations.compare(id, file);
		});
		handle('checkoutMenu', checkoutMenu);
		handle('forgetComparison', () => {
			operations.forgetComparison();
			displayedFiles = undefined;
		});
		handle('preview', (id, file) => {
			return operations.preview(id, file);
		});
		handle('cancel', () => {
			void operations.cancel();
		});
		handle('browse', async id => {
			const prompt = operations.directoryQuestion(id);
			if (!prompt) return null;
			const choice = await dialog.showOpenDialog(window!, {
				title: prompt.localRepository ? 'Choose a local Git repository' : prompt.message,
				properties: prompt.localRepository
					? ['openDirectory', 'dontAddToRecent']
					: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
			});
			return operations.directoryQuestion(id) === prompt && !choice.canceled ? (choice.filePaths[0] ?? null) : null;
		});
		createWindow();
		app.on('activate', () => {
			if (!window) createWindow();
		});
	});
	app.on('window-all-closed', () => {
		if (process.platform !== 'darwin') app.quit();
	});
}
