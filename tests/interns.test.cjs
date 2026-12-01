'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createInterns } = require('../desktop/extensions/interns.cjs');

const HOUR = 3_600_000;
const START = new Date(2026, 10, 30, 10).valueOf();
const START_DAY = '2026-11-30';
const NO_MATCH = { status: 'not_observed', reason: 'no_matching_push' };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-interns-'));
  const opened = [];
  t.after(() => {
    for (const program of opened) program.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let now = START;
  let response = () => NO_MATCH;
  const probes = [];
  function open() {
    const program = createInterns({
      directory,
      now: () => new Date(now),
      observeGithubPush: async (request) => {
        probes.push(request);
        return response(request);
      },
    });
    opened.push(program);
    return program;
  }
  return {
    open, probes,
    at(hours) { now = START + hours * HOUR; },
    respond(callback) { response = callback; },
  };
}

function add(service, overrides = {}) {
  const input = {
    firmName: 'Katmai',
    name: 'Morgan Example',
    startsAt: START_DAY,
    repository: 'Katmai/Notebook',
    actor: 'Morgan-Example',
    ...overrides,
  };
  return service.internsAdd(input).interns.find(({ name }) => name === input.name);
}

function push(hours, other = {}) {
  return {
    status: 'observed',
    eventId: String(hours * 60 + 1),
    observedAt: new Date(START + hours * HOUR).toISOString(),
    repository: 'katmai/notebook',
    actor: 'morgan-example',
    head: 'a'.repeat(40),
    ref: 'refs/heads/main',
    ...other,
  };
}

test('counts four-per-week interview pace independently for every intern and firm', (t) => {
  const f = fixture(t);
  const engine = f.open();
  const service = engine.handlers;
  const first = add(service);
  const second = add(service, { name: 'Jules Example', actor: 'jules-example' });
  const other = add(service, { firmName: 'Orion AI' });
  assert.deepEqual(engine.listFirms(), ['Katmai', 'Orion AI']);
  assert.throws(() => add(service), /overlapping assignment/);
  assert.throws(() => add(service, { repository: 'https://github.com/Katmai/Notebook' }), /owner\/name/);
  assert.throws(() => add(service, { startsAt: '2026-11-31' }), /valid program start date/);
  assert.equal(first.readoutAt, '2026-12-18');
  assert.equal(first.repository, 'katmai/notebook');
  assert.equal(first.actor, 'morgan-example');
  assert.equal(first.identity, 'awaiting_evidence');

  f.at(21 * 24);
  const log = (date, firmName = 'katmai', internId = first.id) => service.internsLogInterview({
    firmName, internId, occurredAt: date, outcome: 'May buy', notes: 'Asked about integration.\nFollow up on billing.',
  });
  log('2026-11-30');
  log('2026-12-06');
  log('2026-12-07');
  log('2026-12-15');
  log('2026-12-21');
  assert.throws(() => log('2026-12-22'), /after they occur/);
  assert.throws(() => log('2026-11-30', 'Orion AI'), /in this firm/);
  const view = f.open().handlers.internsState('KATMAI');
  assert.equal(view.firmName, 'Katmai');
  assert.equal(view.standards.interviewsGoal, 12);
  assert.equal(view.standards.readoutMinutes, 5);
  assert.deepEqual(view.interns[0].progress, {
    total: 5, inProgram: 4, weeks: [
      { week: 1, count: 2, target: 4 },
      { week: 2, count: 1, target: 4 },
      { week: 3, count: 1, target: 4 },
    ],
  });
  assert.equal(view.interns[0].interviews[0].outcome, 'May buy');
  assert.match(view.interns[0].interviews[0].notes, /\nFollow up/);
  assert.equal(view.interns[1].id, second.id);
  assert.equal(view.interns[1].progress.total, 0);
  assert.deepEqual(service.internsState('Orion AI').interns.map(({ id }) => id), [other.id]);
  assert.deepEqual(view.audit.filter(({ kind }) => kind === 'interview_logged').length, 5);
});

test('requires a verified assigned actor and repo to confirm identity, and nudges a missing first push', async (t) => {
  const f = fixture(t);
  const engine = f.open();
  const service = engine.handlers;
  const intern = add(service);
  const input = { firmName: 'Katmai', internId: intern.id };
  f.at(2);
  for (const evidence of [
    push(1, { actor: 'another-user' }),
    push(1, { repository: 'other/notebook' }),
    push(1, { ref: 'refs/tags/v1.0.0' }),
    push(1, { head: '0'.repeat(40) }),
    push(-1),
    push(3),
  ]) {
    f.respond(() => evidence);
    const result = await service.internsCheck(input);
    assert.equal(result.status, 'unreadable');
    assert.equal(result.snapshot.interns[0].identity, 'awaiting_evidence');
    assert.equal(result.snapshot.interns[0].lastPush, null);
    assert.deepEqual(result.created, []);
  }
  f.at(4 * 24);
  f.respond(() => NO_MATCH);
  const empty = await service.internsCheck(input);
  // The clock starts with the assignment, so a missing first push earns a gentle nudge.
  assert.equal(empty.snapshot.interns[0].pushStatus, 'reminder_due');
  assert.equal(empty.snapshot.interns[0].identity, 'awaiting_evidence');
  assert.deepEqual(empty.created.map(({ kind, firstPush }) => [kind, firstPush]), [['reminder', true]]);
  assert.deepEqual(engine.tick().created, []);
  f.respond(() => push(4 * 24));
  const confirmed = await service.internsCheck(input);
  assert.ok(confirmed.snapshot.reminders[0].supersededAt);
  assert.equal(confirmed.snapshot.interns[0].identity, 'confirmed');
  assert.equal(confirmed.snapshot.interns[0].pushStatus, 'on_track');
  assert.deepEqual(f.probes[0], {
    repository: 'katmai/notebook',
    actor: 'morgan-example',
    since: new Date(START - 1).toISOString(),
  });
  await assert.rejects(service.internsCheck({ firmName: 'Orion AI', internId: intern.id }), /in this firm/);
});

test('creates one 72-hour reminder and one 7-day escalation per verified quiet spell', async (t) => {
  const f = fixture(t);
  const engine = f.open();
  const service = engine.handlers;
  const intern = add(service);
  const input = { firmName: 'Katmai', internId: intern.id };
  f.at(1);
  f.respond(() => push(1));
  await service.internsCheck(input);

  f.at(49);
  f.respond(() => NO_MATCH);
  assert.equal((await service.internsCheck(input)).snapshot.interns[0].pushStatus, 'due');
  f.at(73);
  assert.deepEqual(engine.tick().created, []);
  f.respond(() => ({ status: 'unreadable', reason: 'incomplete_coverage', oldestObservedAt: push(2).observedAt }));
  const unreadable = await service.internsCheck(input);
  assert.equal(unreadable.snapshot.interns[0].pushStatus, 'unavailable');
  assert.equal(unreadable.snapshot.interns[0].lastCheck.oldestObservedAt, push(2).observedAt);
  assert.equal(unreadable.snapshot.interns[0].lastPush.eventId, push(1).eventId);
  assert.deepEqual(unreadable.created, []);
  f.respond(() => NO_MATCH);
  const first = await service.internsCheck(input);
  const [reminder] = first.created;
  assert.equal(reminder.kind, 'reminder');
  assert.equal(reminder.dueAt, push(73).observedAt);
  assert.equal(first.snapshot.reminders[0].actionable, true);
  assert.deepEqual((await service.internsCheck(input)).created, []);

  f.respond(() => ({ status: 'unreadable', reason: 'github_unavailable' }));
  const unknown = await service.internsCheck(input);
  assert.equal(unknown.snapshot.reminders[0].actionable, false);
  assert.throws(() => service.internsHandle({ firmName: 'Katmai', reminderId: reminder.id }), /Check GitHub/);
  f.respond(() => NO_MATCH);
  await service.internsCheck(input);
  assert.throws(() => service.internsHandle({ firmName: 'Orion AI', reminderId: reminder.id }), /in this firm/);
  const handled = service.internsHandle({ firmName: 'Katmai', reminderId: reminder.id });
  assert.equal(handled.reminders[0].handledAt, push(73).observedAt);
  assert.equal(handled.reminders[0].actionable, false);

  f.at(169);
  const late = await service.internsCheck(input);
  const [escalation] = late.created;
  assert.equal(escalation.kind, 'escalation');
  assert.equal(escalation.dueAt, push(169).observedAt);
  assert.deepEqual((await service.internsCheck(input)).created, []);
  assert.equal(f.open().handlers.internsState('Katmai').reminders.length, 2);
  f.at(170);
  f.respond(() => push(170));
  const reset = await service.internsCheck(input);
  assert.equal(reset.snapshot.interns[0].pushStatus, 'on_track');
  assert.equal(reset.snapshot.reminders[0].supersededAt, push(170).observedAt);

  f.at(242);
  f.respond(() => NO_MATCH);
  const next = await engine.internsCheckAll();
  assert.equal(next.skipped, 0);
  assert.deepEqual(next.outcomes, [{ ...input, status: 'not_observed', reason: 'no_matching_push' }]);
  assert.equal(next.created.length, 1);
  assert.notEqual(next.created[0].id, reminder.id);
  assert.equal(next.created[0].kind, 'reminder');
});

test('retains CLI writes that occur while a desktop GitHub check is in flight', async (t) => {
  const f = fixture(t);
  const desktop = f.open().handlers;
  const cli = f.open().handlers;
  const intern = add(desktop);
  const input = { firmName: 'Katmai', internId: intern.id };
  f.at(1);
  let respond;
  f.respond(() => new Promise((resolve) => { respond = resolve; }));
  const completion = desktop.internsCheck(input);
  cli.internsLogInterview({ ...input, occurredAt: START_DAY, notes: 'Kept during the probe' });
  respond(push(1));
  const result = await completion;
  assert.equal(result.snapshot.interns[0].interviews[0].notes, 'Kept during the probe');
  assert.equal(cli.internsState('Katmai').interns[0].identity, 'confirmed');
});

test('runs only the active company assignments and skips the gentle reminder when already a week quiet', async (t) => {
  const f = fixture(t);
  const engine = f.open();
  const service = engine.handlers;
  const intern = add(service);
  add(service, { firmName: 'BoxBox', startsAt: '2026-12-21' });
  add(service, { firmName: 'Incurable', startsAt: '2026-10-01' });
  f.at(1);
  f.respond(() => push(1));
  assert.equal((await engine.internsCheckAll()).outcomes.length, 1);
  f.at(169);
  f.respond(() => NO_MATCH);
  const summary = await engine.internsCheckAll();
  assert.equal(summary.outcomes.length, 1);
  assert.deepEqual(summary.created.map(({ kind }) => kind), ['escalation']);
  assert.deepEqual(engine.tick().created, []);
  assert.equal(service.internsState('Katmai').reminders[0].internId, intern.id);
  assert.equal(service.internsState('BoxBox').interns[0].pushStatus, 'not_started');
  assert.equal(service.internsState('Incurable').interns[0].pushStatus, 'program_over');
});
