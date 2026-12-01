'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createTraining } = require('../desktop/extensions/training-main.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-wam-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const exportPath = path.join(directory, 'exported.json');
  const importPath = path.join(directory, 'business.jsonl');
  const dialog = {
    showOpenDialog: async () => ({ canceled: false, filePaths: [importPath] }),
    showSaveDialog: async () => ({ canceled: false, filePath: exportPath }),
  };
  function open(options) {
    const service = createTraining({ directory, dialog, getWindow: () => null, ...options });
    t.after(() => service.dispose());
    return service.handlers;
  }
  return { open, exportPath, importPath, directory };
}

async function waitForCheckpoint(service) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = service.trainingState();
    if (state.status.state !== 'running') return state;
    await delay(10);
  }
  assert.fail('Training worker did not finish.');
}

test('trains on a worker, persists its checkpoint, reloads predictions, and exports it', async (t) => {
  const { open, exportPath } = fixture(t);
  const service = open();
  assert.equal(service.trainingState().artifact, null);
  assert.throws(() => service.trainingStart(180), /Choose a dataset first/);
  assert.equal(service.trainingDemo().dataset.rows, 135);

  assert.equal(service.trainingStart(180).status.state, 'running');
  assert.throws(() => service.trainingDemo(), /Stop the current job/);
  const trained = await waitForCheckpoint(service);
  assert.equal(trained.status.state, 'completed', trained.status.message);
  assert.equal(trained.artifact.metrics.validationRows, 27);
  assert.ok(trained.artifact.metrics.validationMae < trained.artifact.metrics.baselineMae);

  const reopened = open();
  assert.deepEqual(reopened.trainingState().artifact, trained.artifact);
  const next = reopened.trainingPredict({ state: { backlog: 40, capacity: 8 }, action: 'prioritize' });
  assert.ok(Math.abs(next.backlog - 36) < 0.1);
  assert.equal(await reopened.trainingExport(), true);
  assert.equal(JSON.parse(fs.readFileSync(exportPath, 'utf8')).savedAt, trained.artifact.savedAt);
});

test('validates imported UTF-8 JSONL and cancels without replacing a saved checkpoint', async (t) => {
  const { open, importPath } = fixture(t);
  const service = open();
  fs.writeFileSync(importPath, Buffer.from([0xff, 0xff]));
  await assert.rejects(service.trainingImport(), /encoded as UTF-8/);
  const transitions = [10, 15, 20].map((queue) => JSON.stringify({
    state: { queue }, action: 'process', nextState: { queue: queue - 1 },
  }));
  fs.writeFileSync(importPath, transitions.join('\n') + '\n');
  assert.equal((await service.trainingImport()).dataset.name, 'business.jsonl');
  service.trainingStart(180);
  const trained = await waitForCheckpoint(service);
  assert.equal(trained.status.state, 'completed', trained.status.message);
  service.trainingStart(400);
  const canceled = await service.trainingCancel();
  assert.equal(canceled.status.state, 'canceled');
  assert.equal(canceled.artifact.savedAt, trained.artifact.savedAt);
  assert.equal(open().trainingState().artifact.savedAt, trained.artifact.savedAt);
});

test('reports a corrupt on-disk checkpoint without blocking a new run', (t) => {
  const { open, directory } = fixture(t);
  fs.writeFileSync(path.join(directory, 'latest-model.json'), 'not a checkpoint');
  const service = open();
  assert.equal(service.trainingState().artifact, null);
  assert.match(service.trainingState().status.message, /checkpoint could not be loaded/);
  assert.equal(service.trainingDemo().status.state, 'idle');
});
