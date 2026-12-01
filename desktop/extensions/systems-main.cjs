'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getSystemsSnapshot } = require('./systems.cjs');

const SAMPLE_INTERVAL = 15 * 60_000;
const SAMPLE_LIMIT = 24;

function createSystemsMonitor({ directory, replaceFile, onUpdate = () => {}, capture = getSystemsSnapshot,
  now = Date.now }) {
  const filename = path.join(directory, 'systems.json');
  let state = { monitoring: false, nextAt: null, samples: [] };
  let historyUnavailable = false;
  let inFlight;

  try {
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (typeof saved?.monitoring !== 'boolean' || !Array.isArray(saved.samples) ||
        (saved.monitoring && !Number.isFinite(Date.parse(saved.nextAt)))) {
      throw new Error('Invalid systems history.');
    }
    state = {
      monitoring: saved.monitoring,
      nextAt: saved.monitoring ? saved.nextAt : null,
      samples: saved.samples.filter(sample => sample?.hardware?.katmai && sample?.host?.memory &&
        Number.isFinite(Date.parse(sample.capturedAt))).slice(0, SAMPLE_LIMIT),
    };
  } catch (error) {
    historyUnavailable = error.code !== 'ENOENT';
  }

  function getState() {
    return { ...state, historyUnavailable };
  }

  function save(next) {
    replaceFile(filename, JSON.stringify(next));
    state = next;
    historyUnavailable = false;
    const result = getState();
    onUpdate(result);
    return result;
  }

  function sampleNow() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const sample = await capture({ dataDir: directory });
      return save({
        ...state,
        nextAt: state.monitoring ? new Date(now() + SAMPLE_INTERVAL).toISOString() : null,
        samples: [sample, ...state.samples].slice(0, SAMPLE_LIMIT),
      });
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  function setMonitoring(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('Monitoring must be enabled or paused.');
    if (enabled === state.monitoring) return getState();
    return save({ ...state, monitoring: enabled, nextAt: enabled ? new Date(now()).toISOString() : null });
  }

  async function tick() {
    if (state.monitoring && Date.parse(state.nextAt) <= now()) await sampleNow();
  }

  return { getState, sampleNow, setMonitoring, tick };
}

module.exports = { createSystemsMonitor };
