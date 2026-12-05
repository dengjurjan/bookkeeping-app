// The only thing the screens may ask of the desktop shell. Nothing from Node or Electron is exposed.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('booksDesktop', {
  isDesktop: true,
  /** Opens the system file chooser for a company or backup file and returns its path, or null if cancelled. */
  pickBackupFile: () => ipcRenderer.invoke('books:pick-backup'),
  /** Shows the company folder in Finder or Explorer. */
  showCompanyFolder: () => ipcRenderer.invoke('books:show-folder'),
  info: () => ipcRenderer.invoke('books:info'),
});
