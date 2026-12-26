import {app, BrowserWindow, dialog, ipcMain, Menu, screen, session} from 'electron';
import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {type ProjectProfile, activeConfig, assertCanonicalConfig, canonicalizePath} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {assertSafePath} from '../src/core/filesystem.js';
import {isProfileRequest, type WorkspaceRequest} from '../src/core/requests.js';
import {projectPaths} from '../src/core/projects.js';
import {
	addWorkflow,
	checkProjectsWorkflow,
	workspaceWorkflow,
	transferWorkflow,
	initWorkflow,
	inspectProjectWorkflow,
	profileWorkflow,
	pullWorkflow,
	pushWorkflow,
	discoverWorkflow,
	registerWorkflow,
	cloneRepositoryWorkflow,
	configureRemoteWorkflow,
	repositoryInfoWorkflow,
} from '../src/core/workflows.js';
import {
	commands,
	projectCheck,
	type Command,
	type HandleRequest,
	type ProjectCheck,
	type Progress,
	type Workspace,
} from './contracts.js';
import type {FormDrafts} from './drafts.js';
import {Operations} from './operations.js';
import {DesktopStore, profileKey, windowFrame, workspaceWithKeys} from './state.js';
import {readWorkspaceFile, reviewRemoval, startServices} from './services.js';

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
function send(event: Progress) {
	if (event.kind === 'prompt') drafts.prompt(event.prompt);
	if (window && !window.webContents.isDestroyed() && !window.webContents.isCrashed())
		window.webContents.send('repo:progress', event);
}
const operations = new Operations(send);

async function interruptWork(win: BrowserWindow) {
	drafts.interrupt();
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

const displayedProfiles = new Map<string, ProjectProfile[]>();
async function run(command: Command, project: unknown, request: unknown, recover: boolean) {
	const owner = window!;
	if (command === 'checkProject') {
		const checks: (ProjectCheck | null)[] = [];
		const outcome = await operations.run(async ui => {
			if (!displayed) throw new Error('Reload the library before checking projects.');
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
		async ui => {
			// A fresh listing may reflect a CLI profile switch since the library last loaded.
			const projectForm = command === 'profile' || command === 'addRemote' || command === 'setUpstream';
			const checkedFile = projectForm || recover ? await readWorkspaceFile() : undefined;
			const fresh = checkedFile === undefined ? displayed : checkedFile && workspaceWithKeys(checkedFile, displayed);
			drafts.begin(command, recover ? displayed : fresh, project, request, recover);
			if (recover) drafts.validateRecovery(fresh);
			if (
				!browsing &&
				command !== 'repository' &&
				!(command === 'profile' && isProfileRequest(request) && request.action === 'list')
			) {
				await services.store.begin(command);
				ui.signal?.throwIfAborted();
			}
			if (command === 'installUpdate') return services.install(ui);
			if (command === 'workspace') {
				if (!displayed) throw new Error('Set up your first library before adding a workspace.');
				await workspaceWorkflow(ui, workspaceRequest(request), {cwd: homedir()}, displayed.workspaces);
				displayedProfiles.clear();
				return {};
			}
			if (command === 'exportWorkspace' || command === 'importWorkspace') {
				await transferWorkflow(ui, command === 'exportWorkspace' ? 'export' : 'import', {cwd: homedir()}, displayed);
				if (command === 'importWorkspace') displayedProfiles.clear();
				return {};
			}
			const file = checkedFile === undefined ? await readWorkspaceFile() : checkedFile;
			const current = file && activeConfig(file);
			if (current) await assertCanonicalConfig(current);
			if (command === 'init') {
				if (current) throw new Error('A library is already configured. Reload the workspace.');
				await initWorkflow(ui, {cwd: homedir(), reviewFolders: true});
				return {};
			}
			if (
				!current ||
				!displayed ||
				displayed.libraryRoot !== current.libraryRoot ||
				displayed.worktreeRoot !== current.worktreeRoot
			) {
				throw new Error('The workspace changed. Reload the library before continuing.');
			}
			if (command === 'clone') return {project: await cloneRepositoryWorkflow(ui, current)};
			let cwd: string;
			if (command === 'register') {
				const choice = await dialog.showOpenDialog(owner, {
					title: 'Choose a Git project in your worktree',
					defaultPath: current.worktreeRoot,
					properties: ['openDirectory', 'dontAddToRecent'],
				});
				if (choice.canceled || !choice.filePaths[0]) throw new CancelledError();
				cwd = choice.filePaths[0];
			} else {
				if (
					typeof project !== 'string' ||
					!current.projects.includes(project) ||
					!displayed.projects.includes(project)
				) {
					throw new Error('This project is no longer registered. Reload the library.');
				}
				cwd = projectPaths(current, project).worktreePath;
			}
			await assertSafePath(current.worktreeRoot, cwd, {allowRoot: true, allowMissing: false});
			const root = await canonicalizePath(cwd);
			const seen = !browsing && displayedProfiles.get(cwd);
			const options = {
				cwd,
				selectedProject: {
					root,
					worktreeRoot: current.worktreeRoot,
					libraryRoot: current.libraryRoot,
					...(seen && {activeProfile: seen.find(item => item.active)?.id ?? ''}),
					...(seen && command === 'profile' && {profiles: seen}),
				},
			};
			ui.signal?.throwIfAborted();
			switch (command) {
				case 'register':
					return {project: await registerWorkflow(ui, options)};
				case 'repository':
					return {repository: await repositoryInfoWorkflow(options, ui.signal)};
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
					const {profile, rows, read} = await inspectProjectWorkflow(ui, options, command === 'compareAll');
					displayedProfiles.set(cwd, profile.profiles);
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
		window = undefined;
		displayed = null;
		displayedProfiles.clear();
		operations.forgetComparison();
	});
	win.once('ready-to-show', () => {
		if (store.frame?.maximized) win.maximize();
		win.show();
	});
	void win.loadURL(page);
}

app.setName('Repo Lib');
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on('before-quit', () => {
		quitting = true;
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
		session.defaultSession.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		Menu.setApplicationMenu(
			process.platform === 'darwin'
				? Menu.buildFromTemplate([{role: 'appMenu'}, {role: 'editMenu'}, {role: 'windowMenu'}])
				: null,
		);
		handle('workspace', async () => {
			operations.forgetComparison();
			const file = await readWorkspaceFile();
			const next = file && workspaceWithKeys(file, displayed);
			if (displayed?.key !== next?.key) displayedProfiles.clear();
			displayed = next;
			services.workspaceChanged(file);
			return displayed;
		});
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
		handle('run', (command, project, request, recover) => {
			if (!commands.includes(command)) throw new Error('Unknown desktop command.');
			if (operations.running) throw new Error('Finish the current operation first.');
			return run(command, project, request, recover === true).then(result => {
				drafts.finish(result);
				// A library scan can visit hundreds of checkouts. Don't write a preference
				// file or evict prior diagnostics for each row in that read-only scan.
				if (command !== 'checkProject') void services.store.note(command, result.status, result.reason);
				return result;
			});
		});
		handle('answer', (id, value) => {
			if (!operations.answer(id, value)) return false;
			drafts.answered(id, value);
			return true;
		});
		handle('compare', (id, file) => {
			return operations.compare(id, file);
		});
		handle('forgetComparison', () => {
			operations.forgetComparison();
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
