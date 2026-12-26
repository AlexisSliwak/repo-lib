import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {app, clipboard, dialog, ipcMain, shell, safeStorage, type BrowserWindow} from 'electron';
import {ConfigError, loadConfig} from '../src/core/config.js';
import {isPathInside} from '../src/core/path-policy.js';
import {CancelledError} from '../src/core/errors.js';
import type {WorkflowUi} from '../src/core/workflows.js';
import {cacheRelease, installation as reopenInstallation, installRelease, safeInstallParent} from './installer.js';
import {canUpdate, desktopIncompatibility, needsOlderWorkspace, repository, UpdateError} from './releases.js';
import {FormDrafts} from './drafts.js';
import {Updater} from './updater.js';
import {DesktopStore, diagnosticText} from './state.js';
import type {Workspace, SupportPage, Progress} from './contracts.js';

const supportUrls: Record<SupportPage, string> = {
	report:
		repository +
		'/issues/new?title=Bug%3A%20&body=What%20happened%3F%0A%0AHow%20can%20we%20reproduce%20it%3F%0A%0APlease%20remove%20all%20secrets%20and%20personal%20information.',
	suggest:
		repository +
		'/issues/new?title=Suggestion%3A%20&body=What%20would%20you%20like%20to%20do%3F%0A%0APlease%20omit%20all%20secrets%20and%20personal%20information.',
	guide: repository + '#desktop-app',
	releases: repository + '/releases',
};
type Installation = Awaited<ReturnType<typeof installRelease>>;

async function workspaceConfig() {
	try {
		return await loadConfig();
	} catch (error) {
		if (error instanceof ConfigError && error.code === 'CONFIG_NOT_FOUND') return null;
		throw error;
	}
}
async function compatibleWorkspace(version: string) {
	const incompatible = desktopIncompatibility(version);
	if (incompatible) throw new UpdateError(incompatible);
	const config = await workspaceConfig();
	if (config?.schemaVersion === 2 && needsOlderWorkspace(version))
		throw new UpdateError(
			'This build cannot read your profiles. Keep using this copy or choose a release that supports version 2 workspaces.',
		);
	return config;
}
function portableRoot() {
	return process.platform === 'darwin'
		? path.resolve(path.dirname(process.execPath), '../..')
		: path.dirname(process.execPath);
}

// The OS uninstaller uses the same review as Help & logs. No directory
// traversal, workspace cleanup, background checks or app launches are needed.
export async function reviewRemoval(store: DesktopStore, window?: BrowserWindow, running = () => false) {
	return store.remove(async () => {
		const options: Electron.MessageBoxOptions = {
			type: 'warning',
			message: 'Permanently delete Repo Lib desktop data for this account?',
			detail:
				'This removes preferences, pins, update choices, restart reminders, window and session state, the unfinished form and local diagnostics in repo-lib-desktop.json. Versions using this same desktop profile share these settings. Projects, workspace configuration, library files, backups and installed apps stay in place. This cannot be undone.',
			buttons: ['Keep data', window ? 'Delete data and quit' : 'Delete data'],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		};
		const {response} = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
		if (response !== 1 || running()) return false;
		const config = await workspaceConfig();
		const root = app.getPath('userData');
		if (
			config &&
			[config.libraryRoot, config.worktreeRoot].some(parent => isPathInside(parent, root, {allowEqual: true}))
		)
			throw new Error('The app data folder is inside the workspace.');
		return !running();
	});
}

