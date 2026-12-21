const { contextBridge, ipcRenderer } = require('electron')

// No paths, text, commands or arbitrary IPC channels are accepted from the page.
contextBridge.exposeInMainWorld('rehearsal', {
  check: () => ipcRenderer.invoke('rehearsal:check'),
  voice: () => ipcRenderer.invoke('rehearsal:voice'),
  ...(process.argv.includes('--first-visit') && { studio: () => ipcRenderer.invoke('rehearsal:studio') }),
})
