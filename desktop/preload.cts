import type {DesktopApi} from './contracts.js';
// Sandboxed preloads can require Electron but cannot import local runtime modules.
const {contextBridge, ipcRenderer} = require('electron') as typeof import('electron');
const api: DesktopApi = {
	workspace: () => ipcRenderer.invoke('repo:workspace'),
	run: (command, project, request) => ipcRenderer.invoke('repo:run', command, project, request),
	answer: (id, value) => ipcRenderer.invoke('repo:answer', id, value),
	preview: (id, file) => ipcRenderer.invoke('repo:preview', id, file),
	browse: id => ipcRenderer.invoke('repo:browse', id),
	cancel: () => ipcRenderer.invoke('repo:cancel'),
	onProgress: listener => {
		const receive = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]) => listener(progress);
		ipcRenderer.on('repo:progress', receive);
		return () => ipcRenderer.removeListener('repo:progress', receive);
	},
};
contextBridge.exposeInMainWorld('repoLib', api);
