'use strict';

// The intern program calendar and its plain-language messages. Everything here
// is a pure function of the stored program, so the same rules apply to the
// desktop, the CLI and the tests.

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
const SEND_FROM_HOUR = 8;
const SEND_UNTIL_HOUR = 21;
const WELCOME_HOUR = 9;
const WRAP_HOUR = 15;
const READOUT_REMINDER_HOUR = 9;
const ASKS = Object.freeze({
  pilot: 'Paid pilot or purchase',
  trial: 'Paid first week or trial',
  account: 'Free account',
  meeting: 'Call with the founder',
  intros: 'Introductions',
  other: 'Other ask',
});
const RESULTS = Object.freeze({ yes: 'Yes', no: 'No', pending: 'Pending' });
const shortDate = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

function localDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('-');
}

function utcDate(day) {
  return new Date(day + 'T00:00:00Z');
}

function addDays(day, count) {
  const date = utcDate(day);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function weekday(day) {
  return utcDate(day).getUTCDay();
}

function daysBetween(from, to) {
  return Math.round((utcDate(to) - utcDate(from)) / DAY);
}

function atLocal(day, hour = 0) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, hour).getTime();
}

function formatDay(day) {
  return shortDate.format(new Date(atLocal(day, 12)));
}

function formatInstant(value) {
  return shortDate.format(new Date(value));
}

function isWeekend(day) {
  return weekday(day) === 0 || weekday(day) === 6;
}

function defaultReadout(startsAt) {
  let day = startsAt;
  let weekdays = STANDARDS.weeks * 5 - 1;
  while (weekdays > 0) {
    day = addDays(day, 1);
    if (!isWeekend(day)) weekdays--;
  }
  return day;
}

function readoutReminderDay(readoutAt) {
  let day = readoutAt;
  let weekdays = 2;
  while (weekdays > 0) {
    day = addDays(day, -1);
    if (!isWeekend(day)) weekdays--;
  }
  return day;
}

/** Every seven-day program week contains exactly one Friday. */
function fridayOfWeek(startsAt, week) {
  const start = addDays(startsAt, 7 * (week - 1));
  return addDays(start, (5 - weekday(start) + 7) % 7);
}

function programWeek(startsAt, today) {
  const days = daysBetween(startsAt, today);
  if (days < 0) return null;
  const week = Math.floor(days / 7) + 1;
  return week <= STANDARDS.weeks ? week : null;
}

function wholeSeconds(value) {
  return Math.floor(Date.parse(value) / 1000) * 1000;
}

/** GitHub timestamps its events in whole seconds. */
function assignmentStart(intern) {
  return Math.max(
    atLocal(intern.startsAt),
    wholeSeconds(intern.createdAt),
    intern.assignedAt ? wholeSeconds(intern.assignedAt) : -Infinity,
  );
}

function programEnd(intern) {
  const end = atLocal(addDays(intern.readoutAt, 1));
  return intern.endedAt ? Math.min(end, Date.parse(intern.endedAt)) : end;
}

function programPhase(intern, today) {
  if (intern.endedAt) return 'ended';
  if (today < intern.startsAt) return 'not_started';
  if (today > intern.readoutAt) return 'program_over';
  return null;
}

function quietSince(intern) {
  return intern.lastPush?.observedAt ?? new Date(assignmentStart(intern)).toISOString();
}

/**
 * The quiet spell starts at the last verified push, or at the start of the
 * assignment before the first one. Only a completed GitHub check can extend it.
 */
function pushStatus(intern, today) {
  const phase = programPhase(intern, today);
  if (phase) return phase;
  if (intern.lastCheck?.status === 'unreadable') return 'unavailable';
  if (!intern.lastCheck) return 'awaiting_evidence';
  const quiet = Date.parse(intern.lastCheck.checkedAt) - Date.parse(quietSince(intern));
  if (quiet >= STANDARDS.escalateAfterDays * DAY) return 'escalation_due';
  if (quiet >= STANDARDS.pingAfterHours * HOUR) return 'reminder_due';
  if (!intern.lastPush) return 'awaiting_evidence';
  if (quiet >= STANDARDS.pushEveryDays * DAY) return 'due';
  return 'on_track';
}

