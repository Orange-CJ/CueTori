const { contextBridge, ipcRenderer } = require('electron')

// No paths, commands or arbitrary IPC channels are accepted from the control window.
contextBridge.exposeInMainWorld('desktopControl', {
  rendererState: () => ipcRenderer.invoke('desktop:renderer-state'),
  switchRenderer: renderer => {
    if (renderer !== 'live2d' && renderer !== 'vts') {
      return Promise.reject(new Error('Invalid renderer'))
    }
    return ipcRenderer.invoke('desktop:switch-renderer', renderer)
  },
})

// Electron's page close can destroy the control without BrowserWindow's cancellable close event.
// Pass only a fixed request so the desktop can release capture before hiding or quitting.
contextBridge.executeInMainWorld({
  func: close => { window.close = close },
  args: [() => ipcRenderer.send('desktop:close-control')],
})
