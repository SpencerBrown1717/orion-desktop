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
  connect: () => invoke('connect'),
  disconnect: () => invoke('disconnect'),
  openWorkspace: target => invoke('openWorkspace', target),
  resolveItem: id => invoke('resolveItem', id),
  pipeline: {
    snapshot: () => invoke('pipelineSnapshot'),
    importCsv: () => invoke('pipelineImport'),
    configure: settings => invoke('pipelineConfigure', settings),
    run: () => invoke('pipelineRun'),
    approve: id => invoke('pipelineApprove', id),
    reject: id => invoke('pipelineReject', id),
    exportRun: id => invoke('pipelineExport', id),
  },
  getSystems: () => invoke('getSystems'),
  sampleSystems: () => invoke('sampleSystems'),
  setSystemsMonitoring: enabled => invoke('setSystemsMonitoring', enabled),
  onSystemsUpdate: callback => subscribe('orion:systems-update', callback),
  listTools: () => invoke('listTools'),
  runTool: (name, args) => invoke('runTool', { name, args }),
  internsFirms: () => invoke('internsFirms'),
  internsState: firmName => invoke('internsState', firmName),
  internsCreateFirm: payload => invoke('internsCreateFirm', payload),
  internsAdd: payload => invoke('internsAdd', payload),
  internsEdit: payload => invoke('internsEdit', payload),
  internsEnd: payload => invoke('internsEnd', payload),
  internsRemove: payload => invoke('internsRemove', payload),
  internsOnboard: payload => invoke('internsOnboard', payload),
  internsLogInterview: payload => invoke('internsLogInterview', payload),
  internsUpdateInterview: payload => invoke('internsUpdateInterview', payload),
  internsRemoveInterview: payload => invoke('internsRemoveInterview', payload),
  internsCheck: payload => invoke('internsCheck', payload),
  internsHandle: payload => invoke('internsHandle', payload),
  internsSaveSettings: payload => invoke('internsSaveSettings', payload),
  internsDismiss: payload => invoke('internsDismiss', payload),
  internsNeeds: () => invoke('internsNeeds'),
  internsChannels: firmName => invoke('internsChannels', firmName),
  internsSetChannel: payload => invoke('internsSetChannel', payload),
  internsTestChannel: payload => invoke('internsTestChannel', payload),
  internsGithubSetup: () => invoke('internsGithubSetup'),
  internsGithubStatus: () => invoke('internsGithubStatus'),
  internsOpenEmail: payload => invoke('internsOpenEmail', payload),
  internsCopyRecap: payload => invoke('internsCopyRecap', payload),
  internsSaveRecap: payload => invoke('internsSaveRecap', payload),
  internsLoginItem: () => invoke('internsLoginItem'),
  internsSetLoginItem: enabled => invoke('internsSetLoginItem', enabled),
  internsSummary: () => invoke('internsSummary'),
  internsOpenIssue: payload => invoke('internsOpenIssue', payload),
  internsMonitoring: () => invoke('internsMonitoring'),
  internsSetMonitoring: enabled => invoke('internsSetMonitoring', enabled),
  onInternsUpdate: callback => subscribe('orion:interns-update', callback),
  firmFilesState: () => invoke('firmFilesState'),
  firmFilesCreate: name => invoke('firmFilesCreate', name),
  firmFilesSelect: id => invoke('firmFilesSelect', id),
  firmFilesAdd: id => invoke('firmFilesAdd', id),
  firmFilesExport: options => invoke('firmFilesExport', options),
  getDirectory: () => invoke('getDirectory'),
  openDirectoryTool: id => invoke('openDirectoryTool', id),
  trainingState: () => invoke('trainingState'),
  trainingImport: () => invoke('trainingImport'),
  trainingStart: epochs => invoke('trainingStart', epochs),
  trainingCancel: () => invoke('trainingCancel'),
  trainingPredict: input => invoke('trainingPredict', input),
  trainingExport: () => invoke('trainingExport'),
  onUpdate: callback => subscribe('orion:update', callback),
});

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a callback');
  const listener = (_event, state) => callback(state);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