function interviewProgress(intern) {
  const counts = Array(STANDARDS.weeks).fill(0);
  for (const interview of intern.interviews) {
    const week = programWeek(intern.startsAt, interview.occurredAt);
    if (week) counts[week - 1]++;
  }
  return {
    total: intern.interviews.length,
    inProgram: counts.reduce((sum, count) => sum + count, 0),
    weeks: counts.map((count, index) => ({ week: index + 1, count, target: STANDARDS.interviewsPerWeek })),
  };
}

function askStats(intern) {
  const stats = { made: 0, yes: 0, no: 0, pending: 0 };
  for (const interview of intern.interviews) {
    if (!interview.ask) continue;
    stats.made++;
    stats[RESULTS[interview.askResult] ? interview.askResult : 'pending']++;
  }
  return stats;
}

function pushStats(intern, until) {
  const start = assignmentStart(intern);
  const end = Math.max(start, Math.min(until, programEnd(intern)));
  const times = (intern.pushLog ?? [])
    .map(entry => Date.parse(entry.observedAt))
    .filter(time => Number.isFinite(time) && time >= start && time <= end)
    .sort((left, right) => left - right);
  let previous = start;
  let longest = 0;
  for (const time of times) {
    longest = Math.max(longest, time - previous);
    previous = time;
  }
  longest = Math.max(longest, end - previous);
  return {
    pushes: times.length,
    pushDays: new Set(times.map(time => localDay(new Date(time)))).size,
    longestQuietHours: Math.round(longest / HOUR),
  };
}

/** Calendar messages that are due now. The caller sends each key once. */
function scheduledMessages(intern, now) {
  const time = now.getTime();
  const today = localDay(now);
  if (intern.endedAt || today < intern.startsAt || today > intern.readoutAt) return [];
  const due = [];
  if (today > intern.startsAt || now.getHours() >= WELCOME_HOUR) {
    due.push({ kind: 'welcome', key: 'welcome:' + intern.id });
  }
  for (let week = 1; week <= STANDARDS.weeks; week++) {
    const friday = fridayOfWeek(intern.startsAt, week);
    // The readout closes the program, so no wrap is sent on or after it.
    if (friday >= intern.readoutAt) continue;
    const sendAt = atLocal(friday, WRAP_HOUR);
    if (Date.parse(intern.createdAt) >= sendAt) continue;
    if (time >= sendAt && today <= addDays(friday, 1)) {
      due.push({ kind: 'week_wrap', key: 'week:' + intern.id + ':' + week, week });
    }
  }
  if (today < intern.readoutAt && time >= atLocal(readoutReminderDay(intern.readoutAt), READOUT_REMINDER_HOUR)) {
    due.push({ kind: 'readout_soon', key: 'readout:' + intern.id });
  }
  return due;
}

/** Chat nudges wait for 8am to 9pm on this computer. */
function nextSendTime(date) {
  const hour = date.getHours();
  if (hour < SEND_FROM_HOUR) return new Date(date.getFullYear(), date.getMonth(), date.getDate(), SEND_FROM_HOUR);
  if (hour >= SEND_UNTIL_HOUR) return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, SEND_FROM_HOUR);
  return new Date(date.getTime());
}

function parts(strings, ...values) {
  const list = [];
  strings.forEach((text, index) => {
    if (text) list.push({ text });
    if (index >= values.length) return;
    const value = values[index];
    if (value && typeof value === 'object') list.push(value);
    else list.push({ value: String(value) });
  });
  return list;
}

const intern = { mention: 'intern' };
const manager = { mention: 'manager' };
const plural = (count, word) => count + ' ' + word + (count === 1 ? '' : 's');

/**
 * Returns message parts. Text parts are fixed copy, value parts come from the
 * program record, and mention parts are filled by the channel that posts them.
 */
