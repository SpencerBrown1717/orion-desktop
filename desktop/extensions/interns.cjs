'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const cadence = require('./intern-cadence.cjs');
const { LABELS, validChatId } = require('./intern-channels.cjs');

const {
  ASKS, DAY, HOUR, RESULTS, STANDARDS, askStats, assignmentStart, atLocal, defaultReadout, interviewProgress,
  localDay, nextSendTime, programPhase, programWeek, pushStats, pushStatus, quietSince, readoutReminderDay,
  scheduledMessages,
} = cadence;

const MAX_FIRMS = 32;
const MAX_INTERNS = 100;
const MAX_INTERVIEWS = 200;
const MAX_AUDIT = 500;
const MAX_MESSAGES = 300;
const MAX_PUSH_LOG = 120;
const MAX_DISMISSED = 500;
const MAX_PROBES_PER_PASS = 24;
const PROBE_CONCURRENCY = 3;
const MAX_ATTEMPTS = 5;
const RETRY_DELAYS = [5, 15, 60, 180].map(minutes => minutes * 60_000);
const MESSAGE_TTL = 36 * HOUR;
const GITHUB_GRACE = 45 * 60_000;
const ONE_LINE_CONTROL = /[\x00-\x1f\x7f]/;
const MULTILINE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
const GITHUB_REPO = /^[a-z0-9_.-]{1,100}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const EMAIL = /^[^\s@<>()[\]",;:\\]+@[^\s@<>()[\]",;:\\]+\.[^\s@<>()[\]",;:\\]+$/;
const LABEL = /^[^\x00-\x1f\x7f,]{1,50}$/;
const ONBOARDING_STEPS = ['nda', 'github', 'chat', 'welcome'];
const ACCESS_REASONS = new Set(['github_unavailable', 'gh_unavailable', 'invalid_input']);
const DISMISSABLE = new Set(['channel', 'delivery', 'github', 'readout', 'onboarding', 'recap', 'contact']);
const CHANNELS = ['discord', 'slack'];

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

function optionalEmail(value, complaint = 'Enter a valid email address, or leave it blank.') {
  const trimmed = typeof value === 'string' ? value.trim() : value;
  if (trimmed === '' || trimmed === null || trimmed === undefined) return null;
  if (typeof trimmed !== 'string' || trimmed.length > 254 || !EMAIL.test(trimmed)) throw publicError(complaint);
  return trimmed;
}

function optionalChatId(kind, value) {
  const trimmed = typeof value === 'string' ? value.trim() : value;
  if (trimmed === '' || trimmed === null || trimmed === undefined) return null;
  if (!validChatId(kind, trimmed)) {
    throw publicError(kind === 'discord'
      ? 'Enter a Discord user ID: the long number from Copy User ID in Discord.'
      : 'Enter a Slack member ID that starts with U or W, from Copy member ID in Slack.');
  }
  return trimmed;
}

function ccList(value) {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,;]+/) : null;
  const complaint = 'Enter up to 5 CC email addresses, separated by commas.';
  if (!entries) throw publicError(complaint);
  const seen = new Set();
  const emails = [];
  for (const entry of entries) {
    if (entry === '') continue;
    const email = optionalEmail(entry, complaint);
    if (!email || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    emails.push(email);
  }
  if (emails.length > 5) throw publicError(complaint);
  return emails;
}

function interviewLabel(value) {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!LABEL.test(label)) throw publicError('Enter an interview label of 1 to 50 characters without commas.');
  return label;
}

function parseInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return date.toISOString();
}

function clean(value, limit) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, ' ')
      .replace(/\s+/g, ' ').trim().slice(0, limit)
    : '';
}

function has(input, key) {
  return Boolean(input) && Object.hasOwn(input, key) && input[key] !== undefined;
}

function defaultSettings() {
  return {
    autoPost: true,
    managerName: null,
    managerEmail: null,
    managerDiscordId: null,
    managerSlackId: null,
    ccEmails: [],
    interviewLabel: 'interview',
  };
}

/** Programs saved by 0.4 gain the 0.5 fields without losing any evidence. */
function upgrade(program) {
  program.version = 2;
  program.settings = { ...defaultSettings(), ...(program.settings ?? {}) };
  program.interns ??= [];
  program.reminders ??= [];
  program.messages ??= [];
  program.dismissed ??= {};
  program.audit ??= [];
  for (const intern of program.interns) {
    intern.email ??= null;
    intern.discordId ??= null;
    intern.slackId ??= null;
    intern.endedAt ??= null;
    intern.assignedAt ??= null;
    intern.onboarding ??= {};
    intern.pushLog ??= intern.lastPush ? [{ eventId: intern.lastPush.eventId, observedAt: intern.lastPush.observedAt }] : [];
    intern.ignoredIssues ??= [];
    intern.unavailableSince ??= null;
    for (const interview of intern.interviews) {
      interview.ask ??= null;
      interview.askResult ??= null;
      interview.source ??= 'desktop';
    }
  }
  return program;
}

function emptyProgram(name) {
  return upgrade({ version: 2, firmName: name, interns: [], reminders: [], audit: [] });
}

function audit(program, kind, at, fields) {
  program.audit.unshift({ id: randomUUID(), kind, at, ...fields });
  program.audit.length = Math.min(program.audit.length, MAX_AUDIT);
}

