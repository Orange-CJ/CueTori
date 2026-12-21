const { contextBridge, ipcRenderer } = require('electron')

// The main process owns file selection, URLs, the trial sentence and the configuration.
contextBridge.exposeInMainWorld('rehearsal', {
  check: () => ipcRenderer.invoke('rehearsal:check'),
  voice: () => ipcRenderer.invoke('rehearsal:voice'),
  ...(process.argv.includes('--first-visit') && {
    studio: () => ipcRenderer.invoke('rehearsal:studio'),
    setup: (action, device) => ipcRenderer.invoke('rehearsal:setup', action, device),
  }),
})
