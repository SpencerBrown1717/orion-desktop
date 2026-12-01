'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { demoDataset, inspectDataset, trainWam, predictWam } = require('../desktop/extensions/training.cjs');

test('trains and reloads a deterministic WAM checkpoint with action-specific predictions', () => {
  const jsonl = demoDataset();
  const checkpoint = trainWam(jsonl);
  assert.deepEqual(inspectDataset(jsonl), {
    rows: 135,
    featureNames: ['backlog', 'capacity'],
    actions: ['add-capacity', 'defer', 'prioritize'],
  });
  assert.deepEqual(checkpoint, trainWam(jsonl));
  const { trainingRows, validationRows, validationMae, baselineMae, byFeature } = checkpoint.metrics;
  assert.equal(trainingRows, 108);
  assert.equal(validationRows, 27);
  assert.ok(validationMae < baselineMae / 10);
  assert.equal(byFeature.length, 2);

  const persisted = JSON.parse(JSON.stringify(checkpoint));
  const state = { backlog: 40, capacity: 8 };
  const prioritize = predictWam(persisted, state, 'prioritize');
  const addCapacity = predictWam(persisted, state, 'add-capacity');
  assert.ok(Math.abs(prioritize.backlog - 36) < 0.1);
  assert.ok(Math.abs(prioritize.capacity - 8) < 0.1);
  assert.ok(Math.abs(addCapacity.capacity - 11) < 0.1);
  assert.ok(Math.abs(addCapacity.backlog - 40) < 0.1);
});

test('holds out duplicate observations together', () => {
  const rows = [];
  for (const queue of [10, 20, 30, 40, 50]) {
    const row = JSON.stringify({ state: { queue }, action: 'service', nextState: { queue: queue - 4 } });
    rows.push(row, row, row);
  }
  const { metrics } = trainWam(rows.join('\n'));
  assert.equal(metrics.trainingRows, 12);
  assert.equal(metrics.validationRows, 3);
});

test('rejects incompatible datasets, options, checkpoint contents and prediction inputs', () => {
  assert.throws(() => inspectDataset(''), /Add JSONL transitions/);
  assert.throws(() => trainWam('{}\nnot JSON'), /Line 1 must contain/);
  assert.throws(() => trainWam(demoDataset() + 'broken'), /Line 136 is not valid JSON/);
  assert.throws(() => trainWam(demoDataset() + '{"state":{"backlog":-1,"capacity":1},"action":"defer","nextState":{"backlog":0,"capacity":"2"}}'), /Line 136.nextState.capacity must be a finite number/);
  assert.throws(() => trainWam(demoDataset() + '{"state":{"backlog":-1},"action":"defer","nextState":{"backlog":0}}'), /Line 136.state must contain exactly/);
  assert.throws(() => trainWam(demoDataset() + '{"state":{"backlog":-1,"capacity":1},"action":"approve","nextState":{"backlog":0,"capacity":2}}'), /"approve" requires at least two distinct/);
  assert.throws(() => trainWam(demoDataset(), { epochs: 401 }), /Epochs must be/);
  assert.throws(() => trainWam(demoDataset(), { seed: -1 }), /Seed must be/);
  const checkpoint = trainWam(demoDataset());
  assert.throws(() => predictWam(checkpoint, { backlog: 40, capacity: 8 }, 'approve'), /present in the training dataset/);
  assert.throws(() => predictWam(checkpoint, { backlog: 40 }, 'prioritize'), /Prediction state must contain exactly/);
  checkpoint.model[2].scale[0] = 0;
  assert.throws(() => predictWam(checkpoint, { backlog: 40, capacity: 8 }, 'prioritize'), /invalid weights or scaling/);
});
