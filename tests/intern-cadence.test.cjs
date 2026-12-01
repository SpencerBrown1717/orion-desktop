'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const cadence = require('../desktop/extensions/intern-cadence.cjs');

const at = (day, hour = 12, minute = 0) => {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, hour, minute);
};

function intern(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Richard Example',
    startsAt: '2026-11-30',
    readoutAt: '2026-12-18',
    createdAt: at('2026-11-27', 10).toISOString(),
    endedAt: null,
    repository: 'orion/app',
    actor: 'richard-example',
    lastPush: null,
    pushLog: [],
    interviews: [],
    ...overrides,
  };
}

const keys = (list) => list.map(({ key }) => key);

test('places the readout, Friday wraps and readout reminder on the program calendar', () => {
  assert.equal(cadence.defaultReadout('2026-11-30'), '2026-12-18');
  assert.equal(cadence.fridayOfWeek('2026-11-30', 1), '2026-12-04');
  assert.equal(cadence.fridayOfWeek('2026-11-30', 2), '2026-12-11');
  assert.equal(cadence.fridayOfWeek('2026-11-30', 3), '2026-12-18');
  assert.equal(cadence.fridayOfWeek('2026-12-04', 1), '2026-12-04');
  assert.equal(cadence.fridayOfWeek('2026-12-05', 1), '2026-12-11');
  assert.equal(cadence.readoutReminderDay('2026-12-18'), '2026-12-16');
  assert.equal(cadence.readoutReminderDay('2026-12-21'), '2026-12-17');
  assert.equal(cadence.programWeek('2026-11-30', '2026-11-29'), null);
  assert.equal(cadence.programWeek('2026-11-30', '2026-12-06'), 1);
  assert.equal(cadence.programWeek('2026-11-30', '2026-12-07'), 2);
  assert.equal(cadence.programWeek('2026-11-30', '2026-12-20'), 3);
  assert.equal(cadence.programWeek('2026-11-30', '2026-12-21'), null);
  assert.equal(cadence.addDays('2026-12-31', 1), '2027-01-01');
});

test('welcomes on the first day, wraps each Friday afternoon and reminds before the readout', () => {
  const person = intern();
  const id = person.id;
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-11-29', 18))), []);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-11-30', 8, 59))), []);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-11-30', 9, 30))), ['welcome:' + id]);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-04', 14, 59))), ['welcome:' + id]);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-04', 15, 5))), ['welcome:' + id, 'week:' + id + ':1']);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-05', 10))), ['welcome:' + id, 'week:' + id + ':1']);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-06', 10))), ['welcome:' + id]);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-11', 16))), ['welcome:' + id, 'week:' + id + ':2']);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-16', 8))), ['welcome:' + id]);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-16', 9, 10))), ['welcome:' + id, 'readout:' + id]);
  // The readout itself closes week three, so no separate wrap is sent that Friday.
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-18', 16))), ['welcome:' + id]);
  assert.deepEqual(keys(cadence.scheduledMessages(person, at('2026-12-19', 10))), []);
  const wrap = cadence.scheduledMessages(person, at('2026-12-04', 15, 5))[1];
  assert.deepEqual(wrap, { kind: 'week_wrap', key: 'week:' + id + ':1', week: 1 });
});

test('skips calendar messages for ended programs and weeks before a late enrollment', () => {
  const ended = intern({ endedAt: at('2026-12-02', 11).toISOString() });
  assert.deepEqual(cadence.scheduledMessages(ended, at('2026-12-04', 15, 30)), []);
  const late = intern({ createdAt: at('2026-12-05', 9).toISOString() });
  assert.deepEqual(keys(cadence.scheduledMessages(late, at('2026-12-05', 10))), ['welcome:' + late.id]);
});

test('holds chat nudges outside 8am to 9pm local time', () => {
  assert.equal(cadence.nextSendTime(at('2026-12-03', 7, 30)).getTime(), at('2026-12-03', 8).getTime());
  assert.equal(cadence.nextSendTime(at('2026-12-03', 12, 15)).getTime(), at('2026-12-03', 12, 15).getTime());
  assert.equal(cadence.nextSendTime(at('2026-12-03', 21, 5)).getTime(), at('2026-12-04', 8).getTime());
});