function queueMessage(program, instant, { kind, key, internId, reminderId = null, week = null, notBefore = instant }) {
  if (program.messages.some(message => message.key === key)) return null;
  const message = {
    id: randomUUID(), key, kind, internId, reminderId, week, status: 'queued', createdAt: instant,
    nextAttemptAt: notBefore, attempts: 0, channels: {}, sentText: null, sentAt: null, closedAt: null, reason: null,
  };
  program.messages.unshift(message);
  if (program.messages.length > MAX_MESSAGES) {
    const keep = program.messages.filter(entry => entry.status === 'queued');
    const closed = program.messages.filter(entry => entry.status !== 'queued').slice(0, Math.max(0, MAX_MESSAGES - keep.length));
    program.messages = [...keep, ...closed].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }
  return message;
}

function cancelMessage(message, instant, reason) {
  message.status = 'canceled';
  message.reason = reason;
  message.closedAt = instant;
}

/** Closes reminders and queued nudges that no longer describe the intern's work. */
function closeOpenWork(program, internId, instant, { allMessages = false } = {}) {
  for (const reminder of program.reminders) {
    if (reminder.internId === internId && !reminder.handledAt && !reminder.supersededAt) reminder.supersededAt = instant;
  }
  for (const message of program.messages) {
    if (message.internId === internId && message.status === 'queued' && (allMessages || message.reminderId)) {
      cancelMessage(message, instant, 'superseded');
    }
  }
}

function pendingReminders(program, intern, instant, today, deliverable) {
  const status = pushStatus(intern, today);
  const kind = status === 'escalation_due' ? 'escalation' : status === 'reminder_due' ? 'reminder' : null;
  if (!kind) return [];
  const since = quietSince(intern);
  const sameSpell = program.reminders.filter(item => item.internId === intern.id && item.quietSince === since);
  if (sameSpell.some(item => item.kind === kind)) return [];
  if (kind === 'escalation') {
    for (const reminder of sameSpell) {
      if (!reminder.handledAt && !reminder.supersededAt) reminder.supersededAt = instant;
    }
    for (const message of program.messages) {
      if (message.status === 'queued' && sameSpell.some(reminder => reminder.id === message.reminderId)) {
        cancelMessage(message, instant, 'superseded');
      }
    }
  }
  const delay = kind === 'escalation' ? STANDARDS.escalateAfterDays * DAY : STANDARDS.pingAfterHours * HOUR;
  const reminder = {
    id: randomUUID(),
    internId: intern.id,
    kind,
    firstPush: !intern.lastPush,
    dueAt: new Date(Date.parse(since) + delay).toISOString(),
    quietSince: since,
    createdAt: instant,
    handledAt: null,
    handledBy: null,
    supersededAt: null,
  };
  program.reminders.unshift(reminder);
  audit(program, 'reminder_created', instant, { internId: intern.id, reminderId: reminder.id, reminderKind: kind });
  const message = deliverable ? queueMessage(program, instant, {
    kind, key: 'push:' + reminder.id, internId: intern.id, reminderId: reminder.id,
    notBefore: nextSendTime(new Date(instant)).toISOString(),
  }) : null;
  return [{ firmName: program.firmName, ...reminder, queued: Boolean(message) }];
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

function importIssues(program, intern, issues, instant) {
  const known = new Set(intern.interviews.filter(entry => entry.issueNumber).map(entry => entry.issueNumber));
  let count = 0;
  for (const issue of issues) {
    if (intern.interviews.length >= MAX_INTERVIEWS) break;
    if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || known.has(issue.number) ||
        intern.ignoredIssues.includes(issue.number)) continue;
    const created = parseInstant(issue.createdAt);
    if (!created || created > instant) continue;
    const url = typeof issue.url === 'string' && issue.url.length <= 300 &&
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/.test(issue.url) ? issue.url : null;
    intern.interviews.unshift({
      id: randomUUID(), occurredAt: localDay(new Date(created)), outcome: clean(issue.title, 150) || 'Customer interview',
      notes: null, ask: null, askResult: null, source: 'github', issueNumber: issue.number, url, loggedAt: instant,
    });
    known.add(issue.number);
    count++;
  }
  if (count) audit(program, 'interviews_imported', instant, { internId: intern.id, count });
  return count;
}

function onboardingSteps(program, intern) {
  const saved = intern.onboarding ?? {};
  const welcome = program.messages.find(message => message.key === 'welcome:' + intern.id &&
    (message.status === 'sent' || message.status === 'partial'));
  const firstPush = intern.pushLog.at(-1)?.observedAt ?? intern.lastPush?.observedAt ?? null;
  const firstInterview = intern.interviews.map(entry => entry.occurredAt).sort()[0] ?? null;
  // A manual step can also be completed by evidence; auto marks the steps Orion completed itself.
  return [
    { step: 'nda', label: 'NDA signed', done: Boolean(saved.nda), at: saved.nda ?? null, manual: true, auto: false },
    { step: 'github', label: 'GitHub access', done: Boolean(saved.github || firstPush), at: saved.github ?? firstPush,
      manual: true, auto: !saved.github && Boolean(firstPush) },
    { step: 'chat', label: 'Added to team chat', done: Boolean(saved.chat), at: saved.chat ?? null, manual: true, auto: false },
    { step: 'welcome', label: 'Welcome posted', done: Boolean(saved.welcome || welcome), at: saved.welcome ?? welcome?.sentAt ?? null,
      manual: true, auto: !saved.welcome && Boolean(welcome) },
    { step: 'push', label: 'First verified push', done: Boolean(firstPush), at: firstPush, manual: false, auto: true },
    { step: 'interview', label: 'First interview logged', done: Boolean(firstInterview),
      at: firstInterview ? new Date(atLocal(firstInterview, 12)).toISOString() : null, manual: false, auto: true },
  ];
}

