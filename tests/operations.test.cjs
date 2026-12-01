'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOperations, demoCsv, parsePipelineCsv } = require('../desktop/extensions/operations.cjs');

const TODAY = '2026-11-30T21:56:00.000Z';
const HEADER = 'company,contact,stage,last_contacted_at';
const MINUTE_MS = 60_000;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-operations-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  let clock = Date.parse(TODAY);
  const now = () => new Date(clock);
  const restart = () => createOperations(dir, { now });
  return { dir, now, restart, operations: restart(), advance: (minutes) => { clock += minutes * MINUTE_MS; } };
}

test('CSV accepts UTF-8 BOM, reordered headers, CRLF, doubled quotes and missing optional dates', () => {
  const csv = '\uFEFFcontact,stage,last_contacted_at,company\r\n"Pat ""PJ"" Lee",Proposal,,"Northstar, Inc."\r\n';
  assert.deepEqual(parsePipelineCsv(csv), [{
    company: 'Northstar, Inc.',
    contact: 'Pat "PJ" Lee',
    stage: 'proposal',
    lastContactedAt: null,
  }]);
});

test('CSV rejects malformed rows and invalid or duplicate pipeline records', () => {
  const cases = [
    [`${HEADER}\nUnclosed,"quote,lead,2026-11-11`, /unclosed/],
    [`${HEADER}\n"Company"extra,Contact,lead,`, /Malformed/],
    [`${HEADER}\nCompany,Contact,ready,`, /unsupported stage/],
    [`${HEADER}\nCompany,Contact,lead,2026-02-29`, /valid.*date/],
    [`${HEADER}\nCompany,Contact,lead,\ncompany,contact,won,`, /repeats/],
    [`${HEADER}\nCompany,Contact,lead`, /needs four fields/],
    ['contact,company,stage,engaged\nContact,Company,lead,', /Expected CSV columns/],
    [`${HEADER}\n`, /at least one/],
  ];
  for (const [csv, error] of cases) assert.throws(() => parsePipelineCsv(csv), error);
  assert.throws(() => parsePipelineCsv('🚀'.repeat(131_073)), /512 KiB/);
  const rows = Array.from({ length: 251 }, (_, index) => `Company ${index},Contact,lead,`).join('\n');
  assert.throws(() => parsePipelineCsv(`${HEADER}\n${rows}`), /up to 250/);
});

test('supervised review survives restart and approval records only eligible follow-ups', (t) => {
  const { operations, restart, now } = setup(t);
  assert.throws(() => operations.requestRun(), /Import a pipeline/);
  operations.importCsv(demoCsv(now()), { source: 'demo' });
  const request = operations.requestRun();
  const { id } = request.runs[0];
  assert.equal(request.runs[0].status, 'pending_approval');
  assert.equal(request.runs[0].report, undefined);
  assert.equal(request.dataset.source, 'demo');
  assert.match(request.dataset.sha256, /^[a-f0-9]{64}$/);
  assert.equal(request.dataset.rows, undefined);
  assert.throws(() => operations.requestRun(), /awaiting approval/);

  const reopened = restart();
  const { runs, audit } = reopened.approveRun(id);
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].dataset.sha256, request.dataset.sha256);
  assert.equal(runs[0].report.total, 5);
  assert.equal(runs[0].report.open, 4);
  assert.deepEqual(runs[0].report.followUps.map(({ stage }) => stage), ['proposal', 'qualified', 'lead']);
  assert.deepEqual(runs[0].report.followUps.map(({ daysSinceContact }) => daysSinceContact), [6, 11, null]);
  assert.deepEqual(audit.slice(0, 3).map(({ event }) => event), ['run_completed', 'run_approved', 'run_requested']);
  assert.deepEqual(restart().snapshot().runs, runs);
  assert.throws(() => reopened.approveRun(id), /no longer awaiting/);
});

test('invalid imports leave state intact and replacing input supersedes a pending review', (t) => {
  const { operations, now } = setup(t);
  operations.importCsv(demoCsv(now()), { source: 'demo' });
  const pending = operations.requestRun();
  assert.throws(() => operations.importCsv(`${HEADER}\nCompany,Contact,lead,2027-01-01`), /future/);
  assert.deepEqual(operations.snapshot(), pending);
  const changed = operations.importCsv(`${HEADER}\nReal Company,Real Contact,lead,`, { name: 'pipeline.csv' });
  assert.equal(changed.dataset.name, 'pipeline.csv');
  assert.equal(changed.dataset.source, 'import');
  assert.equal(changed.runs[0].status, 'superseded');
  assert.throws(() => operations.approveRun(pending.runs[0].id), /no longer awaiting/);
  const next = operations.requestRun();
  const rejected = operations.rejectRun(next.runs[0].id);
  assert.equal(rejected.runs[0].status, 'rejected');
  assert.equal(rejected.runs[0].report, undefined);
});

test('automatic schedule advances once after downtime, and respects pause across restart', (t) => {
  const { operations, now, advance, restart } = setup(t);
  operations.importCsv(demoCsv(now()), { source: 'demo' });
  operations.configure({ mode: 'automatic', intervalMinutes: 15 });
  assert.equal(operations.tick().runs.length, 0);
  advance(45);
  const current = restart();
  const state = current.tick();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].trigger, 'schedule');
  assert.equal(state.runs[0].status, 'completed');
  assert.equal(state.settings.nextRunAt, '2026-11-30T22:56:00.000Z');
  assert.deepEqual(current.tick(), state);

  current.configure({ paused: true });
  advance(45);
  const paused = restart();
  assert.equal(paused.tick().settings.nextRunAt, null);
  assert.equal(paused.snapshot().runs.length, 1);
  assert.throws(() => paused.requestRun(), /Resume/);

  paused.configure({ paused: false });
  advance(15);
  assert.equal(paused.tick().runs.length, 2);
  assert.equal(paused.requestRun().runs[0].trigger, 'manual');
});

test('supervised schedule queues one approval and switching mode preserves the pending decision', (t) => {
  const { operations, now, advance } = setup(t);
  operations.importCsv(demoCsv(now()), { source: 'demo' });
  operations.configure({ intervalMinutes: 1 });
  advance(1);
  const pending = operations.tick().runs[0];
  assert.equal(pending.status, 'pending_approval');
  advance(1);
  const waiting = operations.tick();
  assert.equal(waiting.runs.length, 1);
  assert.equal(waiting.audit[0].event, 'schedule_skipped');
  operations.configure({ mode: 'automatic', paused: true });
  assert.throws(() => operations.approveRun(pending.id), /Resume/);
  const cleared = operations.rejectRun(pending.id);
  assert.equal(cleared.runs[0].status, 'rejected');
  operations.configure({ paused: false });
  advance(1);
  assert.equal(operations.tick().runs[0].status, 'completed');
});

test('failed disk commit does not change the in-memory operations or leave a temporary file', (t) => {
  const { dir, operations, now } = setup(t);
  fs.mkdirSync(path.join(dir, 'operations.json'));
  assert.throws(() => operations.importCsv(demoCsv(now()), { source: 'demo' }));
  assert.equal(operations.snapshot().dataset, null);
  assert.deepEqual(fs.readdirSync(dir), ['operations.json']);
});
