'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createInternRuntime } = require('../desktop/extensions/intern-runtime.cjs');

const HOUR = 3_600_000;
const DISCORD = 'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68);

function memoryChannels() {
  const saved = {};
  return {
    saved,
    async get(key) { return { ...(saved[key] ?? {}) }; },
    async set(key, kind, url) {
      saved[key] = { ...(saved[key] ?? {}) };
      if (url) saved[key][kind] = url;
      else delete saved[key][kind];
    },
    async summary(key) {
      return {
        discord: { connected: Boolean(saved[key]?.discord), hint: saved[key]?.discord ? 'discord.com · webhook …5678' : null },
        slack: { connected: Boolean(saved[key]?.slack), hint: null },
      };
    },
    async summaries() {
      return Object.fromEntries(Object.entries(saved).map(([key, entry]) => [key, { discord: Boolean(entry.discord), slack: Boolean(entry.slack) }]));
    },
  };
}

function setup(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-intern-runtime-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const clock = { now: new Date(2026, 10, 30, 10).valueOf() };
  const posts = [];
  const notifications = [];
  const updates = { count: 0 };
  let pushes = 0;
  const channels = overrides.channels ?? memoryChannels();
  const configuration = {
    directory,
    now: () => clock.now,
    localFirms: () => ({ firms: [{ id: 'one', name: 'Orion AI' }], activeFirmId: 'one' }),
    notify: message => notifications.push(message),
    onUpdate: () => { updates.count += 1; },
    channelStore: channels,
    async postWebhook(kind, url, body) {
      posts.push({ kind, url, body });
      return { status: 'sent' };
    },
    async observeGithubPush({ repository, actor }) {
      pushes += 1;
      if (pushes > 1) return { status: 'not_observed', reason: 'no_matching_push' };
      return { status: 'observed', repository, actor, eventId: '101',
        observedAt: new Date(clock.now).toISOString(), ref: 'refs/heads/main', head: 'a'.repeat(40) };
    },
    async observeGithubInterviews() { return { status: 'observed', issues: [] }; },
    async githubSetup({ repositories }) {
      return { cli: 'ready', login: 'spencer', repositories: repositories.map(repository => ({ repository, access: 'ok' })) };
    },
    ...overrides,
  };
  return { configuration, clock, posts, notifications, updates, channels, get pushes() { return pushes; } };
}

test('starts checks with the first intern, posts due messages and tells the manager only what needs them', async (t) => {
  const s = setup(t);
  const runtime = createInternRuntime(s.configuration);
  const { handlers } = runtime;
  assert.equal(handlers.internsMonitoring().enabled, false);
  const added = handlers.internsAdd({ firmName: 'Orion AI', name: 'Richard Gao', startsAt: '2026-11-30',
    repository: 'orion/app', actor: 'zhgao', discordId: '223456789012345678' });
  const internId = added.interns[0].id;
  assert.equal(handlers.internsMonitoring().enabled, true);
  await handlers.internsSetChannel({ firmName: 'Orion AI', kind: 'discord', url: DISCORD });
  assert.deepEqual(await handlers.internsChannels('Orion AI'), {
    discord: { connected: true, hint: 'discord.com · webhook …5678' }, slack: { connected: false, hint: null },
  });
  handlers.internsSaveSettings({ firmName: 'Orion AI', managerName: 'Spencer', managerDiscordId: '323456789012345678' });

  await runtime.tick();
  assert.equal(s.pushes, 1);
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].url, DISCORD);
  assert.match(s.posts[0].body.content, /^Hi <@223456789012345678>, welcome to the Orion AI internship!/);
  assert.deepEqual(s.posts[0].body.allowed_mentions, { parse: [], users: ['223456789012345678'] });
  assert.deepEqual(s.notifications, []);
  await runtime.tick();
  assert.equal(s.pushes, 1, 'GitHub is checked every 15 minutes, not every tick');
  assert.equal(s.posts.length, 1, 'each message posts once');

  s.clock.now += 73 * HOUR;
  await runtime.tick();
  assert.equal(s.posts.length, 2);
  assert.match(s.posts[1].body.content, /friendly nudge from Orion/);
  assert.deepEqual(s.notifications, [], 'a delivered nudge needs nothing from the manager');
  assert.equal(handlers.internsState('Orion AI').reminders[0].handledBy, 'orion');

  s.clock.now += 96 * HOUR;
  await runtime.tick();
  const escalation = s.posts.find(post => /looping in/.test(post.body.content));
  assert.match(escalation.body.content, /<@323456789012345678>/);
  assert.deepEqual(escalation.body.allowed_mentions.users, ['223456789012345678', '323456789012345678']);
  assert.equal(s.notifications.length, 1);
  assert.equal(s.notifications[0].title, 'Orion Interns');
  assert.match(s.notifications[0].body, /Check in with Richard Gao/);
  const needs = await handlers.internsNeeds();
  assert.equal(needs.items[0].kind, 'escalation');
  assert.equal(needs.items[0].internId, internId);
  runtime.dispose();
});