function composeMessage(kind, { firmName, intern: person, label = 'interview', week, progress, now = new Date() }) {
  const repository = person?.repository;
  const counts = () => progress ?? interviewProgress(person);
  switch (kind) {
    case 'welcome':
      return parts`Hi ${intern}, welcome to the ${firmName} internship! Here's how the next three weeks work: hold 12 customer interviews (about 4 a week) and log each one as a GitHub issue labeled "${label}" in ${repository}. Push code to ${repository} at least every 2 days; small commits count. Share five lessons here each Friday, and give a 5-minute readout on ${formatDay(person.readoutAt)}. Glad you're here.`;
    case 'reminder':
      if (!person.lastPush) {
        return parts`Hi ${intern}, friendly nudge from Orion: we haven't seen your first push to ${repository} yet from GitHub user @${person.actor}. A small first commit is perfect. If you don't have access yet, or you pushed from a different account, reply here and we'll sort it out.`;
      }
      return parts`Hi ${intern}, friendly nudge from Orion: the last push we saw to ${repository} was ${formatInstant(person.lastPush.observedAt)}. The rhythm is one push every 2 days, and a small commit counts. Stuck on something? Reply here and we'll help.`;
    case 'escalation':
      if (!person.lastPush) {
        return parts`Hi ${intern}, it's been a week and we still haven't seen your first push to ${repository}, so we're looping in ${manager} to help you get set up. Reply here with where things stand.`;
      }
      return parts`Hi ${intern}, it's been a week since your last push to ${repository}, so we're looping in ${manager} to help you get unblocked. Reply here with what you're working on or where you're stuck; a quick 10-minute call usually does it.`;
    case 'week_wrap': {
      const { weeks, inProgram } = counts();
      const count = weeks[week - 1]?.count ?? 0;
      const cheer = count >= STANDARDS.interviewsPerWeek ? 'You hit this week\'s goal. Great work.'
        : count >= 2 ? 'Good progress.' : 'Next week is a fresh start; ask if you\'d like help finding people to talk to.';
      const code = person.lastPush ? 'Last push: ' + formatInstant(person.lastPush.observedAt) + '.' : 'Your first push is still to come.';
      return parts`Hi ${intern}, here's your week ${String(week)} wrap: ${plural(count, 'interview')} this week (goal 4) and ${String(inProgram)} of 12 overall. ${cheer} ${code} Reply here with your five lessons from this week. Have a great weekend!`;
    }
    case 'readout_soon':
      return parts`Hi ${intern}, your 5-minute readout is on ${formatDay(person.readoutAt)}. Cover who you talked to (${plural(counts().inProgram, 'interview')} so far), the three most useful things you learned, the asks you made and how they landed, and what you shipped. You've got this.`;
    case 'test':
      return parts`Orion is connected. Intern nudges and Friday wraps for ${firmName} will post here.`;
    default:
      throw new Error('Unknown intern message kind.');
  }
}

function plainText(message, names = {}) {
  return message.map(part => {
    if (part.mention) return names[part.mention] ?? (part.mention === 'manager' ? 'the team lead' : '');
    return part.text ?? part.value;
  }).join('');
}

/** Emails are drafted in the manager's own voice and sent from their mail app. */
function composeEmail(kind, { firmName, intern: person, settings = {} }) {
  const first = person.name.trim().split(/\s+/)[0];
  const repository = person.repository;
  const readout = formatDay(person.readoutAt);
  const signoff = settings.managerName ? `Thanks,\n${settings.managerName}` : 'Thanks!';
  const lastPush = person.lastPush ? formatInstant(person.lastPush.observedAt) : null;
  const progress = interviewProgress(person);
  let subject;
  let body;
  if (kind === 'escalation') {
    subject = `Checking in on ${repository}`;
    body = (lastPush ? `It's been a week since your last push to ${repository}.`
      : `It's been a week and I haven't seen your first push to ${repository} yet.`) +
      ' I\'d like to help you get unblocked. Can you reply with what you\'re working on or where you\'re stuck? A quick 10-minute call usually does it.' +
      `\n\nAs a reminder, the program rhythm is a push every 2 days, about 4 customer interviews a week, and five lessons each Friday. Your 5-minute readout is on ${readout}.`;
  } else if (kind === 'reminder') {
    subject = `Quick nudge on ${repository}`;
    body = (lastPush ? `Friendly nudge: the last push I saw to ${repository} was ${lastPush}.`
      : `Friendly nudge: I haven't seen your first push to ${repository} yet.`) +
      ' The rhythm is one push every 2 days, and a small commit counts. If you\'re stuck, reply and I\'ll help.';
  } else if (kind === 'checkin') {
    subject = `Your ${firmName} internship`;
    body = `Quick check-in on your internship: you're at ${progress.inProgram} of 12 customer interviews` +
      (lastPush ? `, and your last push was ${lastPush}.` : ', and your first push is still to come.') +
      ` Your 5-minute readout is on ${readout}. Anything I can help with?`;
  } else {
    throw new Error('Unknown intern email kind.');
  }
  return { subject, body: `Hi ${first},\n\n${body}\n\n${signoff}` };
}

