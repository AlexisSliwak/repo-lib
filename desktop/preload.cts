import type {DesktopApi} from './contracts.js';
// Sandboxed preloads can require Electron but cannot import local runtime modules.
const {contextBridge, ipcRenderer} = require('electron') as typeof import('electron');
const api: DesktopApi = {
	settings: (layout, selection) => ipcRenderer.invoke('repo:settings', layout, selection),
	savePreferences: preferences => ipcRenderer.invoke('repo:savePreferences', preferences),
	resetPreferences: () => ipcRenderer.invoke('repo:resetPreferences'),
	saveSession: value => ipcRenderer.invoke('repo:session', value),
	updateStatus: () => ipcRenderer.invoke('repo:updateStatus'),
	checkUpdates: () => ipcRenderer.invoke('repo:checkUpdates'),
	dismissUpdate: () => ipcRenderer.invoke('repo:dismissUpdate'),
	openInstalled: relaunch => ipcRenderer.invoke('repo:openInstalled', relaunch),
	onUpdate: listener => {
		const receive = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
		ipcRenderer.on('repo:update', receive);
		return () => ipcRenderer.removeListener('repo:update', receive);
	},
	support: page => ipcRenderer.invoke('repo:support', page),
	diagnostics: action => ipcRenderer.invoke('repo:diagnostics', action),
	workspace: () => ipcRenderer.invoke('repo:workspace'),
	run: (command, project, request) => ipcRenderer.invoke('repo:run', command, project, request),
	answer: (id, value) => ipcRenderer.invoke('repo:answer', id, value),
	preview: (id, file) => ipcRenderer.invoke('repo:preview', id, file),
	compare: (id, file) => ipcRenderer.invoke('repo:compare', id, file),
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