export async function startServices(
	trusted: (event: Electron.IpcMainInvokeEvent) => void,
	owner: () => BrowserWindow | undefined,
	workspace: () => Workspace | null,
	running: () => boolean,
	send: (event: Progress) => void,
) {
	const store = new DesktopStore(app.getPath('userData'));
	await store.load();
	const drafts = new FormDrafts(store, safeStorage);
	await drafts.load();
	const {version} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
		version: string;
	};
	const roots = (config: Awaited<ReturnType<typeof workspaceConfig>>) => [
		portableRoot(),
		...(config ? [config.worktreeRoot, config.libraryRoot] : []),
	];
	let checking = false;
	const updater = new Updater(
		version,
		status => {
			const win = owner();
			if (win && !win.webContents.isDestroyed() && !win.webContents.isCrashed())
				win.webContents.send('repo:update', status);
			if (checking && status.phase !== 'idle' && status.phase !== 'checking' && !status.refreshing)
				void store.note('checkUpdate', status.phase === 'error' ? 'failed' : 'completed');
			checking = status.phase === 'checking' || !!status.refreshing;
		},
		undefined,
		async (release, signal, progress) => {
			const config = await compatibleWorkspace(release.version);
			signal.throwIfAborted();
			return cacheRelease(release, app.getPath('userData'), roots(config), signal, progress);
		},
	);
	let installation: Installation | undefined;
	let restored = false;
	const previous = store.pendingInstall;
	if (previous && canUpdate(version, previous.version)) {
		installation = reopenInstallation(previous);
		restored = true;
		updater.installed(previous.version);
	} else if (previous) await store.rememberInstallation(null);
	void store.note('launch', 'completed');
	updater.configure(store.preferences);
	app.once('before-quit', () => void updater.dispose());
	const confirm = async (message: string, detail: string, label: string) => {
		const {response} = await dialog.showMessageBox(owner()!, {
			type: 'warning',
			message,
			detail,
			buttons: ['Cancel', label],
			cancelId: 0,
			defaultId: 0,
			noLink: true,
		});
		return response === 1;
	};

	ipcMain.handle('repo:settings', (event, layout, selection) => {
		trusted(event);
		return store.migrate(layout, selection);
	});
	ipcMain.handle('repo:savePreferences', async (event, value, answered) => {
		trusted(event);
		if (running()) throw new Error('Finish the current operation before changing settings.');
		const saving = store.setPreferences(value, answered === true);
		// Stop withdrawn permissions without waiting for the preferences write.
		updater.configure(store.preferences);
		return saving;
	});
	ipcMain.handle('repo:resetPreferences', async event => {
		trusted(event);
		if (
			running() ||
			!(await confirm(
				'Restore default preferences?',
				'Reset appearance, pinned projects, review defaults, project overrides, shortcuts, startup and update preferences. Projects, saved files, profiles and backups stay untouched.',
				'Restore defaults',
			))
		)
			return null;
		const resetting = store.reset();
		updater.configure(store.preferences);
		return resetting;
	});
	ipcMain.handle('repo:removeAppData', async event => {
		trusted(event);
		if (running()) throw new Error('Finish the current operation before removing app data.');
		if (await reviewRemoval(store, owner(), running)) app.quit();
	});
	ipcMain.handle('repo:session', (event, value) => {
		trusted(event);
		return store.saveSession(value, workspace());
	});
	ipcMain.handle('repo:updateStatus', event => {
		trusted(event);
		return updater.status;
	});
	ipcMain.handle('repo:checkUpdates', event => {
		trusted(event);
		return updater.check();
	});
	ipcMain.handle('repo:backgroundDownload', (event, version, action) => {
		trusted(event);
		if (version !== updater.available.version) throw new Error('The offered update changed. Check again.');
		if (action === 'start') updater.startDownload();
		else if (action === 'cancel') updater.cancelDownload();
		else if (action === 'discard' && !running()) updater.discardDownload();
		else throw new Error('Unknown download action.');
	});
	ipcMain.handle('repo:dismissUpdate', event => {
		trusted(event);
		updater.dismiss();
	});
	ipcMain.handle('repo:downloadInstaller', async (event, version, name, digest) => {
		trusted(event);
		const release = updater.available;
		const asset = release.installers.find(item => item.name === name && item.digest === digest);
		if (release.version !== version || !asset || running())
			throw new Error('This installer is no longer offered. Check for updates again.');
		await compatibleWorkspace(release.version);
		if (updater.available !== release || running()) throw new Error('The update changed. Check again.');
		try {
			await shell.openExternal(asset.url);
		} catch {
			throw new Error(
				'The browser could not start the download. Open Releases and choose the installer for your system.',
			);
		}
	});
	ipcMain.handle('repo:diagnostics', async (event, action) => {
		trusted(event);
		if (action === 'clear') {
			if (
				await confirm(
					'Clear local diagnostics?',
					'This permanently removes the diagnostic history. Your workspace and files stay untouched.',
					'Clear log',
				)
			) {
				await store.clearLog();
				if (store.current.warning) throw new Error(store.current.warning);
			}
		} else if (action !== 'read' && action !== 'copy') throw new Error('Unknown diagnostics action.');
		const report = diagnosticText(store.log, version);
		if (action === 'copy') clipboard.writeText(report);
		return report;
	});
	ipcMain.handle('repo:support', async (event, page: SupportPage) => {
		trusted(event);
		if (typeof page !== 'string' || !Object.hasOwn(supportUrls, page)) throw new Error('Unknown help page.');
		try {
			await shell.openExternal(supportUrls[page]);
			void store.note('support', 'completed');
		} catch {
			void store.note('support', 'failed');
			throw new Error(`Open ${supportUrls[page].split('?')[0]} in your browser.`);
		}
	});
	let restarting = false;
	ipcMain.handle('repo:forgetInstalled', async (event, version) => {
		trusted(event);
		const installed = installation;
		if (!installed || running() || restarting || updater.status.installed !== version)
			throw new Error('Check the installed version again.');
		if (
			!(await confirm(
				'Forget this restart reminder?',
				`Repo Lib ${installed.version} will stay in its installation folder. You can install a fresh copy from Updates.`,
				'Forget reminder',
			))
		)
			return;
		if (installation !== installed || running() || restarting) return;
		installation = undefined;
		updater.installed();
		await store.rememberInstallation(null);
		if (store.current.warning) throw new Error(store.current.warning);
	});
	ipcMain.handle('repo:openInstalled', async (event, relaunch, version) => {
		trusted(event);
		const installed = installation;
		const valid = () => !running() && installation === installed && updater.status.installed === version;
		if (typeof relaunch !== 'boolean' || !installed || !valid() || restarting)
			throw new Error('Check the installed app before restarting.');
		restarting = true;
		try {
			if (
				relaunch &&
				restored &&
				!(await confirm(
					'Open this previously installed copy?',
					`Repo Lib ${installed.version}\n${installed.directory}\nOnly continue if this is the folder you chose when installing.`,
					'Update and Restart',
				))
			)
				return;
			if (relaunch) await drafts.checkRestart();
			const config = await compatibleWorkspace(installed.version);
			await safeInstallParent(installed.directory, [...roots(config), app.getPath('userData')]);
			const executable = await installed.executable();
			if (!valid()) throw new Error('Check the installed app before restarting.');
			if (!relaunch) {
				shell.showItemInFolder(installed.item);
				return;
			}
			const args = app.commandLine.hasSwitch('user-data-dir') ? ['--user-data-dir=' + app.getPath('userData')] : [];
			app.relaunch({execPath: executable, args});
			installation = undefined;
			app.quit();
		} finally {
			restarting = false;
		}
	});

	async function install(ui: WorkflowUi) {
		const release = updater.available;
		const config = await compatibleWorkspace(release.version);
		const choice = await dialog.showOpenDialog(owner()!, {
			title: 'Choose a parent folder for the new portable app',
			properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
		});
		const parent = choice.filePaths[0];
		if (choice.canceled || !parent) throw new CancelledError();
		const protectedRoots = [...roots(config), app.getPath('userData')];
		const cached = updater.cached;
		const approved = await safeInstallParent(parent, protectedRoots);
		const warning =
			process.platform === 'win32'
				? 'Windows builds are unsigned.'
				: process.platform === 'darwin'
					? 'macOS builds are ad hoc signed and have no notarization.'
					: '';
		if (
			!(await ui.confirm(
				[
					`${cached ? 'Install the downloaded' : 'Download and install'} Repo Lib ${release.channel} ${release.version} in a new folder inside “${parent}”?`,
					'Your current copy and shortcuts stay unchanged. Open the new copy to switch versions.',
					warning,
				]
					.filter(Boolean)
					.join('\n'),
				'Install update',
			))
		)
			throw new CancelledError();
		const now = await workspaceConfig();
		if (
			now?.worktreeRoot !== config?.worktreeRoot ||
			now?.libraryRoot !== config?.libraryRoot ||
			now?.schemaVersion !== config?.schemaVersion ||
			updater.available !== release ||
			updater.cached !== cached ||
			updater.status.download?.phase === 'downloading'
		)
			throw new Error('The workspace or update changed. Check again.');
		installation = await installRelease(
			release,
			parent,
			protectedRoots,
			ui.signal!,
			message => send({kind: 'busy', message}),
			fetch,
			approved,
			cached,
		);
		restored = false;
		updater.installed(installation.version);
		await store.rememberInstallation(installation);
		if (store.current.warning)
			ui.warn('Keep the installation folder. Restart will only be available from this window.');
		ui.success(
			`Installed in ${installation.directory}. Keep the folder together. Pin the new copy to use it for future launches.`,
		);
		return {installed: {directory: installation.directory, version: release.version}};
	}
	return {store, drafts, install, stopUpdates: () => updater.dispose()};
}
