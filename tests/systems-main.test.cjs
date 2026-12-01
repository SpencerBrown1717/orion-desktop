'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createSystemsMonitor } = require('../desktop/extensions/systems-main.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-systems-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'systems.json');
  let time = Date.parse('2026-12-01T05:00:00.000Z');
  let captures = 0;
  const options = {
    directory,
    replaceFile: fs.writeFileSync,
    now: () => time,
    capture: ({ dataDir }) => {
      assert.equal(dataDir, directory);
      captures += 1;
      return {
        capturedAt: new Date(time).toISOString(),
        host: { memory: { totalBytes: 1024, freeBytes: 128 } },
        hardware: { katmai: { status: 'disconnected' } },
      };
    },
  };
  return { options, filename, advance: minutes => { time += minutes * 60_000; }, captureCount: () => captures };
}

test('rehydrates scheduled snapshots across launch and avoids duplicate samples', async t => {
  const { options, advance, captureCount } = fixture(t);
  const monitor = createSystemsMonitor(options);
  await monitor.tick();
  assert.equal(captureCount(), 0);
  monitor.setMonitoring(true);
  await Promise.all([monitor.tick(), monitor.tick(), monitor.sampleNow()]);
  assert.equal(captureCount(), 1);
  assert.equal(monitor.getState().samples.length, 1);
  const reopened = createSystemsMonitor(options);
  assert.equal(reopened.getState().monitoring, true);
  assert.equal(reopened.getState().samples.length, 1);
  advance(14);
  await reopened.tick();
  assert.equal(captureCount(), 1);
  advance(1);
  await reopened.tick();
  assert.equal(captureCount(), 2);
  reopened.setMonitoring(false);
  advance(30);
  await reopened.tick();
  assert.equal(captureCount(), 2);
  assert.equal(reopened.getState().nextAt, null);
});

test('retains the newest 24 snapshots', async t => {
  const { options, advance } = fixture(t);
  const monitor = createSystemsMonitor(options);
  for (let i = 0; i < 30; i += 1) {
    advance(1);
    await monitor.sampleNow();
  }
  const { samples } = createSystemsMonitor(options).getState();
  assert.equal(samples.length, 24);
  assert.equal(samples[0].capturedAt, '2026-12-01T05:30:00.000Z');
  assert.equal(samples.at(-1).capturedAt, '2026-12-01T05:07:00.000Z');
});

test('reports unreadable history without changing it at launch', t => {
  const { options, filename } = fixture(t);
  fs.writeFileSync(filename, '{bad data');
  const monitor = createSystemsMonitor(options);
  assert.equal(monitor.getState().monitoring, false);
  assert.equal(monitor.getState().historyUnavailable, true);
  assert.equal(fs.readFileSync(filename, 'utf8'), '{bad data');
});
