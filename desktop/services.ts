import {readFile} from 'node:fs/promises';
import {app, clipboard, dialog, shell, safeStorage, type BrowserWindow} from 'electron';
import {
	type ConfigFile,
	activeConfig,
	assertCanonicalConfig,
	needsProjectArchives,
	protectedWorkspaceRoots,
} from '../src/core/config.js';
import {isPathInside} from '../src/core/path-policy.js';
import {CancelledError, RecoveryRequiredError} from '../src/core/errors.js';
import type {WorkflowUi} from '../src/core/workflows.js';
import {
	canOpenWorkspace,
	cacheRelease,
	type InstallReceipt,
	installRelease,
	safeInstallParent,
	type WorkspaceBuild,
} from './installer.js';
import {
	canUpdate,
	desktopIncompatibility,
	latestRelease,
	repository,
	UpdateError,
	vaultFormat,
	projectFormat,
} from './releases.js';
import {
	applicationRoot,
	bindUpdate,
	discardUpdate,
	isStagedUpdate,
	readWorkspaceFile,
	updateTarget,
	workspaceSnapshot,
} from './replacement.js';
import {handoff} from './update-handoff.js';
import {FormDrafts} from './drafts.js';
import {Updater} from './updater.js';
import {DesktopStore, diagnosticText} from './state.js';
import type {Workspace, SupportPage, Progress, HandleRequest} from './contracts.js';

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

async function workspaceConfig() {
	const file = await readWorkspaceFile();
	if (file) await assertCanonicalConfig(activeConfig(file));
	return file;
}
async function compatibleWorkspace(build: WorkspaceBuild) {
	const incompatible = desktopIncompatibility(build.version);
	if (incompatible) throw new UpdateError(incompatible);
	const config = await workspaceConfig();
	if (config && needsProjectArchives(config) && build.projectFormat !== projectFormat)
		throw new UpdateError(
			'This build cannot confirm support for archived projects. Keep this copy or choose a compatible release.',
		);
	if (!canOpenWorkspace(config, build))
		throw new UpdateError(
			config && 'workspaces' in config
				? config.format === vaultFormat
					? 'This build cannot confirm support for encrypted libraries. Keep this copy or choose a compatible release.'
					: 'This build cannot confirm support for your workspace list. Keep this copy or choose a newer release.'
				: 'This build cannot read your profiles. Keep using this copy or choose a release that supports version 2 workspaces.',
		);
	return config;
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
			(await protectedWorkspaceRoots(config)).some(parent => isPathInside(parent, root, {allowEqual: true}))
		)
			throw new Error('The app data folder is inside the workspace.');
		return !running();
	});
}

