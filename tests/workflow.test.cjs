const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWorkflow } = require('../desktop/workflow.cjs');

function localTime(day, hour = 9, minute = 0) {
  return new Date(2026, 10, day, hour, minute);
}

function report(key = 'private-crm-key') {
  return {
    sales: { due: 1, items: [{ key, name: 'Private prospect', company: 'Private firm', action: 'Send to private@example.com' }] },
    accounting: { items: [{ key: 'private-invoice', title: 'Private customer invoice', detail: 'Amount $123,456' }] },
    people: { items: [] },
    marketing: { items: [] },
    operations: { items: [] },
    approvals: { items: [] },
  };
}

function setup({ initial = null, connected = false, time = localTime(30, 8), read = async () => report(), statusError = false } = {}) {
  let saved = structuredClone(initial);
  const updates = [];
  let statusChecks = 0;
  let reads = 0;
  const orion = {
    async status() {
      statusChecks++;
      if (statusError) throw new Error('Credential store is locked.');
      return { connected, label: connected ? 'Orion workspace' : undefined };
    },
    async connect() {
      connected = true;
      return { connected, label: 'Orion workspace' };
    },
    async disconnect() {
      connected = false;
      return { connected, revoked: false };
    },
    async read() {
      reads++;
      return read();
    },
  };
  return {
    create: () => createWorkflow({
      load: () => structuredClone(saved),
      save: (next) => { saved = structuredClone(next); },
      now: () => time,
      orion,
      onUpdate: (state) => updates.push(state),
    }),
    data: () => structuredClone(saved),
    time: (next) => { time = next; },
    grant: (next) => { connected = next; },
    lock: (next) => { statusError = next; },
    statusChecks: () => statusChecks,
    reads: () => reads,
    updates,
  };
}

const dailyAtNine = { enabled: true, hour: 9, minute: 0 };

test('starts disconnected and only runs business reviews against an authorized workspace', async () => {
  const harness = setup();
  const workflow = harness.create();
  const initial = await workflow.getState();
  assert.equal(initial.mode, 'connected');
  assert.equal(initial.connection.connected, false);
  assert.equal(initial.schedule.enabled, false);
  assert.deepEqual(initial.items, []);
  assert.deepEqual(initial.receipts, []);
  assert.equal(workflow.setMode, undefined);
  await assert.rejects(workflow.runNow(), /Connect Orion before running a workspace review/);
  await assert.rejects(workflow.setSchedule(dailyAtNine), /Connect Orion before enabling scheduled reviews/);
  await assert.rejects(workflow.resolveItem('connected-sales'), /Connect Orion before resolving/);
  assert.deepEqual((await workflow.tick()).receipts, []);
  assert.equal(harness.reads(), 0);

  const connected = await workflow.connect();
  assert.equal(connected.connection.connected, true);
  const first = await workflow.runNow();
  assert.equal(first.receipts[0].status, 'completed');
  assert.equal(first.receipts[0].trigger, 'manual');
  assert.equal(first.receipts[0].counts.sales, 1);
  const item = first.items[0];
  await workflow.resolveItem(item.id);
  const repeated = await harness.create().runNow();
  assert.equal(repeated.items.find((row) => row.id === item.id).status, 'resolved');
  assert.equal(harness.reads(), 2);
  assert.ok(harness.updates.some((state) => state.running));
});

test('catches up the latest due slot only, skips pre-activation slots and remembers a claimed local day', async () => {
  const harness = setup({ connected: true, time: localTime(30, 10) });
  const workflow = harness.create();
  const enabled = await workflow.setSchedule(dailyAtNine);
  assert.equal(enabled.schedule.nextRunAt, localTime(31).toISOString());
  assert.equal((await workflow.tick()).receipts.length, 0);

  harness.time(localTime(33, 8, 30));
  const late = await workflow.tick();
  assert.equal(late.receipts.length, 1);
  assert.equal(late.receipts[0].trigger, 'scheduled');
  assert.equal(late.schedule.nextRunAt, localTime(33).toISOString());

  const restarted = harness.create();
  assert.equal((await restarted.tick()).receipts.length, 1);
  harness.time(localTime(33, 9));
  assert.equal((await restarted.tick()).receipts.length, 2);
  assert.equal((await restarted.tick()).receipts.length, 2);

  await restarted.setSchedule({ enabled: true, hour: 10, minute: 0 });
  harness.time(localTime(33, 10, 1));
  assert.equal((await restarted.tick()).receipts.length, 2);
  assert.equal((await restarted.getState()).schedule.nextRunAt, localTime(34, 10).toISOString());
});

