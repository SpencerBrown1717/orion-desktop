'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { replaceFile } = require('../storage.cjs');
const { createInterns } = require('./interns.cjs');

const INTERVAL = 15 * 60_000;

function createInternRuntime({ directory, observeGithubPush, localFirms, notify = () => {}, onUpdate = () => {}, now = Date.now }) {
  const engine = createInterns({ directory, observeGithubPush, now: () => new Date(now()) });
  const filename = path.join(directory, 'monitor.json');
  let monitoring = { enabled: false, nextAt: null };
  try {
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (saved?.enabled === true && Number.isFinite(Date.parse(saved.nextAt))) monitoring = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('The intern monitor settings could not be read.');
  }
  let inFlight;

  function save(next) {
    replaceFile(filename, JSON.stringify(next));
    monitoring = next;
    onUpdate();
    return { ...monitoring };
  }

  function setMonitoring(enabled) {
    if (typeof enabled !== 'boolean') {
      throw Object.assign(new Error('Monitoring must be on or off.'), { publicMessage: 'Monitoring must be on or off.' });
    }
    if (enabled === monitoring.enabled) return { ...monitoring };
    return save({ enabled, nextAt: enabled ? new Date(now()).toISOString() : null });
  }

  function tick() {
    if (inFlight) return inFlight;
    if (!monitoring.enabled || Date.parse(monitoring.nextAt) > now()) return Promise.resolve();
    inFlight = (async () => {
      try {
        onUpdated(await engine.internsCheckAll());
      } finally {
        if (monitoring.enabled) save({ enabled: true, nextAt: new Date(now() + INTERVAL).toISOString() });
      }
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  function onUpdated(result) {
    const added = result?.created;
    if (Array.isArray(added) && added.length) notify(added.length);
    onUpdate();
    return result;
  }

  function firmNames() {
    const local = localFirms();
    const activeFirmName = local.firms.find(firm => firm.id === local.activeFirmId)?.name;
    const names = new Map([...local.firms.map(firm => firm.name), ...engine.listFirms()].map(name => [name.toLowerCase(), name]));
    return { firms: [...names.values()].map(name => ({ name })), activeFirmName: activeFirmName ?? null };
  }

  return {
    tick,
    dispose: engine.dispose,
    handlers: {
      ...engine.handlers,
      internsFirms: firmNames,
      internsAdd: value => onUpdated(engine.handlers.internsAdd(value)),
      internsLogInterview: value => onUpdated(engine.handlers.internsLogInterview(value)),
      internsHandle: value => onUpdated(engine.handlers.internsHandle(value)),
      internsMonitoring: () => ({ ...monitoring }),
      internsSetMonitoring: setMonitoring,
      internsCheck: async value => onUpdated(await engine.handlers.internsCheck(value)),
    },
    errors: {
      ...engine.errors,
      internsFirms: 'Local firm names could not be loaded.',
      internsMonitoring: 'Intern monitoring status is unavailable.',
      internsSetMonitoring: 'Intern monitoring could not be saved.',
    },
  };
}

module.exports = { createInternRuntime };
