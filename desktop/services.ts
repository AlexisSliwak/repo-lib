import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {app, clipboard, dialog, ipcMain, shell, type BrowserWindow} from 'electron';
import {ConfigError, loadConfig} from '../src/core/config.js';
import {CancelledError} from '../src/core/errors.js';
import type {WorkflowUi} from '../src/core/workflows.js';
import {installRelease, safeInstallParent} from './installer.js';
import {needsOlderWorkspace, repository} from './releases.js';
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
function portableRoot() {
	return process.platform === 'darwin'
		? path.resolve(path.dirname(process.execPath), '../..')
		: path.dirname(process.execPath);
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
	const {version} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
		version: string;
	};
	let checking = false;
	const updater = new Updater(version, status => {
		const win = owner();
		if (win && !win.webContents.isDestroyed()) win.webContents.send('repo:update', status);
		if (checking && status.phase !== 'idle' && status.phase !== 'checking')
			void store.note('checkUpdate', status.phase === 'error' ? 'failed' : 'completed');
		checking = status.phase === 'checking';
	});
	void store.note('launch', 'completed');
	updater.configure(store.preferences);
	app.once('before-quit', () => updater.dispose());
	let installation: Installation | undefined;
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
	ipcMain.handle('repo:savePreferences', async (event, value) => {
		trusted(event);
		if (running()) throw new Error('Finish the current operation before changing settings.');
		const result = await store.setPreferences(value);
		updater.configure(result.preferences);
		return result;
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
		const result = await store.reset();
		updater.configure(result.preferences);
		return result;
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
	ipcMain.handle('repo:dismissUpdate', event => {
		trusted(event);
		updater.dismiss();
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
	ipcMain.handle('repo:openInstalled', async (event, relaunch) => {
		trusted(event);
		const installed = installation;
		if (typeof relaunch !== 'boolean' || !installed || running()) throw new Error('Finish installing an update first.');
		if (!relaunch) {
			shell.showItemInFolder(installed.item);
			return;
		}
		if ((await workspaceConfig())?.schemaVersion === 2 && needsOlderWorkspace(installed.version))
			throw new Error(
				'This build cannot read your profiles. Use a separate workspace or wait for a newer Stable release.',
			);
		const executable = await installed.executable();
		if (running() || installation !== installed) throw new Error('Check the installed app before restarting.');
		app.relaunch({execPath: executable, args: []});
		installation = undefined;
		app.quit();
	});

	async function install(ui: WorkflowUi) {
		const release = updater.available;
		const config = await workspaceConfig();
		const compatible = config?.schemaVersion !== 2 || !needsOlderWorkspace(release.version);
		const choice = await dialog.showOpenDialog(owner()!, {
			title: 'Choose a parent folder for the new portable app',
			properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
		});
		const parent = choice.filePaths[0];
		if (choice.canceled || !parent) throw new CancelledError();
		const protectedRoots = [
			portableRoot(),
			app.getPath('userData'),
			...(config ? [config.worktreeRoot, config.libraryRoot] : []),
		];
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
					`Download and install Repo Lib ${release.channel} ${release.version} in a new folder inside “${parent}”?`,
					'Your current copy and shortcuts stay unchanged. Open the new copy to switch versions.',
					!compatible
						? 'This older build cannot open this workspace. Use a separate configuration, library and worktree.'
						: '',
					warning,
				]
					.filter(Boolean)
					.join('\n'),
				compatible ? 'Install update' : 'Install separately',
			))
		)
			throw new CancelledError();
		const now = await workspaceConfig();
		if (
			now?.worktreeRoot !== config?.worktreeRoot ||
			now?.libraryRoot !== config?.libraryRoot ||
			now?.schemaVersion !== config?.schemaVersion ||
			updater.available.archive.digest !== release.archive.digest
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
		);
		ui.success(
			`Installed in ${installation.directory}. Keep the folder together. Pin the new copy to use it for future launches.`,
		);
		return {installed: {directory: installation.directory, version: release.version, compatible}};
	}
	return {store, install};
}
