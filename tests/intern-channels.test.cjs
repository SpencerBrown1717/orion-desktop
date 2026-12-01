'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const channels = require('../desktop/extensions/intern-channels.cjs');

const DISCORD = 'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68);
const SLACK = 'https://hooks.slack.com/services/T0001ABCD/B0002EFGH/' + 'x'.repeat(24);

test('accepts only Discord and Slack incoming webhook addresses', () => {
  assert.equal(channels.parseWebhook('discord', ' ' + DISCORD + ' '), DISCORD);
  assert.equal(channels.parseWebhook('discord', DISCORD.replace('discord.com', 'discordapp.com')),
    DISCORD.replace('discord.com', 'discordapp.com'));
  assert.equal(channels.parseWebhook('discord', DISCORD.replace('discord.com', 'canary.discord.com').replace('/api/', '/api/v10/')),
    DISCORD.replace('discord.com', 'canary.discord.com').replace('/api/', '/api/v10/'));
  assert.equal(channels.parseWebhook('slack', SLACK), SLACK);
  for (const [kind, value] of [
    ['discord', DISCORD.replace('https:', 'http:')],
    ['discord', DISCORD + '?wait=true'],
    ['discord', DISCORD + '#fragment'],
    ['discord', DISCORD.replace('https://', 'https://user:pass@')],
    ['discord', DISCORD.replace('discord.com', 'discord.com.evil.example')],
    ['discord', 'https://discord.com/api/webhooks/123/short'],
    ['discord', SLACK],
    ['slack', DISCORD],
    ['slack', 'https://hooks.slack.com/services/../../x'],
    ['slack', SLACK + '/extra/' + 'y'.repeat(300)],
    ['teams', SLACK],
    ['discord', 42],
  ]) {
    assert.throws(() => channels.parseWebhook(kind, value), { publicMessage: /webhook/ }, String(value));
  }
  assert.equal(channels.webhookHint('discord', DISCORD), 'discord.com · webhook …5678');
  assert.equal(channels.webhookHint('slack', SLACK), 'hooks.slack.com · webhook …EFGH');
  assert.equal(channels.validChatId('discord', '123456789012345678'), true);
  assert.equal(channels.validChatId('discord', 'U0123456'), false);
  assert.equal(channels.validChatId('slack', 'U0123456'), true);
  assert.equal(channels.validChatId('slack', 'W01234567'), true);
  assert.equal(channels.validChatId('slack', '<@U0123456>'), false);
});

test('renders mentions per channel and treats record values as text', () => {
  const message = [
    { text: 'Hi ' }, { mention: 'intern' }, { text: ', push to ' }, { value: 'org/my_repo' },
    { text: '. Ask ' }, { mention: 'manager' }, { text: ' & ' }, { value: '<@everyone> *x*' },
  ];
  const people = {
    intern: { name: 'Rich_G', discordId: '123456789012345678', slackId: 'U0123456' },
    manager: { name: 'Spencer', discordId: null, slackId: 'U0999999' },
  };
  const discord = channels.payload('discord', message, people);
  assert.equal(discord.content, 'Hi <@123456789012345678>, push to org/my\\_repo. Ask Spencer & \\<@everyone\\> \\*x\\*');
  assert.deepEqual(discord.allowed_mentions, { parse: [], users: ['123456789012345678'] });
  const slack = channels.payload('slack', message, people);
  assert.equal(slack.text, 'Hi <@U0123456>, push to org/my_repo. Ask <@U0999999> &amp; &lt;@everyone&gt; *x*');
  assert.equal(slack.unfurl_links, false);
  const unnamed = channels.payload('discord', message, { intern: { name: 'Ava' }, manager: {} });
  assert.match(unnamed.content, /^Hi Ava, /);
  assert.match(unnamed.content, /Ask the team lead/);
  assert.deepEqual(unnamed.allowed_mentions, { parse: [], users: [] });
});