test('writes upbeat messages that address the intern and keep values separate from the template', () => {
  const person = intern({ name: 'Rich *Bold*', lastPush: { observedAt: at('2026-12-01', 15).toISOString() } });
  const context = {
    firmName: 'Orion AI', intern: person, label: 'interview', week: 1,
    progress: cadence.interviewProgress(person), now: at('2026-12-04', 15, 5),
  };
  const kinds = ['welcome', 'reminder', 'escalation', 'week_wrap', 'readout_soon'];
  for (const kind of kinds) {
    const parts = cadence.composeMessage(kind, context);
    assert.ok(parts.length > 2, kind);
    assert.ok(parts.slice(0, 2).some(part => part.mention === 'intern'), kind + ' addresses the intern first');
    assert.ok(parts.every(part => !('value' in part) || typeof part.value === 'string'), kind);
    assert.ok(!parts.some(part => part.text?.includes('Rich *Bold*')), kind + ' never mixes the name into template text');
    const plain = cadence.plainText(parts, { intern: person.name, manager: 'the team lead' });
    assert.ok(plain.length < 700, kind);
    assert.match(plain, /^Hi Rich \*Bold\*, /, kind);
  }
  for (const kind of ['welcome', 'reminder', 'escalation']) {
    assert.ok(cadence.composeMessage(kind, context).some(part => part.value === 'orion/app'), kind + ' keeps the repository as a value');
  }
  const welcome = cadence.plainText(cadence.composeMessage('welcome', context), { intern: 'Rich' });
  assert.match(welcome, /welcome to the Orion AI internship/);
  assert.match(welcome, /12 customer interviews/);
  assert.match(welcome, /every 2 days/);
  assert.match(welcome, /labeled "interview"/);
  assert.match(welcome, /Dec 18/);
  const nudge = cadence.plainText(cadence.composeMessage('reminder', context), { intern: 'Rich' });
  assert.match(nudge, /last push we saw/);
  assert.match(nudge, /small commit counts/);
  const first = cadence.plainText(cadence.composeMessage('reminder', { ...context, intern: { ...person, lastPush: null } }), { intern: 'Rich' });
  assert.match(first, /first push/);
  assert.match(first, /@richard-example/);
  const escalation = cadence.composeMessage('escalation', context);
  assert.ok(escalation.some(part => part.mention === 'manager'));
  const wrap = cadence.plainText(cadence.composeMessage('week_wrap', context), { intern: 'Rich' });
  assert.match(wrap, /week 1 wrap/);
  assert.match(wrap, /five lessons/);
  const readout = cadence.plainText(cadence.composeMessage('readout_soon', context), { intern: 'Rich' });
  assert.match(readout, /5-minute readout/);
  assert.throws(() => cadence.composeMessage('unknown', context), /message kind/);
});

test('summarizes verified push rhythm and the longest quiet spell', () => {
  const person = intern({
    createdAt: at('2026-11-27').toISOString(),
    pushLog: [
      { eventId: '3', observedAt: at('2026-12-05', 12).toISOString() },
      { eventId: '2', observedAt: at('2026-12-01', 18).toISOString() },
      { eventId: '1', observedAt: at('2026-12-01', 12).toISOString() },
    ],
  });
  const stats = cadence.pushStats(person, at('2026-12-06', 12).getTime());
  assert.equal(stats.pushes, 3);
  assert.equal(stats.pushDays, 2);
  assert.equal(stats.longestQuietHours, Math.round((at('2026-12-05', 12) - at('2026-12-01', 18)) / 3_600_000));
  const empty = cadence.pushStats(intern(), at('2026-12-02', 0).getTime());
  assert.deepEqual(empty, { pushes: 0, pushDays: 0, longestQuietHours: 48 });
});

test('counts asks and their results for the scoreboard', () => {
  const person = intern({
    interviews: [
      { occurredAt: '2026-11-30', ask: 'trial', askResult: 'yes' },
      { occurredAt: '2026-12-01', ask: 'intros', askResult: 'pending' },
      { occurredAt: '2026-12-02', ask: 'account', askResult: 'no' },
      { occurredAt: '2026-12-08', ask: null, askResult: null },
    ],
  });
  assert.deepEqual(cadence.askStats(person), { made: 3, yes: 1, no: 1, pending: 1 });
  const progress = cadence.interviewProgress(person);
  assert.equal(progress.inProgram, 4);
  assert.deepEqual(progress.weeks.map(({ count }) => count), [3, 1, 0]);
});

test('writes a readout recap from the program record', () => {
  const person = intern({
    lastPush: { observedAt: at('2026-12-17', 12).toISOString() },
    pushLog: [{ eventId: '1', observedAt: at('2026-12-17', 12).toISOString() }],
    interviews: [
      { occurredAt: '2026-12-01', outcome: 'Founder, 6 people | no sales hire', ask: 'trial', askResult: 'yes', source: 'desktop' },
      { occurredAt: '2026-11-30', outcome: 'Head of ops', ask: null, askResult: null, source: 'github', url: 'https://github.com/orion/app/issues/7' },
    ],
    onboarding: { nda: at('2026-11-27').toISOString(), github: null, chat: null },
  });
  const recap = cadence.recapMarkdown({ firmName: 'Orion AI', intern: person, now: at('2026-12-19', 9) });
  assert.match(recap, /^# Richard Example: internship recap/);
  assert.match(recap, /Orion AI/);
  assert.match(recap, /2 of 12 customer interviews/);
  assert.match(recap, /Asks made: 1 · yes: 1 · pending: 0 · no: 0/);
  assert.match(recap, /Founder, 6 people \\\| no sales hire/);
  assert.match(recap, /issues\/7/);
  assert.match(recap, /Verified pushes: 1/);
  assert.match(recap, /orion\/app/);
});

test('drafts first-person emails for the manager to send', () => {
  const person = intern({ lastPush: { observedAt: at('2026-12-01', 15).toISOString() } });
  const context = { firmName: 'Orion AI', intern: person, settings: { managerName: 'Spencer' } };
  const escalation = cadence.composeEmail('escalation', context);
  assert.equal(escalation.subject, 'Checking in on orion/app');
  assert.match(escalation.body, /^Hi Richard,\n\nIt's been a week since your last push to orion\/app/);
  assert.match(escalation.body, /readout is on Fri, Dec 18/);
  assert.match(escalation.body, /\n\nThanks,\nSpencer$/);
  const nudge = cadence.composeEmail('reminder', { ...context, intern: { ...person, lastPush: null }, settings: {} });
  assert.equal(nudge.subject, 'Quick nudge on orion/app');
  assert.match(nudge.body, /haven't seen your first push to orion\/app yet/);
  assert.match(nudge.body, /\n\nThanks!$/);
  const checkin = cadence.composeEmail('checkin', context);
  assert.equal(checkin.subject, 'Your Orion AI internship');
  assert.match(checkin.body, /0 of 12 customer interviews/);
});