function tableCell(value) {
  return String(value).replace(/[\r\n]+/g, ' ').replace(/([\\|])/g, '\\$1');
}

function linkText(value) {
  return tableCell(value).replace(/([[\]])/g, '\\$1');
}

function recapMarkdown({ firmName, intern: person, now }) {
  const progress = interviewProgress(person);
  const asks = askStats(person);
  const pushes = pushStats(person, now.getTime());
  const weeks = progress.weeks.map(({ week, count, target }) => `week ${week}: ${count}/${target}`).join(', ');
  const outside = progress.total - progress.inProgram;
  const ended = person.endedAt ? ` · ended early ${formatInstant(person.endedAt)}` : '';
  const lines = [
    `# ${person.name}: internship recap`,
    '',
    `${firmName} · ${formatDay(person.startsAt)} to ${formatDay(person.readoutAt)} · ${STANDARDS.readoutMinutes}-minute readout ${formatDay(person.readoutAt)}${ended}`,
    '',
    '## Customer discovery',
    '',
    `${progress.inProgram} of ${STANDARDS.interviewsGoal} customer interviews (${weeks})` +
      (outside > 0 ? `; ${outside} more logged outside the three weeks.` : '.'),
    `Asks made: ${asks.made} · yes: ${asks.yes} · pending: ${asks.pending} · no: ${asks.no}`,
  ];
  if (person.interviews.length) {
    lines.push('', '| Date | Interview | Ask | Result |', '| --- | --- | --- | --- |');
    const sorted = [...person.interviews].sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
    for (const interview of sorted) {
      const title = interview.outcome || 'Customer interview';
      const link = typeof interview.url === 'string' && /^https:\/\/github\.com\/[^\s()]+\/issues\/\d+$/.test(interview.url)
        ? `[${linkText(title)}](${interview.url})` : tableCell(title);
      const ask = interview.ask ? ASKS[interview.ask] ?? 'Other ask' : '';
      const result = interview.ask ? RESULTS[interview.askResult] ?? 'Pending' : '';
      lines.push(`| ${formatDay(interview.occurredAt)} | ${link} | ${ask} | ${result} |`);
    }
  }
  const quietDays = Math.round(pushes.longestQuietHours / 2.4) / 10;
  lines.push(
    '',
    '## Code',
    '',
    `Repository: ${person.repository} · GitHub user @${person.actor}`,
    `Verified pushes: ${pushes.pushes} on ${plural(pushes.pushDays, 'day')} · longest quiet spell: ${quietDays} days`,
    person.lastPush ? `Last verified push: ${formatInstant(person.lastPush.observedAt)}` : 'No verified push yet.',
  );
  const onboarding = person.onboarding ?? {};
  const step = (label, value) => `${label}: ${value ? 'yes (' + formatInstant(value) + ')' : 'not recorded'}`;
  lines.push(
    '',
    '## Onboarding',
    '',
    [step('NDA signed', onboarding.nda), step('GitHub access', onboarding.github ?? person.lastPush?.observedAt),
      step('Team chat', onboarding.chat)].join(' · '),
    '',
    `Prepared by Orion AI Desktop on ${formatInstant(now.toISOString())}.`,
    '',
  );
  return lines.join('\n');
}

module.exports = {
  ASKS,
  DAY,
  HOUR,
  RESULTS,
  STANDARDS,
  addDays,
  askStats,
  assignmentStart,
  atLocal,
  composeEmail,
  composeMessage,
  defaultReadout,
  formatDay,
  formatInstant,
  fridayOfWeek,
  interviewProgress,
  localDay,
  nextSendTime,
  plainText,
  programEnd,
  programPhase,
  programWeek,
  pushStats,
  pushStatus,
  quietSince,
  readoutReminderDay,
  recapMarkdown,
  scheduledMessages,
};