test('keeps live receipts de-identified and distinguishes completed, partial and failed reads', async () => {
  let live = report();
  const harness = setup({ connected: true, read: async () => {
    if (!live) throw new Error('Transport leaked private@example.com');
    return live;
  } });
  const workflow = harness.create();
  const first = await workflow.runNow();
  assert.equal(first.receipts[0].status, 'completed');
  assert.equal(first.receipts[0].counts.sales, 1);
  const item = first.items.find((row) => row.category === 'sales');
  assert.equal(item.target, 'sales');
  await workflow.resolveItem(item.id);

  const repeated = await workflow.runNow();
  assert.equal(repeated.items.find((row) => row.category === 'sales').status, 'resolved');
  assert.equal(repeated.items.length, first.items.length);

  live = { ...report('another-private-crm-key'), accounting: { items: [], unavailable: true } };
  const partial = await workflow.runNow();
  assert.equal(partial.receipts[0].status, 'partial');
  assert.equal(partial.receipts[0].counts.accounting, undefined);
  assert.equal(partial.items.find((row) => row.category === 'sales').status, 'open');
  assert.ok(partial.items.some((row) => row.category === 'accounting'));

  live = null;
  const failed = await workflow.runNow();
  assert.equal(failed.receipts[0].status, 'failed');
  assert.deepEqual(failed.receipts[0].counts, {});
  assert.deepEqual(failed.items, partial.items);
  assert.doesNotMatch(JSON.stringify(harness.data()), /private|123,456|Private/);
  assert.equal(harness.statusChecks(), 2);
});

test('shows known accounting and operations actions without taking their source details', async () => {
  const harness = setup({ connected: true, read: async () => ({
    ...report(),
    accounting: { items: [
      { key: 'private-overdue', title: 'Review overdue invoices', detail: 'Customer balances $123,456' },
      { key: 'private-prepare', title: 'Prepare invoices in Orion', detail: 'Agreement from private firm' },
    ] },
    operations: { items: [
      { key: 'private-paused', title: 'Review assistant controls', detail: 'Private admin reason' },
    ] },
  }) });
  const workflow = harness.create();
  const state = await workflow.runNow();
  assert.equal(state.receipts[0].counts.accounting, 2);
  assert.deepEqual(state.items.filter((item) => item.category === 'accounting').map(({ title }) => title), [
    'Review overdue invoices', 'Prepare invoices in Orion',
  ]);
  assert.equal(state.items.find((item) => item.category === 'operations').title, 'Review assistant controls');
  assert.doesNotMatch(JSON.stringify(harness.data()), /private|123,456|Private/);
});

test('disables live runs immediately when a failed read discovers a lost grant', async () => {
  let fail = false;
  const harness = setup({ connected: true, read: async () => {
    if (fail) throw new Error('A private connection detail');
    return report();
  } });
  const workflow = harness.create();
  await workflow.setSchedule(dailyAtNine);
  await workflow.runNow();
  fail = true;
  harness.grant(false);

  const state = await workflow.runNow();
  assert.equal(state.connection.connected, false);
  assert.equal(state.schedule.enabled, false);
  assert.deepEqual(state.items, []);
  assert.equal(state.receipts.length, 1);
  assert.match(state.receipts[0].message, /connection ended/);
  assert.doesNotMatch(JSON.stringify(state), /private/);
});

test('serializes manual runs and refuses sign-out during a running review', async () => {
  const { promise: read, resolve: finishRead } = Promise.withResolvers();
  const { promise: reading, resolve: readStarted } = Promise.withResolvers();
  const harness = setup({ connected: true, read: () => {
    readStarted();
    return read;
  } });
  const workflow = harness.create();
  const pending = workflow.runNow();
  await reading;
  assert.equal((await workflow.runNow()).running, true);
  assert.equal((await workflow.tick()).running, true);
  await assert.rejects(workflow.disconnect(), { publicMessage: 'Wait for the current Orion Desktop operation to finish.' });
  finishRead(report());
  assert.equal((await pending).running, false);
  assert.equal(harness.reads(), 1);
});

test('runs scheduled reviews only with a connection and clears prior workspace state after explicit disconnect', async () => {
  const harness = setup();
  const workflow = harness.create();
  const authorized = await workflow.connect();
  assert.equal(authorized.mode, 'connected');
  assert.equal(authorized.schedule.enabled, false);
  await workflow.setSchedule(dailyAtNine);
  await workflow.runNow();
  harness.time(localTime(30, 10));
  const scheduled = await workflow.tick();
  assert.equal(scheduled.receipts[0].trigger, 'scheduled');
  assert.equal(harness.reads(), 2);

  const disconnected = await workflow.disconnect();
  assert.deepEqual(disconnected.connection, { connected: false, revoked: false });
  assert.equal(disconnected.schedule.enabled, false);
  assert.deepEqual(disconnected.receipts, []);
  assert.deepEqual(disconnected.items, []);
  await assert.rejects(workflow.runNow(), { publicMessage: 'Connect Orion before running a workspace review.' });
  const reauthorized = await workflow.connect();
  assert.equal(reauthorized.schedule.enabled, false);
  assert.deepEqual(reauthorized.receipts, []);
});

