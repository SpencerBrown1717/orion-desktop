'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(method, argument) {
  const response = await ipcRenderer.invoke('orion:' + method, argument);
  if (!response.ok) throw new Error(response.message);
  return response.value;
}

contextBridge.exposeInMainWorld('orion', {
  getState: () => invoke('getState'),
  runNow: () => invoke('runNow'),
  setSchedule: schedule => invoke('setSchedule', schedule),
  setMode: mode => invoke('setMode', mode),
  connect: () => invoke('connect'),
  disconnect: () => invoke('disconnect'),
  openWorkspace: target => invoke('openWorkspace', target),
  resolveItem: id => invoke('resolveItem', id),
  onUpdate: callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('orion:update', listener);
    return () => ipcRenderer.removeListener('orion:update', listener);
  },
});
