const { contextBridge, ipcRenderer } = require('electron');

const params = new URLSearchParams(location.search);
const lang = params.get('lang');
if (['zh-CN', 'en'].includes(lang)) localStorage.setItem('morphogem.locale', lang);

contextBridge.exposeInMainWorld('morphogemDesktop', {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  switchTab: (tab) => ipcRenderer.invoke('desktop:switch-tab', tab),
  switchWorkspaceMode: (mode) => ipcRenderer.invoke('desktop:switch-workspace-mode', mode),
  openProjectsDir: () => ipcRenderer.invoke('desktop:open-projects'),
  chooseProjectsDir: () => ipcRenderer.invoke('desktop:choose-projects'),
  projectLibrary: (action, id, recent) => ipcRenderer.invoke('desktop:project-library', action, id, recent),
  libraryScope: params.get('library') || '',
  showRecent: params.get('recent') === '1',
  setLocale: locale => ipcRenderer.send('desktop:locale', locale),
  onManageProjects: cb => { ipcRenderer.on('desktop:manage-projects', () => cb()); },
  openDownloadsDir: () => ipcRenderer.invoke('desktop:open-downloads'),
  chooseDownloadsDir: () => ipcRenderer.invoke('desktop:choose-downloads'),
  openModsDir: () => ipcRenderer.invoke('desktop:open-mods'),
  chooseBlenderExe: () => ipcRenderer.invoke('desktop:choose-blender'),
  notifyBlenderUpdated: (blenderPath) => ipcRenderer.invoke('desktop:notify-blender-updated', blenderPath),
  chooseAgyExe: () => ipcRenderer.invoke('desktop:choose-agy'),
  notifyAgyUpdated: (agyPath) => ipcRenderer.invoke('desktop:notify-agy-updated', agyPath),
  checkUpdates: () => ipcRenderer.invoke('desktop:check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('desktop:download-update'),
  quitAndInstallUpdate: () => ipcRenderer.invoke('desktop:install-update'),
  revealLastDownload: () => ipcRenderer.invoke('desktop:reveal-last-download'),
  copyMcpConfig: () => ipcRenderer.invoke('desktop:copy-mcp-config'),
  reloadActive: () => ipcRenderer.invoke('desktop:reload-active'),
  checkTripo: () => ipcRenderer.invoke('desktop:check-tripo'),
  onState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('desktop:state', handler);
    return () => ipcRenderer.removeListener('desktop:state', handler);
  },
  onWorkspaceMode: (cb) => {
    const handler = (_event, mode) => cb(mode);
    ipcRenderer.on('desktop:workspace-mode', handler);
    return () => ipcRenderer.removeListener('desktop:workspace-mode', handler);
  },
});