function messageView(message) {
  const { id, key, kind, internId, reminderId, week, status, createdAt, nextAttemptAt, attempts, channels, sentText, sentAt, closedAt, reason } = message;
  return structuredClone({ id, key, kind, internId, reminderId, week, status, createdAt, nextAttemptAt, attempts, channels, sentText, sentAt, closedAt, reason });
}

function relevant(intern, today, leadDays) {
  const phase = programPhase(intern, today);
  if (phase === null) return true;
  if (phase !== 'not_started') return false;
  return (Date.parse(intern.startsAt + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / DAY <= leadDays;
}

function listNames(kinds) {
  return kinds.map(kind => LABELS[kind]).join(' and ');
}

function createInterns({
  directory,
  observeGithubPush = async () => ({ status: 'unreadable' }),
  observeGithubInterviews = null,
  connectedFirms = () => new Set(),
  now = () => new Date(),
}) {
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
    return row ? upgrade(JSON.parse(row.state)) : emptyProgram(scope.name);
  }

  function programs() {
    return list.all().map(row => ({ key: row.firm_key, program: upgrade(JSON.parse(row.state)) }));
  }

  function mutate(scope, action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = get.get(scope.key);
      const program = row ? upgrade(JSON.parse(row.state)) : emptyProgram(scope.name);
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

  function deliverable(key, program) {
    return program.settings.autoPost === true && connectedFirms().has(key);
  }

  function internView(program, intern, date) {
    const today = localDay(date);
    const { lastCheck, pushLog: _log, ignoredIssues: _ignored, unavailableSince: _since, onboarding: _steps, ...stored } = intern;
    const phase = programPhase(intern, today);
    return structuredClone({
      ...stored,
      identity: intern.lastPush ? 'confirmed' : 'awaiting_evidence',
      lastCheck: lastCheck ? { checkedAt: lastCheck.checkedAt, status: lastCheck.status,
        ...(lastCheck.reason ? { reason: lastCheck.reason } : {}),
        ...(lastCheck.oldestObservedAt ? { oldestObservedAt: lastCheck.oldestObservedAt } : {}) } : null,
      pushStatus: pushStatus(intern, today),
      phase,
      week: phase ? null : programWeek(intern.startsAt, today),
      progress: interviewProgress(intern),
      asks: askStats(intern),
      pushStats: pushStats(intern, date.getTime()),
      onboarding: onboardingSteps(program, intern),
    });
  }

  function snapshot(program, date = now()) {
    const today = localDay(date);
    const interns = program.interns.map(intern => internView(program, intern, date));
    const active = new Set(interns.filter(({ pushStatus: status }) =>
      status === 'reminder_due' || status === 'escalation_due').map(({ id }) => id));
    const reminders = program.reminders.map(item => ({
      ...item,
      actionable: !item.handledAt && !item.supersededAt && active.has(item.internId),
    }));
    return {
      firmName: program.firmName,
      standards: STANDARDS,
      settings: structuredClone(program.settings),
      interns,
      reminders,
      messages: program.messages.slice(0, 80).map(messageView),
      audit: program.audit,
      today,
    };
  }

  function internOf(program, internId) {
    const intern = typeof internId === 'string' && UUID.test(internId) &&
      program.interns.find(({ id }) => id === internId);
    if (!intern) throw publicError('Choose an intern in this firm.');
    return intern;
  }

  function interviewOf(intern, interviewId) {
    const interview = typeof interviewId === 'string' && UUID.test(interviewId) &&
      intern.interviews.find(({ id }) => id === interviewId);
    if (!interview) throw publicError('Choose an interview for this intern.');
    return interview;
  }

  function overlaps(program, github, startsAt, readoutAt, exceptId) {
    return program.interns.some(intern => intern.id !== exceptId &&
      intern.repository === github.repository && intern.actor === github.actor &&
      intern.readoutAt >= startsAt && readoutAt >= intern.startsAt);
  }

  function contactFields(input) {
    const fields = {};
    if (has(input, 'email')) fields.email = optionalEmail(input.email);
    if (has(input, 'discordId')) fields.discordId = optionalChatId('discord', input.discordId);
    if (has(input, 'slackId')) fields.slackId = optionalChatId('slack', input.slackId);
    return fields;
  }

  function ask(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !Object.hasOwn(ASKS, value)) throw publicError('Choose an ask from the list, or leave it blank.');
    return value;
  }

  function askResult(value, askValue) {
    if (!askValue) return null;
    if (value === undefined || value === null || value === '') return 'pending';
    if (typeof value !== 'string' || !Object.hasOwn(RESULTS, value)) throw publicError('Choose yes, no or pending for the ask result.');
    return value;
  }

  function createFirm(input) {
    const scope = firmScope(input?.firmName);
    const date = now();
    return mutate(scope, program => ({ changed: !get.get(scope.key), value: snapshot(program, date) }));
  }

  function add(input) {
    const scope = firmScope(input?.firmName);
    const name = text(input?.name, 120, 'Enter the intern’s name of 1 to 120 printable characters.');
    const startsAt = parseDate(input?.startsAt, 'Choose a valid program start date.');
    const readoutAt = defaultReadout(startsAt);
    const github = assignment(input?.repository, input?.actor);
    const contact = contactFields(input);
    const date = now();
    const createdAt = date.toISOString();
    return mutate(scope, (program) => {
      if (program.interns.length >= MAX_INTERNS) throw publicError('This firm already has 100 interns.');
      if (overlaps(program, github, startsAt, readoutAt)) {
        throw publicError('An overlapping assignment already uses this repository and GitHub username.');
      }
      const intern = upgrade({ interns: [{
        id: randomUUID(), name, startsAt, readoutAt, ...github, createdAt,
        email: null, discordId: null, slackId: null, ...contact,
        lastPush: null, lastCheck: null, interviews: [],
      }] }).interns[0];
      program.interns.push(intern);
      audit(program, 'intern_added', createdAt, { internId: intern.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function edit(input) {
    const scope = firmScope(input?.firmName);
    const changes = contactFields(input);
    if (has(input, 'name')) changes.name = text(input.name, 120, 'Enter the intern’s name of 1 to 120 printable characters.');
    const startsAt = has(input, 'startsAt') ? parseDate(input.startsAt, 'Choose a valid program start date.') : null;
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      const github = has(input, 'repository') || has(input, 'actor')
        ? assignment(input.repository ?? intern.repository, input.actor ?? intern.actor)
        : { repository: intern.repository, actor: intern.actor };
      const start = startsAt ?? intern.startsAt;
      const readoutAt = startsAt ? defaultReadout(startsAt) : intern.readoutAt;
      const reassigned = github.repository !== intern.repository || github.actor !== intern.actor;
      const rescheduled = start !== intern.startsAt;
      if ((reassigned || rescheduled) && overlaps(program, github, start, readoutAt, intern.id)) {
        throw publicError('An overlapping assignment already uses this repository and GitHub username.');
      }
      Object.assign(intern, changes);
      if (reassigned || rescheduled) {
        // Evidence for the old assignment cannot count toward the new one.
        Object.assign(intern, github, { startsAt: start, readoutAt, lastPush: null, lastCheck: null, unavailableSince: null });
        if (reassigned) intern.assignedAt = instant;
        closeOpenWork(program, intern.id, instant);
      }
      audit(program, 'intern_edited', instant, { internId: intern.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function end(input) {
    const scope = firmScope(input?.firmName);
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      if (intern.endedAt) return { changed: false, value: snapshot(program, date) };
      intern.endedAt = instant;
      closeOpenWork(program, intern.id, instant, { allMessages: true });
      audit(program, 'intern_ended', instant, { internId: intern.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function remove(input) {
    const scope = firmScope(input?.firmName);
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      program.interns = program.interns.filter(({ id }) => id !== intern.id);
      program.reminders = program.reminders.filter(({ internId }) => internId !== intern.id);
      program.messages = program.messages.filter(({ internId }) => internId !== intern.id);
      for (const key of Object.keys(program.dismissed)) {
        if (key.endsWith(':' + intern.id)) delete program.dismissed[key];
      }
      audit(program, 'intern_removed', instant, { internId: intern.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function onboard(input) {
    const scope = firmScope(input?.firmName);
    if (!ONBOARDING_STEPS.includes(input?.step)) throw publicError('Choose an onboarding step: NDA, GitHub access, team chat or welcome.');
    if (typeof input?.done !== 'boolean') throw publicError('Choose whether the onboarding step is done.');
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input.internId);
      intern.onboarding[input.step] = input.done ? instant : null;
      audit(program, 'onboarding_updated', instant, { internId: intern.id, step: input.step });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function logInterview(input) {
    const scope = firmScope(input?.firmName);
    const occurredAt = parseDate(input?.occurredAt, 'Choose a valid interview date.');
    const outcome = text(input?.outcome, 150, 'Keep the outcome to 150 printable characters.', { optional: true });
    const notes = text(input?.notes, 2000, 'Keep the interview notes to 2,000 characters.', { optional: true, multiline: true });
    const madeAsk = ask(input?.ask);
    const result = askResult(input?.askResult, madeAsk);
    const date = now();
    const loggedAt = date.toISOString();
    if (occurredAt > localDay(date)) throw publicError('Log interviews after they occur.');
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      if (intern.interviews.length >= MAX_INTERVIEWS) throw publicError('This intern already has 200 logged interviews.');
      const interview = { id: randomUUID(), occurredAt, outcome, notes, ask: madeAsk, askResult: result, source: 'desktop', loggedAt };
      intern.interviews.unshift(interview);
      audit(program, 'interview_logged', loggedAt, { internId: intern.id, interviewId: interview.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function updateInterview(input) {
    const scope = firmScope(input?.firmName);
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      const interview = interviewOf(intern, input?.interviewId);
      const madeAsk = has(input, 'ask') ? ask(input.ask) : interview.ask;
      const result = has(input, 'askResult') || has(input, 'ask')
        ? askResult(has(input, 'askResult') ? input.askResult : interview.askResult, madeAsk) : interview.askResult;
      interview.ask = madeAsk;
      interview.askResult = result;
      audit(program, 'interview_updated', instant, { internId: intern.id, interviewId: interview.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function removeInterview(input) {
    const scope = firmScope(input?.firmName);
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, input?.internId);
      const interview = interviewOf(intern, input?.interviewId);
      intern.interviews = intern.interviews.filter(({ id }) => id !== interview.id);
      // A removed GitHub interview stays removed on the next import.
      if (interview.issueNumber && !intern.ignoredIssues.includes(interview.issueNumber)) {
        intern.ignoredIssues = [interview.issueNumber, ...intern.ignoredIssues].slice(0, MAX_INTERVIEWS);
      }
      audit(program, 'interview_removed', instant, { internId: intern.id, interviewId: interview.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function saveSettings(input) {
    const scope = firmScope(input?.firmName);
    const changes = {};
    if (has(input, 'autoPost')) {
      if (typeof input.autoPost !== 'boolean') throw publicError('Choose whether Orion posts to the team channel automatically.');
      changes.autoPost = input.autoPost;
    }
    if (has(input, 'managerName')) changes.managerName = text(input.managerName, 80, 'Keep the manager name to 80 printable characters.', { optional: true });
    if (has(input, 'managerEmail')) changes.managerEmail = optionalEmail(input.managerEmail, 'Enter a valid manager email address, or leave it blank.');
    if (has(input, 'managerDiscordId')) changes.managerDiscordId = optionalChatId('discord', input.managerDiscordId);
    if (has(input, 'managerSlackId')) changes.managerSlackId = optionalChatId('slack', input.managerSlackId);
    if (has(input, 'ccEmails')) changes.ccEmails = ccList(input.ccEmails);
    if (has(input, 'interviewLabel')) changes.interviewLabel = interviewLabel(input.interviewLabel);
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      Object.assign(program.settings, changes);
      audit(program, 'settings_saved', instant, {});
      return { changed: true, value: snapshot(program, date) };
    });
  }

  function dismiss(input) {
    const scope = firmScope(input?.firmName);
    const id = input?.needId;
    if (typeof id !== 'string' || id.length > 300 || ONE_LINE_CONTROL.test(id) || !id.includes(':')) {
      throw publicError('Choose an item from Needs you.');
    }
    const kind = id.slice(0, id.indexOf(':'));
    if (kind === 'escalation' || kind === 'reminder') throw publicError('Mark it handled instead, so the reminder record stays accurate.');
    if (!DISMISSABLE.has(kind)) throw publicError('Choose an item from Needs you.');
    const date = now();
    const instant = date.toISOString();
    return mutate(scope, (program) => {
      program.dismissed[id] = instant;
      const entries = Object.entries(program.dismissed).sort((left, right) => right[1].localeCompare(left[1]));
      program.dismissed = Object.fromEntries(entries.slice(0, MAX_DISMISSED));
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
      return { status: 'not_observed', reason, snapshot: snapshot(current, started), created: [], imported: 0 };
    }
    const since = initial.lastPush?.observedAt ?? new Date(assignmentStart(initial) - 1).toISOString();
    let raw;
    try {
      raw = await observeGithubPush({ repository: initial.repository, actor: initial.actor, since });
    } catch {
      raw = { status: 'unreadable', reason: 'github_unavailable' };
    }
    let issues = null;
    if (observeGithubInterviews) {
      try {
        const found = await observeGithubInterviews({
          repository: initial.repository, actor: initial.actor, label: current.settings.interviewLabel,
          since: new Date(atLocal(initial.startsAt)).toISOString(),
        });
        if (found?.status === 'observed' && Array.isArray(found.issues)) issues = found.issues;
      } catch {
        // Interview import is optional evidence; the push check stands on its own.
      }
    }
    const date = now();
    const checkedAt = date.toISOString();
    return mutate(scope, (program) => {
      const intern = internOf(program, internId);
      // A probe that began before a separately committed probe cannot replace it.
      if (intern.lastCheck && intern.lastCheck.startedAt > startedAt) {
        return { changed: false, value: { status: intern.lastCheck.status, reason: intern.lastCheck.reason,
          snapshot: snapshot(program, date), created: [], imported: 0 } };
      }
      // An edit during the probe changed what this evidence is about.
      if (intern.repository !== initial.repository || intern.actor !== initial.actor ||
          intern.startsAt !== initial.startsAt || intern.endedAt) {
        return { changed: false, value: { status: 'unreadable', reason: 'invalid_input', snapshot: snapshot(program, date), created: [], imported: 0 } };
      }
      const { push, ...result } = probeResult(raw, intern, checkedAt);
      const previousCheck = intern.lastCheck;
      intern.lastCheck = { ...result, startedAt, checkedAt };
      if (result.status === 'unreadable' && ACCESS_REASONS.has(result.reason)) intern.unavailableSince ??= checkedAt;
      else intern.unavailableSince = null;
      if (push && push.eventId !== intern.lastPush?.eventId &&
          (!intern.lastPush || push.observedAt > intern.lastPush.observedAt)) {
        intern.lastPush = push;
        intern.pushLog = [{ eventId: push.eventId, observedAt: push.observedAt }, ...intern.pushLog].slice(0, MAX_PUSH_LOG);
        closeOpenWork(program, intern.id, checkedAt);
        audit(program, 'push_observed', checkedAt, { internId: intern.id, eventId: push.eventId });
      } else if (result.status === 'unreadable' &&
          (previousCheck?.status !== 'unreadable' || previousCheck.reason !== result.reason)) {
        audit(program, 'github_unavailable', checkedAt, { internId: intern.id, reason: result.reason });
      }
      const imported = issues ? importIssues(program, intern, issues, checkedAt) : 0;
      const created = pendingReminders(program, intern, checkedAt, localDay(date), deliverable(scope.key, program));
      return { changed: true, value: { ...result, snapshot: snapshot(program, date), created, imported } };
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
      item.handledBy = 'manager';
      audit(program, 'reminder_handled', handledAt, { internId: item.internId, reminderId: item.id });
      return { changed: true, value: snapshot(program, date) };
    });
  }

  /** Creates the push reminders and calendar messages that are due now. */
  function tick() {
    const date = now();
    const instant = date.toISOString();
    const today = localDay(date);
    const created = [];
    const messages = [];
    for (const { key, program: loaded } of programs()) {
      const canPost = deliverable(key, loaded);
      const remind = loaded.interns.some(intern => ['reminder_due', 'escalation_due'].includes(pushStatus(intern, today)));
      const calendar = canPost && loaded.interns.some(intern =>
        scheduledMessages(intern, date).some(item => !loaded.messages.some(message => message.key === item.key)));
      if (!remind && !calendar) continue;
      const result = mutate({ key, name: loaded.firmName }, (program) => {
        const reminders = program.interns.flatMap(intern => pendingReminders(program, intern, instant, today, canPost));
        const queued = [];
        if (canPost) {
          for (const intern of program.interns) {
            for (const item of scheduledMessages(intern, date)) {
              const message = queueMessage(program, instant, { ...item, internId: intern.id });
              if (message) queued.push({ firmName: program.firmName, ...messageView(message) });
            }
          }
        }
        return { changed: reminders.length + queued.length > 0, value: { reminders, queued } };
      });
      created.push(...result.reminders);
      messages.push(...result.queued);
    }
    return { created, messages };
  }

  /** Returns queued messages that are due, after closing any that no longer apply. */
  function claimDeliveries() {
    const date = now();
    const instant = date.toISOString();
    const claims = [];
    for (const { key, program: loaded } of programs()) {
      if (!loaded.messages.some(message => message.status === 'queued' && message.nextAttemptAt <= instant)) continue;
      claims.push(...mutate({ key, name: loaded.firmName }, (program) => {
        let changed = false;
        const ready = [];
        for (const message of program.messages) {
          if (message.status !== 'queued' || message.nextAttemptAt > instant) continue;
          const intern = program.interns.find(({ id }) => id === message.internId);
          const reminder = message.reminderId && program.reminders.find(({ id }) => id === message.reminderId);
          let reason = null;
          if (!intern || intern.endedAt) reason = 'intern_inactive';
          else if (reminder === undefined || (reminder && (reminder.supersededAt || reminder.handledAt))) reason = 'superseded';
          else if (!program.settings.autoPost) reason = 'auto_post_off';
          else if (message.attempts === 0 && date.getTime() - Date.parse(message.createdAt) > MESSAGE_TTL) reason = 'expired';
          if (reason) {
            cancelMessage(message, instant, reason);
            changed = true;
            continue;
          }
          ready.push(structuredClone({
            firmKey: key, firmName: program.firmName, messageId: message.id, kind: message.kind, week: message.week,
            channels: message.channels, attempts: message.attempts, intern, settings: program.settings,
          }));
        }
        return { changed, value: ready };
      }));
    }
    return claims;
  }

  function recordDelivery({ firmKey, messageId, results = {}, text: sentText = null, skipped = null }) {
    const row = typeof firmKey === 'string' ? get.get(firmKey) : undefined;
    if (!row) throw publicError('The intern program for this message is no longer available.');
    const date = now();
    const instant = date.toISOString();
    return mutate({ key: firmKey, name: JSON.parse(row.state).firmName }, (program) => {
      const message = program.messages.find(({ id }) => id === messageId);
      if (!message || message.status !== 'queued') return { changed: false, value: { status: message?.status ?? 'missing', failed: [] } };
      if (skipped) {
        cancelMessage(message, instant, clean(skipped, 40) || 'skipped');
        return { changed: true, value: { status: message.status, failed: [] } };
      }
      message.attempts += 1;
      if (typeof sentText === 'string' && sentText) message.sentText = sentText.slice(0, 1000);
      const failed = [];
      for (const channel of CHANNELS) {
        const result = results[channel];
        if (!result) continue;
        if (result.status === 'sent') {
          message.channels[channel] = { status: 'sent', at: instant };
        } else if (result.status === 'retry' && message.attempts < MAX_ATTEMPTS) {
          message.channels[channel] = { status: 'retry', at: instant, error: clean(result.error, 80) || 'Temporarily unavailable' };
        } else {
          message.channels[channel] = { status: 'failed', at: instant, error: clean(result.error, 80) || 'Not delivered' };
          failed.push(channel);
        }
      }
      const states = Object.values(message.channels).map(({ status }) => status);
      const sent = states.includes('sent');
      if (sent) message.sentAt ??= instant;
      if (states.includes('retry')) {
        message.nextAttemptAt = new Date(date.getTime() + RETRY_DELAYS[Math.min(message.attempts, RETRY_DELAYS.length) - 1]).toISOString();
      } else {
        message.status = !sent ? 'failed' : states.includes('failed') ? 'partial' : 'sent';
        message.closedAt = instant;
      }
      // A gentle nudge that reached the intern needs nothing more from the manager.
      if (sent && message.kind === 'reminder') {
        const reminder = program.reminders.find(({ id }) => id === message.reminderId);
        if (reminder && !reminder.handledAt && !reminder.supersededAt) {
          reminder.handledAt = instant;
          reminder.handledBy = 'orion';
        }
      }
      audit(program, message.status === 'failed' ? 'message_failed' : sent ? 'message_sent' : 'message_retry', instant,
        { internId: message.internId, messageId: message.id });
      return { changed: true, value: { status: message.status, failed } };
    });
  }

  /** What needs a person, across every firm, most urgent first. */
  function needs({ channels } = {}) {
    const date = now();
    const time = date.getTime();
    const today = localDay(date);
    const items = [];
    for (const { key, program } of programs()) {
      const firmName = program.firmName;
      const links = channels ? channels[key] ?? { discord: false, slack: false } : null;
      const offer = (item) => {
        if (item.dismissable && program.dismissed[item.id]) return;
        items.push({ firmName, firmKey: key, ...item });
      };
      if (links && !links.discord && !links.slack && program.interns.some(intern => relevant(intern, today, 7))) {
        offer({
          id: 'channel:' + key, kind: 'channel', priority: 3, dismissable: true,
          title: `Connect a team channel for ${firmName}`,
          detail: 'Orion posts nudges, Friday wraps and readout reminders in Discord or Slack. Until then, reminders wait here for you.',
        });
      }
      for (const intern of program.interns) {
        const phase = programPhase(intern, today);
        const status = pushStatus(intern, today);
        const base = { internId: intern.id, internName: intern.name };
        for (const reminder of program.reminders) {
          if (reminder.internId !== intern.id || reminder.handledAt || reminder.supersededAt) continue;
          if (status !== 'reminder_due' && status !== 'escalation_due') continue;
          const quiet = reminder.firstPush ? `a first push to ${intern.repository}` : `a push to ${intern.repository}`;
          const message = program.messages.find(entry => entry.reminderId === reminder.id);
          if (reminder.kind === 'escalation') {
            const posted = message?.status === 'sent' || message?.status === 'partial';
            offer({
              ...base, id: 'escalation:' + reminder.id, kind: 'escalation', priority: 1, dismissable: false, reminderId: reminder.id,
              email: Boolean(intern.email),
              title: `Check in with ${intern.name}`,
              detail: `7 days without ${quiet}.` + (posted ? ' Orion posted in your team channel and looped you in.' : '') +
                ' A quick call usually gets things moving.',
            });
          } else if (message?.status !== 'queued') {
            offer({
              ...base, id: 'reminder:' + reminder.id, kind: 'reminder', priority: 2, dismissable: false, reminderId: reminder.id,
              email: Boolean(intern.email),
              title: `Nudge ${intern.name}`,
              detail: `3 days without ${quiet}. ` + (message ? 'Orion couldn’t post the nudge, so it needs you.'
                : program.settings.autoPost ? 'No team channel was connected, so Orion didn’t post a nudge.'
                  : 'Automatic posting is off, so Orion didn’t post a nudge.'),
            });
          }
        }
        if (!phase && intern.unavailableSince && time - Date.parse(intern.unavailableSince) >= GITHUB_GRACE) {
          offer({
            ...base, id: 'github:' + intern.id, kind: 'github', priority: 4, dismissable: true,
            title: `Orion can't read ${intern.repository}`,
            detail: 'Sign in with gh auth login on this computer, and check that the account can see the repository.',
          });
        }
        if (!phase && today >= readoutReminderDay(intern.readoutAt)) {
          offer({
            ...base, id: 'readout:' + intern.id, kind: 'readout', priority: 5, dismissable: true,
            title: `${intern.name}'s readout is ${cadence.formatDay(intern.readoutAt)}`,
            detail: `${STANDARDS.readoutMinutes} minutes on who they talked to, what they learned, the asks they made and what shipped.`,
          });
        }
        if (relevant(intern, today, 3)) {
          const steps = onboardingSteps(program, intern).filter(step => ['nda', 'github', 'chat'].includes(step.step) && !step.done);
          if (steps.length) {
            const labels = { nda: 'NDA', github: 'GitHub access', chat: 'team chat' };
            offer({
              ...base, id: 'onboarding:' + intern.id, kind: 'onboarding', priority: 6, dismissable: true,
              title: `Finish onboarding for ${intern.name}`,
              detail: 'Still open: ' + steps.map(step => labels[step.step]).join(', ') + '.',
            });
          }
        }
        const ended = phase === 'ended' ? Date.parse(intern.endedAt) : phase === 'program_over' ? cadence.programEnd(intern) : null;
        if (ended !== null && time - ended <= 14 * DAY) {
          const progress = interviewProgress(intern);
          const asks = askStats(intern);
          const pushes = pushStats(intern, time);
          offer({
            ...base, id: 'recap:' + intern.id, kind: 'recap', priority: 7, dismissable: true,
            title: `${intern.name}'s program is complete`,
            detail: `${progress.inProgram}/${STANDARDS.interviewsGoal} interviews · ${asks.made} asks, ${asks.yes} yes · ` +
              `${pushes.pushes} verified pushes. Save the recap for your records.`,
          });
        }
        if (links && relevant(intern, today, 7)) {
          const missing = CHANNELS.filter(kind => links[kind] && !intern[kind + 'Id']);
          if (missing.length) {
            offer({
              ...base, id: 'contact:' + intern.id, kind: 'contact', priority: 8, dismissable: true,
              title: `Add ${intern.name}'s ${listNames(missing)} ID`,
              detail: 'Until then, nudges use their name instead of tagging them.',
            });
          }
        }
      }
      for (const message of program.messages) {
        if (message.status !== 'failed' && message.status !== 'partial') continue;
        if (time - Date.parse(message.closedAt ?? message.createdAt) > 7 * DAY) continue;
        const failed = CHANNELS.filter(kind => message.channels[kind]?.status === 'failed');
        if (!failed.length) continue;
        offer({
          id: 'delivery:' + message.id, kind: 'delivery', priority: 3, dismissable: true, messageId: message.id, internId: message.internId,
          title: `Orion couldn't post to ${listNames(failed)} for ${firmName}`,
          detail: failed.map(kind => message.channels[kind].error).join(', ') + '. Check the webhook in team channel settings.',
        });
      }
    }
    items.sort((left, right) => left.priority - right.priority || left.firmName.localeCompare(right.firmName) ||
      left.title.localeCompare(right.title));
    return { items, total: items.length };
  }

  function emailDraft(input) {
    const program = load(firmScope(input?.firmName));
    const intern = internOf(program, input?.internId);
    if (!intern.email) throw publicError(`Add an email address for ${intern.name} to draft an email.`);
    let kind = 'checkin';
    if (input?.reminderId !== undefined && input.reminderId !== null) {
      const reminder = program.reminders.find(({ id, internId }) => id === input.reminderId && internId === intern.id);
      if (!reminder) throw publicError('Choose a reminder for this intern.');
      kind = reminder.kind;
    }
    const { subject, body } = cadence.composeEmail(kind, { firmName: program.firmName, intern, settings: program.settings });
    const to = intern.email;
    const seen = new Set([to.toLowerCase()]);
    const cc = [];
    for (const email of [program.settings.managerEmail, ...program.settings.ccEmails]) {
      if (!email || seen.has(email.toLowerCase())) continue;
      seen.add(email.toLowerCase());
      cc.push(email);
    }
    return { to, cc, subject, body };
  }

  function recap(input) {
    const program = load(firmScope(input?.firmName));
    const intern = internOf(program, input?.internId);
    const markdown = cadence.recapMarkdown({ firmName: program.firmName, intern, now: now() });
    const slug = intern.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'intern';
    return { fileName: `${slug}-internship-recap.md`, markdown };
  }

  function summary() {
    const today = localDay(now());
    const result = { firms: 0, interns: 0, active: 0, upcoming: 0 };
    for (const { program } of programs()) {
      result.firms++;
      for (const intern of program.interns) {
        const phase = programPhase(intern, today);
        result.interns++;
        if (phase === null) result.active++;
        else if (phase === 'not_started') result.upcoming++;
      }
    }
    return result;
  }

  function repositories() {
    const today = localDay(now());
    const found = new Set();
    for (const { program } of programs()) {
      for (const intern of program.interns) {
        const phase = programPhase(intern, today);
        if (phase === null || phase === 'not_started') found.add(intern.repository);
      }
    }
    return [...found].sort();
  }

  async function runChecks() {
    const today = localDay(now());
    const candidates = programs().flatMap(({ program }) => program.interns
      .filter(intern => !programPhase(intern, today))
      .map(intern => ({ firmName: program.firmName, internId: intern.id, lastAt: intern.lastCheck?.checkedAt ?? '' })));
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
      internsCreateFirm: createFirm,
      internsAdd: add,
      internsEdit: edit,
      internsEnd: end,
      internsRemove: remove,
      internsOnboard: onboard,
      internsLogInterview: logInterview,
      internsUpdateInterview: updateInterview,
      internsRemoveInterview: removeInterview,
      internsCheck: check,
      internsHandle: handle,
      internsSaveSettings: saveSettings,
      internsDismiss: dismiss,
    },
    errors: {
      internsState: 'The firm’s local intern program could not be read.',
      internsCreateFirm: 'The firm could not be added.',
      internsAdd: 'The intern could not be added.',
      internsEdit: 'The intern could not be updated.',
      internsEnd: 'The program could not be ended.',
      internsRemove: 'The intern could not be removed.',
      internsOnboard: 'The onboarding step could not be saved.',
      internsLogInterview: 'The interview could not be logged.',
      internsUpdateInterview: 'The interview could not be updated.',
      internsRemoveInterview: 'The interview could not be removed.',
      internsCheck: 'The GitHub check could not be recorded.',
      internsHandle: 'The reminder could not be marked handled.',
      internsSaveSettings: 'The program settings could not be saved.',
      internsDismiss: 'The item could not be dismissed.',
    },
    internsCheckAll,
    claimDeliveries,
    recordDelivery,
    needs,
    emailDraft,
    recap,
    repositories,
    summary,
    listFirms() { return names.all().map(({ name }) => name); },
    tick,
    dispose() { db.close(); },
  };
}

function firmKey(name) {
  return firmScope(name).key;
}

module.exports = { createInterns, firmKey };
