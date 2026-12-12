import {app, BrowserWindow, dialog, ipcMain, Menu, session} from 'electron';
import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {canonicalizePath, ConfigError, loadConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import {assertSafePath} from '../src/core/filesystem.js';
import {isProfileRequest} from '../src/core/profiles.js';
import {projectPaths} from '../src/core/projects.js';
import {
	addWorkflow,
	initWorkflow,
	projectFilesWorkflow,
	profileWorkflow,
	pullWorkflow,
	pushWorkflow,
	discoverWorkflow,
	registerWorkflow,
	cloneRepositoryWorkflow,
	configureRemoteWorkflow,
	repositoryInfoWorkflow,
} from '../src/core/workflows.js';
import {commands, type Command, type Workspace} from './contracts.js';
import {Operations} from './operations.js';

// Payload may itself be an .asar file. Use native filesystem semantics for the unpacked app.
process.noAsar = true;
const directory = path.dirname(fileURLToPath(import.meta.url));
const page = pathToFileURL(path.join(directory, 'index.html')).href;
let window: BrowserWindow | undefined;
let displayed: Workspace | null = null;
const operations = new Operations(event => {
	if (window && !window.webContents.isDestroyed()) window.webContents.send('repo:progress', event);
});

async function readWorkspace(): Promise<Workspace | null> {
	try {
		const {worktreeRoot, libraryRoot, projects} = await loadConfig();
		return {worktreeRoot, libraryRoot, projects};
	} catch (error) {
		if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') return null;
		throw error;
	}
}

const displayedProfiles = new Map<string, string>();
async function run(command: Command, project: unknown, request: unknown) {
	const owner = window!;
	return operations.run(
		async ui => {
			const current = await readWorkspace();
			if (command === 'init') {
				if (current) throw new Error('A library is already configured. Reload the workspace.');
				await initWorkflow(ui, {cwd: homedir()});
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
					properties: ['openDirectory'],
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
				cwd = projectPaths({...current, schemaVersion: 1}, project).worktreePath;
			}
			await assertSafePath(current.worktreeRoot, cwd, {allowRoot: true, allowMissing: false});
			const root = await canonicalizePath(cwd);
			const options = {
				cwd,
				selectedProject: {
					root,
					worktreeRoot: current.worktreeRoot,
					libraryRoot: current.libraryRoot,
					...(command !== 'list' && displayedProfiles.has(cwd) && {activeProfile: displayedProfiles.get(cwd)!}),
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
					await configureRemoteWorkflow(ui, command, options);
					return {};
				case 'list': {
					const result = await projectFilesWorkflow(ui, options);
					displayedProfiles.set(cwd, result.profile.profiles.find(profile => profile.active)?.id ?? '');
					return result;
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
		command === 'list' || command === 'repository',
	);
}

function trusted(event: Electron.IpcMainInvokeEvent) {
	if (
		!window ||
		event.sender !== window.webContents ||
		event.senderFrame !== window.webContents.mainFrame ||
		event.senderFrame.url !== page
	) {
		throw new Error('Unexpected desktop window.');
	}
}

function createWindow() {
	const win = new BrowserWindow({
		title: 'Repo Lib',
		width: 1220,
		height: 820,
		minWidth: 840,
		minHeight: 580,
		backgroundColor: '#17181c',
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
	win.webContents.on('render-process-gone', () => {
		void operations.cancel();
	});
	let closing = false;
	win.on('close', event => {
		if (operations.running) {
			event.preventDefault();
			if (!closing) {
				closing = true;
				void operations.cancel()?.finally(() => {
					if (!win.isDestroyed()) win.close();
				});
			}
		}
	});
	win.on('closed', () => {
		window = undefined;
		displayed = null;
	});
	win.once('ready-to-show', () => win.show());
	void win.loadURL(page);
}

app.setName('Repo Lib');
if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on('second-instance', () => {
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});
	app.whenReady().then(() => {
		session.defaultSession.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		Menu.setApplicationMenu(
			process.platform === 'darwin'
				? Menu.buildFromTemplate([{role: 'appMenu'}, {role: 'editMenu'}, {role: 'windowMenu'}])
				: null,
		);
		ipcMain.handle('repo:workspace', async event => {
			trusted(event);
			displayed = await readWorkspace();
			return displayed;
		});
		ipcMain.handle('repo:run', (event, command, project, request) => {
			trusted(event);
			if (!commands.includes(command)) throw new Error('Unknown desktop command.');
			return run(command, project, request);
		});
		ipcMain.handle('repo:answer', (event, id, value) => {
			trusted(event);
			return operations.answer(id, value);
		});
		ipcMain.handle('repo:preview', (event, id, file) => {
			trusted(event);
			return operations.preview(id, file);
		});
		ipcMain.handle('repo:cancel', event => {
			trusted(event);
			void operations.cancel();
		});
		ipcMain.handle('repo:browse', async (event, id) => {
			trusted(event);
			if (!operations.isDirectoryQuestion(id)) return null;
			const choice = await dialog.showOpenDialog(window!, {
				title: 'Choose a directory',
				properties: ['openDirectory', 'createDirectory'],
			});
			return operations.isDirectoryQuestion(id) && !choice.canceled ? (choice.filePaths[0] ?? null) : null;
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