test('marks an interrupted scheduled review failed without reusing the claimed slot', async () => {
  const { promise: read, resolve: finishRead } = Promise.withResolvers();
  const { promise: reading, resolve: readStarted } = Promise.withResolvers();
  const original = setup({ connected: true, read: () => {
    readStarted();
    return read;
  } });
  const workflow = original.create();
  await workflow.setSchedule(dailyAtNine);
  original.time(localTime(30, 9));
  const pending = workflow.tick();
  await reading;
  const restarted = setup({ connected: true, initial: original.data(), time: localTime(30, 9, 30) });
  const state = await restarted.create().tick();
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].status, 'failed');
  assert.match(state.receipts[0].message, /closed/);
  assert.equal(restarted.reads(), 0);
  finishRead(report());
  await pending;
});

async function legacyReview() {
  const original = setup({ connected: true });
  const workflow = original.create();
  await workflow.setSchedule(dailyAtNine);
  let existing = await workflow.runNow();
  existing = await workflow.resolveItem(existing.items[0].id);
  const connected = original.data().workspace;
  return {
    existing,
    connected,
    versionOne: {
      version: 1,
      mode: 'demo',
      workspaces: {
        connected,
        demo: {
          ...connected,
          items: [{ id: 'ignored-sample', detail: 'old demo item' }],
          receipts: [{ id: 'ignored-sample-receipt', mode: 'demo' }],
        },
      },
    },
  };
}

test('migrates the connected schedule, receipts and resolved queue irrespective of the previous mode', async () => {
  const { existing, connected, versionOne } = await legacyReview();
  const harness = setup({ initial: versionOne, connected: true });
  const workflow = harness.create();
  const state = await workflow.getState();
  assert.deepEqual(state, existing);
  assert.equal(harness.reads(), 0);
  assert.deepEqual(harness.data(), { version: 2, workspace: connected, awaitingBinding: false });
  assert.doesNotMatch(JSON.stringify(harness.data()), /old demo|ignored-sample/);
  const existingAgain = await harness.create().getState();
  assert.deepEqual(existingAgain, existing);
});

test('keeps old records private when no grant exists and starts clean when a new account connects', async () => {
  const { connected, versionOne } = await legacyReview();
  const harness = setup({ initial: versionOne });
  const workflow = harness.create();
  const state = await workflow.getState();
  assert.equal(state.connection.connected, false);
  assert.equal(state.schedule.enabled, false);
  assert.deepEqual(state.items, []);
  assert.deepEqual(state.receipts, []);
  assert.deepEqual(harness.data(), { version: 2, workspace: connected, awaitingBinding: true });
  await assert.rejects(workflow.runNow(), /Connect Orion/);
  harness.time(localTime(30, 15));
  assert.equal((await workflow.tick()).receipts.length, 0);
  assert.equal(harness.reads(), 0);

  const reauthorized = await workflow.connect();
  assert.equal(reauthorized.connection.connected, true);
  assert.equal(reauthorized.schedule.enabled, false);
  assert.deepEqual(reauthorized.receipts, []);
  assert.deepEqual(reauthorized.items, []);
});

test('restores the existing authenticated workspace after the credential store unlocks', async () => {
  const { existing, versionOne } = await legacyReview();
  const harness = setup({ initial: versionOne, connected: true, statusError: true });
  const workflow = harness.create();
  assert.deepEqual((await workflow.getState()).items, []);
  assert.equal(harness.data().awaitingBinding, false);
  harness.lock(false);
  assert.deepEqual(await workflow.connect(), existing);
});

test('limits retained receipts and preserves their order', async () => {
  const harness = setup({ connected: true });
  const workflow = harness.create();
  for (let minute = 0; minute < 35; minute++) {
    harness.time(localTime(30, 9, minute));
    await workflow.runNow();
  }
  const state = await workflow.getState();
  assert.equal(state.receipts.length, 30);
  assert.equal(state.receipts[0].startedAt, localTime(30, 9, 34).toISOString());
  assert.equal(state.receipts.at(-1).startedAt, localTime(30, 9, 5).toISOString());
});
