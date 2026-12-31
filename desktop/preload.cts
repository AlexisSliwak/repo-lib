import type {DesktopApi, Outcome} from './contracts.js';
// Sandboxed preloads can require Electron but cannot import local runtime modules.
const {contextBridge, ipcRenderer} = require('electron') as typeof import('electron');

// A reply to invoke can arrive ahead of the final send. Keep the operation
// open until its last message has reached this window, without resending it.
let received = 0;
ipcRenderer.on('repo:progress', (_event, _value, sequence: number) => {
	received = sequence;
});

async function run(...args: Parameters<DesktopApi['run']>): Promise<Outcome> {
	const {lastProgress, ...result}: Outcome = await ipcRenderer.invoke('repo:run', ...args);
	if (lastProgress !== undefined && received < lastProgress) {
		await new Promise<void>(resolve => {
			const check = () => {
				if (received < lastProgress) return;
				ipcRenderer.removeListener('repo:progress', check);
				resolve();
			};
			ipcRenderer.on('repo:progress', check);
		});
	}
	return result;
}

const api: DesktopApi = {
	settings: (layout, selection) => ipcRenderer.invoke('repo:settings', layout, selection),
	savePreferences: (preferences, answered) => ipcRenderer.invoke('repo:savePreferences', preferences, answered),
	resetPreferences: () => ipcRenderer.invoke('repo:resetPreferences'),
	removeAppData: () => ipcRenderer.invoke('repo:removeAppData'),
	saveSession: value => ipcRenderer.invoke('repo:saveSession', value),
	updateStatus: () => ipcRenderer.invoke('repo:updateStatus'),
	checkUpdates: () => ipcRenderer.invoke('repo:checkUpdates'),
	backgroundDownload: (version, action) => ipcRenderer.invoke('repo:backgroundDownload', version, action),
	dismissUpdate: () => ipcRenderer.invoke('repo:dismissUpdate'),
	downloadInstaller: (version, name, digest) => ipcRenderer.invoke('repo:downloadInstaller', version, name, digest),
	forgetInstalled: version => ipcRenderer.invoke('repo:forgetInstalled', version),
	openInstalled: (relaunch, version) => ipcRenderer.invoke('repo:openInstalled', relaunch, version),
	onUpdate: listener => {
		const receive = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
		ipcRenderer.on('repo:update', receive);
		return () => ipcRenderer.removeListener('repo:update', receive);
	},
	support: page => ipcRenderer.invoke('repo:support', page),
	diagnostics: action => ipcRenderer.invoke('repo:diagnostics', action),
	workspace: () => ipcRenderer.invoke('repo:workspace'),
	run,
	recovery: () => ipcRenderer.invoke('repo:recovery'),
	acknowledge: () => ipcRenderer.invoke('repo:acknowledge'),
	discardDraft: () => ipcRenderer.invoke('repo:discardDraft'),
	edit: (id, value) => ipcRenderer.invoke('repo:edit', id, value),
	answer: (id, value) => ipcRenderer.invoke('repo:answer', id, value),
	preview: (id, file) => ipcRenderer.invoke('repo:preview', id, file),
	compare: (id, file) => ipcRenderer.invoke('repo:compare', id, file),
	checkoutMenu: (project, file) => ipcRenderer.invoke('repo:checkoutMenu', project, file),
	forgetComparison: () => ipcRenderer.invoke('repo:forgetComparison'),
	browse: id => ipcRenderer.invoke('repo:browse', id),
	cancel: () => ipcRenderer.invoke('repo:cancel'),
	onProgress: listener => {
		const receive = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]) => listener(progress);
		ipcRenderer.on('repo:progress', receive);
		return () => ipcRenderer.removeListener('repo:progress', receive);
	},
};
contextBridge.exposeInMainWorld('repoLib', api);
