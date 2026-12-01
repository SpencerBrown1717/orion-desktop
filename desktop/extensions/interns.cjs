'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STANDARDS = Object.freeze({
  interviewsGoal: 12,
  interviewsPerWeek: 4,
  weeks: 3,
  pushEveryDays: 2,
  pingAfterHours: 72,
  escalateAfterDays: 7,
  readoutMinutes: 5,
});
const MAX_FIRMS = 32;
const MAX_INTERNS = 100;
const MAX_INTERVIEWS = 200;
const MAX_AUDIT = 500;
const MAX_PROBES_PER_PASS = 24;
const PROBE_CONCURRENCY = 3;
const ONE_LINE_CONTROL = /[\x00-\x1f\x7f]/;
const MULTILINE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
const GITHUB_REPO = /^[a-z0-9_.-]{1,100}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function text(value, limit, complaint, { optional = false, multiline = false } = {}) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if ((!trimmed && !optional) || trimmed.length > limit ||
      (multiline ? MULTILINE_CONTROL : ONE_LINE_CONTROL).test(trimmed) ||
      (value !== undefined && value !== null && typeof value !== 'string')) {
    throw publicError(complaint);
  }
  return trimmed || null;
}

function firmScope(value) {
  const name = text(value, 100, 'Enter a firm name of 1 to 100 printable characters.');
  return { key: name.normalize('NFKC').toLowerCase(), name };
}

function parseDate(value, complaint) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw publicError(complaint);
  const date = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw publicError(complaint);
  }
  return value;
}

function localDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('-');
}

function startOfDay(date) {
  return Date.parse(date + 'T00:00:00');
}

function assignmentStart(intern) {
  // GitHub timestamps its events in whole seconds.
  return Math.max(startOfDay(intern.startsAt), Math.floor(Date.parse(intern.createdAt) / 1000) * 1000);
}

function defaultReadout(startsAt) {
  const date = new Date(startsAt + 'T00:00:00Z');
  let weekdays = STANDARDS.weeks * 5 - 1;
  while (weekdays > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) weekdays--;
  }
  return date.toISOString().slice(0, 10);
}

function assignment(repository, actor) {
  const repo = typeof repository === 'string' ? repository.trim().toLowerCase() : '';
  const login = typeof actor === 'string' ? actor.trim().toLowerCase() : '';
  const [owner, name, extra] = repo.split('/');
  if (extra !== undefined || !GITHUB_LOGIN.test(owner) || !GITHUB_REPO.test(name ?? '') ||
      name === '.' || name === '..' || name.endsWith('.git')) {
    throw publicError('Enter the assigned GitHub repository as owner/name.');
  }
  if (!GITHUB_LOGIN.test(login)) throw publicError('Enter the intern’s GitHub username.');
  return { repository: repo, actor: login };
}

function parseInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return date.toISOString();
}

function programPhase(intern, today) {
  if (today < intern.startsAt) return 'not_started';
  if (today > intern.readoutAt) return 'program_over';
  return null;
}

function pushStatus(intern, today) {
  const phase = programPhase(intern, today);
  if (phase) return phase;
  if (intern.lastCheck?.status === 'unreadable') return 'unavailable';
  if (!intern.lastPush) return 'awaiting_evidence';
  const asOf = Date.parse(intern.lastCheck?.checkedAt ?? intern.lastPush.observedAt);
  const quiet = asOf - Date.parse(intern.lastPush.observedAt);
  if (quiet >= STANDARDS.escalateAfterDays * DAY) return 'escalation_due';
  if (quiet >= STANDARDS.pingAfterHours * HOUR) return 'reminder_due';
  if (quiet >= STANDARDS.pushEveryDays * DAY) return 'due';
  return 'on_track';
}

function interviewProgress(intern) {
  const start = Date.parse(intern.startsAt + 'T00:00:00Z');
  const counts = Array(STANDARDS.weeks).fill(0);
  for (const interview of intern.interviews) {
    const days = (Date.parse(interview.occurredAt + 'T00:00:00Z') - start) / DAY;
    const weekIndex = Math.floor(days / 7);
    if (weekIndex >= 0 && weekIndex < STANDARDS.weeks) counts[weekIndex]++;
  }
  return {
    total: intern.interviews.length,
    inProgram: counts.reduce((sum, count) => sum + count, 0),
    weeks: counts.map((count, index) => ({ week: index + 1, count, target: STANDARDS.interviewsPerWeek })),
  };
}

function audit(program, kind, at, fields) {
  program.audit.unshift({ id: randomUUID(), kind, at, ...fields });
  program.audit.length = Math.min(program.audit.length, MAX_AUDIT);
}

function emptyProgram(name) {
  return { version: 1, firmName: name, interns: [], reminders: [], audit: [] };
}