test('posts JSON once and separates retryable outages from rejected webhooks', async () => {
  const calls = [];
  const respond = (status, body = '') => async (url, options) => {
    calls.push({ url, options });
    return new Response(body || null, { status });
  };
  assert.deepEqual(await channels.postWebhook('discord', DISCORD, { content: 'hi' }, { fetchImpl: respond(204) }), { status: 'sent' });
  assert.equal(calls[0].url, DISCORD);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].options.body), { content: 'hi' });
  assert.ok(calls[0].options.signal);
  assert.deepEqual(await channels.postWebhook('slack', SLACK, { text: 'hi' }, { fetchImpl: respond(200, 'ok') }), { status: 'sent' });
  assert.deepEqual(await channels.postWebhook('slack', SLACK, { text: 'hi' }, { fetchImpl: respond(429) }), { status: 'retry', error: 'HTTP 429' });
  assert.deepEqual(await channels.postWebhook('slack', SLACK, { text: 'hi' }, { fetchImpl: respond(503) }), { status: 'retry', error: 'HTTP 503' });
  assert.deepEqual(await channels.postWebhook('discord', DISCORD, { content: 'hi' }, { fetchImpl: respond(404) }), { status: 'failed', error: 'HTTP 404' });
  const offline = async () => { throw new TypeError('fetch failed: secret detail'); };
  assert.deepEqual(await channels.postWebhook('discord', DISCORD, { content: 'hi' }, { fetchImpl: offline }), { status: 'retry', error: 'network' });
  await assert.rejects(channels.postWebhook('discord', 'https://example.com/hook', { content: 'hi' }, { fetchImpl: respond(204) }), /webhook/);
});

function fakeSafeStorage(prefix = '') {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async text => Buffer.from(prefix + Buffer.from(text).toString('base64')),
    decryptStringAsync: async bytes => ({ result: Buffer.from(bytes.toString().slice(prefix.length), 'base64').toString(), shouldReEncrypt: false }),
  };
}

test('keeps webhook addresses encrypted per firm and shows only a hint', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-channels-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'intern-channels.credential');
  const store = channels.createChannelStore({ filename, safeStorage: fakeSafeStorage(), platform: 'darwin' });
  assert.deepEqual(await store.get('orion ai'), {});
  await store.set('orion ai', 'discord', DISCORD);
  await store.set('orion ai', 'slack', SLACK);
  await store.set('katmai', 'slack', SLACK);
  await assert.rejects(store.set('katmai', 'discord', 'https://example.com'), { publicMessage: /webhook/ });
  assert.doesNotMatch(fs.readFileSync(filename, 'utf8'), /discord|slack/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filename).mode & 0o077, 0);

  const reopened = channels.createChannelStore({ filename, safeStorage: fakeSafeStorage(), platform: 'darwin' });
  assert.deepEqual(await reopened.get('orion ai'), { discord: DISCORD, slack: SLACK });
  assert.deepEqual(await reopened.summary('orion ai'), {
    discord: { connected: true, hint: 'discord.com · webhook …5678' },
    slack: { connected: true, hint: 'hooks.slack.com · webhook …EFGH' },
  });
  await reopened.set('orion ai', 'discord', null);
  assert.deepEqual(await reopened.summaries(), {
    'orion ai': { discord: false, slack: true },
    katmai: { discord: false, slack: true },
  });
  assert.deepEqual(await reopened.summary('nobody'), {
    discord: { connected: false, hint: null }, slack: { connected: false, hint: null },
  });
});

test('Linux keeps webhooks only in an OS-backed secret store', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-channels-linux-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'intern-channels.credential');
  const fallback = channels.createChannelStore({ filename, safeStorage: fakeSafeStorage('v10'), platform: 'linux' });
  await assert.rejects(fallback.set('orion ai', 'discord', DISCORD), { publicMessage: /credential store/ });
  assert.equal(fs.existsSync(filename), false);
  const keyring = channels.createChannelStore({ filename, safeStorage: fakeSafeStorage('v11'), platform: 'linux' });
  await keyring.set('orion ai', 'discord', DISCORD);
  assert.deepEqual(await keyring.get('orion ai'), { discord: DISCORD });
});
