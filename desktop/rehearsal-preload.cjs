const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktopLocale', {
  get: () => ipcRenderer.sendSync('desktop:locale'),
  set: lang => ipcRenderer.sendSync('desktop:locale', lang),
})

// The main process owns file selection, URLs, the trial sentence and the configuration.
contextBridge.exposeInMainWorld('rehearsal', {
  check: () => ipcRenderer.invoke('rehearsal:check'),
  voice: () => ipcRenderer.invoke('rehearsal:voice'),
  ...(!process.argv.includes('--make-voice') && { playground: () => ipcRenderer.invoke('rehearsal:playground') }),
  ...(process.argv.includes('--first-visit') && { studio: () => ipcRenderer.invoke('rehearsal:studio') }),
  ...((process.argv.includes('--first-visit') || process.argv.includes('--make-voice')) && {
    makerOnly: process.argv.includes('--make-voice'),
    setup: (action, value) => ipcRenderer.invoke('rehearsal:setup', action, value),
    onProgress: callback => {
      const listener = (_event, percent) => callback(percent)
      ipcRenderer.on('rehearsal:progress', listener)
      return () => ipcRenderer.removeListener('rehearsal:progress', listener)
    },
  }),
})