function pendingReminders(program, intern, instant, today) {
  const status = pushStatus(intern, today);
  const kind = status === 'escalation_due' ? 'escalation' : status === 'reminder_due' ? 'reminder' : null;
  if (!kind) return [];
  const quietSince = intern.lastPush.observedAt;
  const sameSpell = program.reminders.filter((item) => item.internId === intern.id && item.quietSince === quietSince);
  if (sameSpell.some((item) => item.kind === kind)) return [];
  if (kind === 'escalation') {
    for (const reminder of sameSpell) {
      if (!reminder.handledAt && !reminder.supersededAt) reminder.supersededAt = instant;
    }
  }
  const delay = kind === 'escalation' ? STANDARDS.escalateAfterDays * DAY : STANDARDS.pingAfterHours * HOUR;
  const reminder = {
    id: randomUUID(),
    internId: intern.id,
    kind,
    dueAt: new Date(Date.parse(quietSince) + delay).toISOString(),
    quietSince,
    createdAt: instant,
    handledAt: null,
    supersededAt: null,
  };
  program.reminders.unshift(reminder);
  audit(program, 'reminder_created', instant, { internId: intern.id, reminderId: reminder.id, reminderKind: kind });
  return [{ firmName: program.firmName, ...reminder }];
}

const PROBE_REASONS = new Set([
  'no_matching_push', 'invalid_input', 'github_unavailable', 'invalid_response',
  'incomplete_coverage', 'coverage_limited', 'insufficient_coverage', 'gh_unavailable',
  'program_not_started', 'program_over',
]);

function probeResult(result, intern, at) {
  const oldestObservedAt = parseInstant(result?.oldestObservedAt);
  const summary = oldestObservedAt && oldestObservedAt <= at ? { oldestObservedAt } : {};
  if (result?.status === 'not_observed' || result?.status === 'unreadable') {
    const reason = PROBE_REASONS.has(result.reason)
      ? result.reason : result.status === 'not_observed' ? 'no_matching_push' : 'github_unavailable';
    return { ...summary, status: result.status, reason };
  }
  if (result?.status !== 'observed') return { ...summary, status: 'unreadable', reason: 'invalid_response' };
  const observedAt = parseInstant(result.observedAt);
  if (typeof result.repository !== 'string' || result.repository.toLowerCase() !== intern.repository ||
      typeof result.actor !== 'string' || result.actor.toLowerCase() !== intern.actor ||
      typeof result.eventId !== 'string' || !/^[1-9]\d{0,24}$/.test(result.eventId) ||
      typeof result.ref !== 'string' || !result.ref.startsWith('refs/heads/') ||
      result.ref.length <= 11 || result.ref.length > 1024 || /[\x00-\x20\x7f]/.test(result.ref) ||
      typeof result.head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(result.head) || /^0+$/.test(result.head) ||
      !observedAt || observedAt > at || Date.parse(observedAt) < assignmentStart(intern)) {
    return { ...summary, status: 'unreadable', reason: 'invalid_response' };
  }
  return {
    ...summary,
    status: 'observed',
    push: { eventId: result.eventId, observedAt, repository: intern.repository, actor: intern.actor, ref: result.ref, head: result.head.toLowerCase() },
  };
}

