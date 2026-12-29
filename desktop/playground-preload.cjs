const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktopLocale', {
  get: () => ipcRenderer.sendSync('desktop:locale'),
  set: lang => ipcRenderer.sendSync('desktop:locale', lang),
})
contextBridge.exposeInMainWorld('playground', {
  start: options => ipcRenderer.invoke('test:start', options),
  send: (id, action) => ipcRenderer.invoke('test:send', id, action),
  subscribe(callback) {
    const listener = (_, ...args) => callback(...args)
    ipcRenderer.on('test:state', listener)
    return () => ipcRenderer.removeListener('test:state', listener)
  },
})
