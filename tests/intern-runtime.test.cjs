'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createInternRuntime } = require('../desktop/extensions/intern-runtime.cjs');

test('scheduled intern checks share the local roster, persist policy, and notify once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-intern-runtime-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const nowBase = new Date(2026, 10, 1, 12).valueOf();
  let now = nowBase;
  let checked = 0;
  const notifications = [];
  const roster = {
    firms: [{ id: 'one', name: 'Orion AI' }, { id: 'two', name: 'Incurable' }],
    activeFirmId: 'one',
  };
  const configuration = {
    directory, now: () => now, localFirms: () => roster,
    notify: count => notifications.push(count),
    async observeGithubPush({ repository, actor }) {
      checked += 1;
      if (checked > 1) return { status: 'not_observed', reason: 'no_matching_push' };
      return { status: 'observed', repository, actor, eventId: '101',
        observedAt: new Date(now).toISOString(), ref: 'refs/heads/main', head: 'a'.repeat(40) };
    },
  };
  const runtime = createInternRuntime(configuration);
  const { handlers } = runtime;
  const added = handlers.internsAdd({ firmName: 'Katmai', name: 'Test Intern',
    startsAt: '2026-11-01', repository: 'firm/work', actor: 'test-intern' });
  const internId = added.interns[0].id;
  now += 2000;
  await runtime.tick();
  assert.equal(checked, 0);
  await handlers.internsCheck({ firmName: 'Katmai', internId });
  assert.equal(checked, 1);
  assert.deepEqual(handlers.internsFirms().firms.map(firm => firm.name), ['Orion AI', 'Incurable', 'Katmai']);
  now += 72 * 60 * 60_000;
  handlers.internsSetMonitoring(true);
  await Promise.all([runtime.tick(), runtime.tick()]);
  assert.equal(checked, 2);
  assert.deepEqual(notifications, [1]);
  assert.equal(handlers.internsState('Katmai').reminders[0].kind, 'reminder');
  assert.equal(handlers.internsState('Orion AI').reminders.length, 0);
  runtime.dispose();

  const restarted = createInternRuntime(configuration);
  assert.equal(restarted.handlers.internsMonitoring().enabled, true);
  await restarted.tick();
  assert.equal(checked, 2);
  now += 16 * 60_000;
  await restarted.tick();
  assert.equal(checked, 3);
  assert.deepEqual(notifications, [1]);
  restarted.dispose();
});