export async function startServices(
	handle: HandleRequest,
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
	const currentApp = {executable: app.getPath('exe'), userData: app.getPath('userData'), version};
	const roots = async (config: ConfigFile | null) => [
		applicationRoot(currentApp.executable),
		...(await workspaceSnapshot(config)).roots,
	];
	const discard = async (receipt: InstallReceipt) => {
		try {
			await discardUpdate(currentApp, receipt, (await workspaceSnapshot(await workspaceConfig())).roots);
		} catch {
			throw new UpdateError('The prepared files changed or could not be removed. Check the update folder in app data.');
		}
	};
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
		async (channel, signal) => {
			const release = await latestRelease(channel, signal);
			return {...release, blocked: !canOpenWorkspace(await workspaceConfig(), release)};
		},
		async (release, signal, progress) => {
			const config = await compatibleWorkspace(release);
			signal.throwIfAborted();
			return cacheRelease(release, app.getPath('userData'), await roots(config), signal, progress);
		},
	);
	let installation: InstallReceipt | undefined;
	let restored = false;
	const previous = store.pendingInstall;
	if (
		previous &&
		app.isPackaged &&
		isStagedUpdate(previous, currentApp.userData) &&
		!(process.connected && app.commandLine.hasSwitch('update-failed')) &&
		canUpdate(version, previous.version)
	) {
		installation = previous;
		restored = true;
		updater.installed(previous);
	} else if (previous) {
		// An old, user-chosen installation remains independent. It must never
		// become an update source, a relaunch destination or a cleanup target.
		await store.rememberInstallation(null);
		if (
			process.connected &&
			isStagedUpdate(previous, currentApp.userData) &&
			((previous.version === version && app.commandLine.hasSwitch('update-restart')) ||
				app.commandLine.hasSwitch('update-failed'))
		)
			process.once('disconnect', () => void discard(previous).catch(() => {}));
	}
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

	handle('settings', (layout, selection) => {
		return store.migrate(layout, selection);
	});
	handle('savePreferences', async (value, answered) => {
		if (running()) throw new Error('Finish the current operation before changing settings.');
		const saving = store.setPreferences(value, answered === true);
		// Stop withdrawn permissions without waiting for the preferences write.
		updater.configure(store.preferences);
		return saving;
	});
	handle('resetPreferences', async () => {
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
	handle('removeAppData', async () => {
		if (running()) throw new Error('Finish the current operation before removing app data.');
		if (await reviewRemoval(store, owner(), running)) app.quit();
	});
	handle('saveSession', value => {
		return store.saveSession(value, workspace());
	});
	handle('updateStatus', () => {
		return updater.status;
	});
	handle('checkUpdates', () => {
		return updater.check();
	});
	handle('backgroundDownload', (version, action) => {
		if (version !== updater.available.version) throw new Error('The offered update changed. Check again.');
		if (action === 'start') updater.startDownload();
		else if (action === 'cancel') updater.cancelDownload();
		else if (action === 'discard' && !running()) updater.discardDownload();
		else throw new Error('Unknown download action.');
	});
	handle('dismissUpdate', () => {
		updater.dismiss();
	});
	handle('diagnostics', async action => {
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
	handle('support', async (page: SupportPage) => {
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
	handle('forgetInstalled', async version => {
		const installed = installation;
		if (!installed || running() || restarting || updater.status.installed !== version)
			throw new Error('Check the update again.');
		if (
			!(await confirm(
				'Discard this update?',
				`Remove the prepared update to Repo Lib ${installed.version}. Your current app and settings will stay in place.`,
				'Discard update',
			))
		)
			return;
		if (installation !== installed || running() || restarting || updater.status.installed !== version) return;
		installation = undefined;
		updater.installed();
		await store.rememberInstallation(null);
		await discard(installed);
		if (store.current.warning) throw new Error(store.current.warning);
	});

	handle('openInstalled', async offered => {
		const installed = installation;
		const valid = () =>
			!running() &&
			installation === installed &&
			updater.status.installed === offered &&
			owner()?.isDestroyed() === false;
		if (!installed || !valid() || restarting || !app.isPackaged) throw new Error('Check the update before restarting.');
		restarting = true;
		let pending: Awaited<ReturnType<typeof handoff>> | undefined;
		try {
			if (
				restored &&
				!(await confirm(
					'Replace this copy of Repo Lib and restart?',
					`The previously prepared update to ${installed.version} will replace Repo Lib ${version} at its current location. Your settings and shortcuts will stay in place.`,
					'Update and Restart',
				))
			)
				return;
			await drafts.checkRestart();
			const config = await compatibleWorkspace(installed);
			const plan = {
				...currentApp,
				receipt: installed,
				workspace: (await workspaceSnapshot(config)).stamp,
				customProfile: app.commandLine.hasSwitch('user-data-dir'),
			};
			if (!valid()) throw new Error('Check the update again.');
			pending = await handoff(plan);
			await drafts.checkRestart();
			if (
				!valid() ||
				!pending.ready() ||
				(await workspaceSnapshot(await compatibleWorkspace(installed))).stamp !== plan.workspace
			)
				throw new Error('The app or workspace changed. Check the update again.');
			// Older builds protect unknown preference fields by opening read-only.
			// Do not give them a pending receipt they cannot interpret.
			if (!pending.supportsReceipt) {
				await store.rememberInstallation(null);
				if (store.current.warning)
					throw new UpdateError(
						'The update reminder could not be cleared safely. Check app data permissions and try again.',
					);
			}
			const prepared = pending;
			app.once('will-quit', prepared.commit);
			installation = undefined;
			pending = undefined;
			app.quit();
		} finally {
			pending?.cancel();
			if (installation) restarting = false;
		}
	});

	async function install(ui: WorkflowUi) {
		const release = updater.available;
		const config = await compatibleWorkspace(release);
		const snapshot = await workspaceSnapshot(config);
		const parent = currentApp.userData;
		const protectedRoots = [applicationRoot(currentApp.executable), ...snapshot.roots];
		const approved = await safeInstallParent(parent, protectedRoots);
		const cached = updater.cached;
		const target = app.isPackaged ? await updateTarget(currentApp, snapshot.roots) : undefined;
		const warning =
			process.platform === 'win32'
				? 'Windows builds are unsigned.'
				: process.platform === 'darwin'
					? 'macOS builds are ad hoc signed and have no notarization.'
					: target?.owner
						? 'Your system package manager may request authorization.'
						: '';
		if (
			!(await ui.confirm(
				[
					`${cached ? 'Prepare the downloaded update to' : 'Download and prepare'} Repo Lib ${release.channel} ${release.version}?`,
					'Update and Restart will replace this app in place. Your settings and existing shortcuts will keep working. You can restart later.',
					warning,
				]
					.filter(Boolean)
					.join('\n'),
				'Prepare update',
			))
		)
			throw new CancelledError();
		if (!target) throw new UpdateError('Updates require a packaged copy of Repo Lib.');
		const stillCurrent = async () => {
			const now = await compatibleWorkspace(release);
			if (
				(await workspaceSnapshot(now)).stamp !== snapshot.stamp ||
				(await updateTarget(currentApp, snapshot.roots)).stamp !== target.stamp ||
				updater.available !== release ||
				updater.cached !== cached ||
				updater.status.download?.phase === 'downloading'
			)
				throw new UpdateError('The app, workspace or update changed. Check again.');
			ui.signal?.throwIfAborted();
		};
		await stillCurrent();
		const progress = (message: string) => send({kind: 'busy', message});
		const candidate = await installRelease(
			release,
			parent,
			protectedRoots,
			ui.signal!,
			progress,
			fetch,
			approved,
			cached,
		);
		let ready: InstallReceipt;
		try {
			await compatibleWorkspace(candidate);
			await stillCurrent();
			ready = await bindUpdate(candidate, target, release, ui.signal!, progress);
			await candidate.executable();
			await stillCurrent();
		} catch (cause) {
			try {
				await discard({...candidate, target: target.stamp});
			} catch {
				throw new RecoveryRequiredError(
					'Your running app is unchanged. Inspect the unfinished update folder before removing it.\n' +
						candidate.directory,
					ui.signal?.aborted ? 130 : 1,
					{cause},
				);
			}
			throw cause;
		}
		const old = installation;
		installation = ready;
		restored = false;
		updater.installed(ready);
		await store.rememberInstallation(ready);
		if (store.current.warning)
			ui.warn('The restart reminder could not be saved. Restart from this window to apply the update.');
		if (old) await discard(old).catch(() => ui.warn('A previous update could not be removed from app data.'));
		ui.success(
			`Repo Lib ${ready.version} is ready. Restart now to replace this app, or choose Later and return to Updates when you are ready.`,
		);
		return {installed: {version: ready.version}};
	}
	return {
		store,
		drafts,
		install,
		restarting: () => restarting,
		workspaceChanged: (file: ConfigFile | null) => updater.workspaceChanged(file),
		stopUpdates: () => updater.dispose(),
	};
}