test('keeps the program quiet while paused, even after a restart or a new intern', async (t) => {
  const s = setup(t);
  const runtime = createInternRuntime(s.configuration);
  runtime.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  runtime.handlers.internsSetMonitoring(false);
  await runtime.tick();
  assert.equal(s.pushes, 0);
  runtime.dispose();
  const restarted = createInternRuntime(s.configuration);
  assert.equal(restarted.handlers.internsMonitoring().enabled, false);
  restarted.handlers.internsAdd({ firmName: 'Orion AI', name: 'Bo Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'bo' });
  assert.equal(restarted.handlers.internsMonitoring().enabled, false);
  restarted.handlers.internsSetMonitoring(true);
  await restarted.tick();
  assert.equal(s.pushes, 2);
  restarted.dispose();
});

test('resumes checks after an upgrade when active interns exist', async (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.configuration.directory), { recursive: true });
  const first = createInternRuntime(s.configuration);
  first.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  first.dispose();
  // 0.4 saved only { enabled, nextAt } and started with checks off.
  fs.writeFileSync(path.join(s.configuration.directory, 'monitor.json'), JSON.stringify({ enabled: false, nextAt: null }));
  const upgraded = createInternRuntime(s.configuration);
  assert.equal(upgraded.handlers.internsMonitoring().enabled, true);
  upgraded.dispose();
});

test('brings an undelivered nudge to the manager when no team channel is connected', async (t) => {
  const s = setup(t);
  const runtime = createInternRuntime(s.configuration);
  runtime.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  await runtime.tick();
  s.clock.now += 73 * HOUR;
  await runtime.tick();
  assert.equal(s.posts.length, 0);
  assert.equal(s.notifications.length, 1);
  assert.match(s.notifications[0].body, /Nudge Ava Example/);
  const kinds = (await runtime.handlers.internsNeeds()).items.map(item => item.kind);
  assert.deepEqual(kinds.slice(0, 2), ['reminder', 'channel']);
  runtime.dispose();
});

test('reports failed posts once and sends a test message on request', async (t) => {
  const s = setup(t, {
    async postWebhook(kind, url, body) {
      return /Orion is connected/.test(body.content) ? { status: 'sent' } : { status: 'failed', error: 'HTTP 404' };
    },
  });
  const runtime = createInternRuntime(s.configuration);
  runtime.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  await runtime.handlers.internsSetChannel({ firmName: 'Orion AI', kind: 'discord', url: DISCORD });
  assert.deepEqual(await runtime.handlers.internsTestChannel({ firmName: 'Orion AI' }), { discord: { status: 'sent' } });
  await assert.rejects(runtime.handlers.internsTestChannel({ firmName: 'Katmai' }), /Connect a Discord or Slack webhook/);
  await runtime.tick();
  await runtime.tick();
  assert.equal(s.notifications.length, 1);
  assert.match(s.notifications[0].body, /couldn't post to Discord for Orion AI/);
  await runtime.handlers.internsSetChannel({ firmName: 'Orion AI', kind: 'discord', url: null });
  assert.equal((await runtime.handlers.internsChannels('Orion AI')).discord.connected, false);
  runtime.dispose();
});

test('checks the GitHub CLI against the assigned repositories', async (t) => {
  const s = setup(t);
  const runtime = createInternRuntime(s.configuration);
  runtime.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  const status = await runtime.handlers.internsGithubSetup();
  assert.deepEqual(status.repositories, [{ repository: 'orion/app', access: 'ok' }]);
  assert.equal(status.cli, 'ready');
  assert.ok(status.checkedAt);
  assert.deepEqual(runtime.handlers.internsGithubStatus(), status);
  runtime.dispose();
});

test('names automatic posting as the reason a nudge came to the manager', async (t) => {
  const s = setup(t);
  const runtime = createInternRuntime(s.configuration);
  runtime.handlers.internsAdd({ firmName: 'Orion AI', name: 'Ava Example', startsAt: '2026-11-30', repository: 'orion/app', actor: 'ava' });
  await runtime.handlers.internsSetChannel({ firmName: 'Orion AI', kind: 'discord', url: DISCORD });
  runtime.handlers.internsSaveSettings({ firmName: 'Orion AI', autoPost: false });
  await runtime.tick();
  s.clock.now += 73 * HOUR;
  await runtime.tick();
  assert.equal(s.posts.length, 0);
  assert.match(s.notifications[0].body, /Automatic posting is off for Orion AI/);
  runtime.dispose();
});
