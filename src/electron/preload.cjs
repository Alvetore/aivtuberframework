const { contextBridge, ipcRenderer } = require('electron');

const api = {
  app: {
    version: () => ipcRenderer.invoke('app:version'),
    userData: () => ipcRenderer.invoke('app:userData'),
  },
  twitch: {
    login: () => ipcRenderer.invoke('twitch:login'),
  },
  avatar: {
    openWindow: () => ipcRenderer.invoke('avatar:open-window'),
    closeWindow: () => ipcRenderer.invoke('avatar:close-window'),
    isOpen: () => ipcRenderer.invoke('avatar:is-open'),
    selectModel: () => ipcRenderer.invoke('avatar:select-model'),
  },
};

contextBridge.exposeInMainWorld('studioShortcuts', {
  enable: enabled => ipcRenderer.invoke('studio:shortcuts', enabled),
  listen: callback => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('studio:shortcut', listener);
    return () => ipcRenderer.removeListener('studio:shortcut', listener);
  },
});
contextBridge.exposeInMainWorld('appInfo', api.app);
contextBridge.exposeInMainWorld('twitchAuth', api.twitch);
contextBridge.exposeInMainWorld('avatarControl', api.avatar);
