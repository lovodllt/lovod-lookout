const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lookoutDictation', {
  status: () => ipcRenderer.invoke('lookout:dictation-status'),
  setEnabled: (enabled) => ipcRenderer.invoke('lookout:dictation-enabled', enabled),
  start: (provider) => ipcRenderer.invoke('lookout:dictation-start', provider),
  cancel: () => ipcRenderer.invoke('lookout:dictation-cancel'),
});

contextBridge.exposeInMainWorld('lookoutFailureAcknowledgements', {
  read: () => ipcRenderer.invoke('lookout:failures-read'),
  mark: (id, at) => ipcRenderer.invoke('lookout:failures-mark', id, at),
});

contextBridge.exposeInMainWorld('lookoutDrafts', {
  read: id => ipcRenderer.invoke('lookout:draft-read', id),
  save: (id, value) => ipcRenderer.invoke('lookout:draft-save', id, value),
});

contextBridge.exposeInMainWorld('lookoutNotices', {
  read: () => ipcRenderer.invoke('lookout:notices-read'),
  save: value => ipcRenderer.invoke('lookout:notices-save', value),
  onOpen: callback => {
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('lookout:notice-open', listener);
    return () => ipcRenderer.off('lookout:notice-open', listener);
  },
});
