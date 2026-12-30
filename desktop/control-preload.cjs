const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktopLocale', {
  get: () => ipcRenderer.sendSync('desktop:locale'),
  set: lang => ipcRenderer.sendSync('desktop:locale', lang),
})

// No paths, commands or arbitrary IPC channels are accepted from the control window.
contextBridge.exposeInMainWorld('desktopControl', {
  rendererState: () => ipcRenderer.invoke('desktop:renderer-state'),
  vtsSetupState: () => ipcRenderer.invoke('desktop:vts-setup-state'),
  changeVtsModel: action => ipcRenderer.invoke('desktop:vts-model-change', action),
  vtsProfiles: edit => ipcRenderer.invoke('desktop:vts-profiles', edit),
  previewVts: (id, port, mode, choice) => ipcRenderer.invoke('desktop:vts-setup-preview', id, port, mode, choice),
  cancelVts: id => ipcRenderer.send('desktop:vts-setup-cancel', id),
  switchRenderer: (renderer, setupId, nativeStart) => {
    if (renderer !== 'live2d' && renderer !== 'vts') {
      return Promise.reject(new Error('Invalid renderer'))
    }
    return ipcRenderer.invoke('desktop:switch-renderer', renderer, setupId, nativeStart)
  },
})

// Electron's page close can destroy the control without BrowserWindow's cancellable close event.
// Pass only a fixed request so the desktop can release capture before hiding or quitting.
contextBridge.executeInMainWorld({
  func: close => { window.close = close },
  args: [() => ipcRenderer.send('desktop:close-control')],
})