function createInterns({ directory, observeGithubPush = async () => ({ status: 'unreadable' }), now = () => new Date() }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'interns.sqlite3');
  fs.closeSync(fs.openSync(filename, 'a', 0o600));
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS intern_programs (
      firm_key TEXT PRIMARY KEY,
      state TEXT NOT NULL
    ) STRICT`);
  const get = db.prepare('SELECT state FROM intern_programs WHERE firm_key = ?');
  const list = db.prepare('SELECT firm_key, state FROM intern_programs ORDER BY firm_key');
  const names = db.prepare("SELECT json_extract(state, '$.firmName') AS name FROM intern_programs ORDER BY firm_key");
  const count = db.prepare('SELECT COUNT(*) AS count FROM intern_programs');
  const put = db.prepare(`INSERT INTO intern_programs (firm_key, state) VALUES (?, ?)
    ON CONFLICT (firm_key) DO UPDATE SET state = excluded.state`);
  const checking = new Map();
  let checkPass;

  function load(scope) {
    const row = get.get(scope.key);
    return row ? JSON.parse(row.state) : emptyProgram(scope.name);
  }

  function mutate(scope, action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = get.get(scope.key);
      const program = row ? JSON.parse(row.state) : emptyProgram(scope.name);
      const result = action(program);
      if (result.changed) {
        if (!row && count.get().count >= MAX_FIRMS) throw publicError('The local intern program supports up to 32 firms.');
        put.run(scope.key, JSON.stringify(program));
      }
      db.exec('COMMIT');
      return result.value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function snapshot(program, date = now()) {
    const today = localDay(date);
    const interns = program.interns.map(({ lastCheck, ...intern }) => ({
      ...intern,
      identity: intern.lastPush ? 'confirmed' : 'awaiting_evidence',
      lastCheck: lastCheck ? { checkedAt: lastCheck.checkedAt, status: lastCheck.status,
        ...(lastCheck.reason ? { reason: lastCheck.reason } : {}),
        ...(lastCheck.oldestObservedAt ? { oldestObservedAt: lastCheck.oldestObservedAt } : {}) } : null,
      pushStatus: pushStatus({ ...intern, lastCheck }, today),
      progress: interviewProgress(intern),
    }));
    const active = new Set(interns.filter(({ pushStatus: status }) =>
      status === 'reminder_due' || status === 'escalation_due').map(({ id }) => id));
    const reminders = program.reminders.map((item) => ({
      ...item,
      actionable: !item.handledAt && !item.supersededAt && active.has(item.internId),
    }));
    return { firmName: program.firmName, standards: STANDARDS, interns, reminders, audit: program.audit };
  }

  function internOf(program, internId) {
    const intern = typeof internId === 'string' && UUID.test(internId) &&
      program.interns.find(({ id }) => id === internId);
    if (!intern) throw publicError('Choose an intern in this firm.');
    return intern;
  }

  function add(input) {
    const scope = firmScope(input?.firmName);
    const name = text(input?.name, 120, 'Enter the intern’s name of 1 to 120 printable characters.');
    const startsAt = parseDate(input?.startsAt, 'Choose a valid program start date.');
    const readoutAt = defaultReadout(startsAt);
    const github = assignment(input?.repository, input?.actor);
    const date = now();
    const createdAt = date.toISOString();
    return mutate(scope, (program) => {
      if (program.interns.length >= MAX_INTERNS) throw publicError('This firm already has 100 interns.');
      const existing = program.interns.some((intern) =>
        intern.repository === github.repository && intern.actor === github.actor &&
        intern.readoutAt >= startsAt && readoutAt >= intern.startsAt);
      if (existing) throw publicError('An overlapping assignment already uses this repository and GitHub username.');
      const intern = {
        id: randomUUID(), name, startsAt, readoutAt, ...github, createdAt,
        lastPush: null, lastCheck: null, interviews: [],
      };
      program.interns.push(intern);
      audit(program, 'intern_added', createdAt, { internId: intern.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function logInterview(input) {
    const scope = firmScope(input?.firmName);
    const occurredAt = parseDate(input?.occurredAt, 'Choose a valid interview date.');
    const outcome = text(input?.outcome, 150, 'Keep the outcome to 150 printable characters.', { optional: true });
    const notes = text(input?.notes, 2000, 'Keep the interview notes to 2,000 characters.', { optional: true, multiline: true });
    const date = now();
    const loggedAt = date.toISOString();
    if (occurredAt > localDay(date)) throw publicError('Log interviews after they occur.');
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      if (intern.interviews.length >= MAX_INTERVIEWS) throw publicError('This intern already has 200 logged interviews.');
      const interview = { id: randomUUID(), occurredAt, outcome, notes, loggedAt };
      intern.interviews.unshift(interview);
      audit(program, 'interview_logged', loggedAt, { internId: intern.id, interviewId: interview.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  async function probe(scope, internId) {
    const current = load(scope);
    const initial = internOf(current, internId);
    const started = now();
    const startedAt = started.toISOString();
    const phase = programPhase(initial, localDay(started));
    if (phase) {
      const reason = phase === 'not_started' ? 'program_not_started' : 'program_over';
      return { status: 'not_observed', reason, snapshot: snapshot(current, started), created: [] };
    }
    const since = initial.lastPush?.observedAt ?? new Date(assignmentStart(initial) - 1).toISOString();
    let raw;
    try {
      raw = await observeGithubPush({ repository: initial.repository, actor: initial.actor, since });
    } catch {
      raw = { status: 'unreadable', reason: 'github_unavailable' };
    }
    const date = now();
    const checkedAt = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, internId);
      // A probe that began before a separately committed probe cannot replace it.
      if (intern.lastCheck && intern.lastCheck.startedAt > startedAt) {
        return { changed: false, value: { status: intern.lastCheck.status, reason: intern.lastCheck.reason,
          snapshot: snapshot(program, date), created: [] } };
      }
      const { push, ...result } = probeResult(raw, intern, checkedAt);
      const previousCheck = intern.lastCheck;
      intern.lastCheck = { ...result, startedAt, checkedAt };
      if (push && push.eventId !== intern.lastPush?.eventId &&
          (!intern.lastPush || push.observedAt > intern.lastPush.observedAt)) {
        intern.lastPush = push;
        for (const item of program.reminders) {
          if (item.internId === intern.id && !item.handledAt && !item.supersededAt) item.supersededAt = checkedAt;
        }
        audit(program, 'push_observed', checkedAt, { internId: intern.id, eventId: push.eventId });
      } else if (result.status === 'unreadable' &&
          (previousCheck?.status !== 'unreadable' || previousCheck.reason !== result.reason)) {
        audit(program, 'github_unavailable', checkedAt, { internId: intern.id, reason: result.reason });
      }
      const created = pendingReminders(program, intern, checkedAt, localDay(date));
      return { changed: true, value: { ...result, snapshot: snapshot(program, date), created } };
    });
  }

  async function check(input) {
    const scope = firmScope(input?.firmName);
    const internId = input?.internId;
    if (typeof internId !== 'string' || !UUID.test(internId)) throw publicError('Choose an intern in this firm.');
    const key = scope.key + ':' + internId;
    if (checking.has(key)) return { ...await checking.get(key), created: [] };
    const pending = probe(scope, internId);
    checking.set(key, pending);
    try {
      return await pending;
    } finally {
      checking.delete(key);
    }
  }

  function handle(input) {
    const scope = firmScope(input?.firmName);
    const id = input?.reminderId;
    const date = now();
    const handledAt = date.toISOString();
    return mutate(scope, (program) => {
      const item = typeof id === 'string' && UUID.test(id) && program.reminders.find(({ id: candidate }) => candidate === id);
      if (!item) throw publicError('Choose a reminder in this firm.');
      if (item.handledAt) return { changed: false, value: snapshot(program, date) };
      if (item.supersededAt) throw publicError('This reminder has been superseded.');
      const intern = internOf(program, item.internId);
      const status = pushStatus(intern, localDay(date));
      if (status !== 'reminder_due' && status !== 'escalation_due') {
        throw publicError('Check GitHub before marking this reminder handled.');
      }
      item.handledAt = handledAt;
      audit(program, 'reminder_handled', handledAt, { internId: item.internId, reminderId: item.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function tick() {
    const date = now();
    const instant = date.toISOString();
    const today = localDay(date);
    const created = [];
    for (const row of list.all()) {
      const loaded = JSON.parse(row.state);
      if (!loaded.interns.some((intern) => ['reminder_due', 'escalation_due'].includes(pushStatus(intern, today)))) continue;
      created.push(...mutate({ key: row.firm_key, name: loaded.firmName }, (program) => {
        const reminders = program.interns.flatMap((intern) => pendingReminders(program, intern, instant, today));
        return { changed: reminders.length > 0, value: reminders };
      }));
    }
    return { created };
  }

  async function runChecks() {
    const today = localDay(now());
    const candidates = list.all().flatMap((row) => {
      const program = JSON.parse(row.state);
      return program.interns
        .filter((intern) => !programPhase(intern, today))
        .map((intern) => ({ firmName: program.firmName, internId: intern.id, lastAt: intern.lastCheck?.checkedAt ?? '' }));
    });
    candidates.sort((left, right) => left.lastAt.localeCompare(right.lastAt));
    const scheduled = candidates.slice(0, MAX_PROBES_PER_PASS);
    const outcomes = [];
    const created = [];
    for (let offset = 0; offset < scheduled.length; offset += PROBE_CONCURRENCY) {
      const batch = scheduled.slice(offset, offset + PROBE_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(({ firmName, internId }) => check({ firmName, internId })));
      for (const [index, result] of settled.entries()) {
        const { firmName, internId } = batch[index];
        const outcome = result.status === 'fulfilled' ? result.value : { status: 'unreadable', reason: 'local_state_unavailable' };
        outcomes.push({ firmName, internId, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) });
        if (outcome.created) created.push(...outcome.created);
      }
    }
    return { outcomes, created, skipped: candidates.length - scheduled.length };
  }

  async function internsCheckAll() {
    if (checkPass) return checkPass;
    const pending = runChecks();
    checkPass = pending;
    try {
      return await pending;
    } finally {
      checkPass = undefined;
    }
  }

  return {
    handlers: {
      internsState(value) { return snapshot(load(firmScope(value))); },
      internsAdd: add,
      internsLogInterview: logInterview,
      internsCheck: check,
      internsHandle: handle,
    },
    errors: {
      internsState: 'The firm’s local intern program could not be read.',
      internsAdd: 'The intern could not be added.',
      internsLogInterview: 'The interview could not be logged.',
      internsCheck: 'The GitHub check could not be recorded.',
      internsHandle: 'The reminder could not be marked handled.',
    },
    internsCheckAll,
    listFirms() { return names.all().map(({ name }) => name); },
    tick,
    dispose() { db.close(); },
  };
}

module.exports = { createInterns };
