'use strict';

// Posts intern program messages to a firm's team channel through Discord or
// Slack incoming webhooks. Webhook addresses are credentials: they are kept
// encrypted on this computer and are never returned to the window.

const { openSecretFile } = require('../storage.cjs');

const KINDS = Object.freeze(['discord', 'slack']);
const LABELS = Object.freeze({ discord: 'Discord', slack: 'Slack' });
const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com']);
const DISCORD_PATH = /^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{15,25})\/[A-Za-z0-9_-]{30,120}$/;
const SLACK_PATH = /^\/services\/T[A-Z0-9]{4,20}\/(B[A-Z0-9]{4,20})\/[A-Za-z0-9]{16,64}$/;
const CHAT_IDS = Object.freeze({ discord: /^\d{15,25}$/, slack: /^[UW][A-Z0-9]{6,20}$/ });
const DISCORD_LIMIT = 1900;
const TIMEOUT_MS = 10_000;

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function complaint(kind) {
  return kind === 'slack'
    ? 'Paste a Slack incoming webhook URL that starts with https://hooks.slack.com/services/.'
    : 'Paste a Discord webhook URL that starts with https://discord.com/api/webhooks/.';
}

function requireKind(kind) {
  if (!KINDS.includes(kind)) throw publicError('Choose Discord or Slack for the team channel webhook.');
}

function parseWebhook(kind, value) {
  requireKind(kind);
  const trimmed = typeof value === 'string' ? value.trim() : '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw publicError(complaint(kind));
  }
  const exact = trimmed.length <= 300 && url.href === trimmed && url.protocol === 'https:' &&
    !url.username && !url.password && !url.port && !url.search && !url.hash;
  const shaped = kind === 'discord'
    ? DISCORD_HOSTS.has(url.hostname) && DISCORD_PATH.test(url.pathname)
    : url.hostname === 'hooks.slack.com' && SLACK_PATH.test(url.pathname);
  if (!exact || !shaped) throw publicError(complaint(kind));
  return url.href;
}

function webhookHint(kind, value) {
  const url = new URL(parseWebhook(kind, value));
  const id = kind === 'discord' ? DISCORD_PATH.exec(url.pathname)[1] : SLACK_PATH.exec(url.pathname)[1];
  return `${url.hostname} · webhook …${id.slice(-4)}`;
}

function validChatId(kind, value) {
  return typeof value === 'string' && Boolean(CHAT_IDS[kind]?.test(value));
}

function escapeFor(kind, value, trusted) {
  const text = String(value);
  if (kind === 'slack') return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return trusted ? text : text.replace(/([\\*_~`|<>[\]])/g, '\\$1');
}

function render(kind, message, people = {}) {
  const users = new Set();
  const text = message.map(part => {
    if (part.mention) {
      const person = people[part.mention] ?? {};
      const id = kind === 'discord' ? person.discordId : person.slackId;
      if (validChatId(kind, id)) {
        users.add(id);
        return `<@${id}>`;
      }
      return escapeFor(kind, person.name || (part.mention === 'manager' ? 'the team lead' : 'there'), false);
    }
    if (Object.hasOwn(part, 'value')) return escapeFor(kind, part.value, false);
    return escapeFor(kind, part.text ?? '', true);
  }).join('');
  return { text, users: [...users] };
}

function payload(kind, message, people) {
  requireKind(kind);
  const { text, users } = render(kind, message, people);
  if (kind === 'slack') return { text, unfurl_links: false, unfurl_media: false };
  const content = text.length > DISCORD_LIMIT ? text.slice(0, DISCORD_LIMIT - 1) + '…' : text;
  return { content, allowed_mentions: { parse: [], users } };
}

/** One POST. Rate limits and outages can be retried; other refusals cannot. */
async function postWebhook(kind, url, body, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const target = parseWebhook(kind, url);
  let response;
  try {
    response = await fetchImpl(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { status: 'retry', error: 'network' };
  }
  try {
    await response.body?.cancel();
  } catch {
    // The status code is the result.
  }
  if (response.ok) return { status: 'sent' };
  const error = 'HTTP ' + response.status;
  return response.status === 429 || response.status >= 500 ? { status: 'retry', error } : { status: 'failed', error };
}

function createChannelStore({ filename, safeStorage, platform = process.platform }) {
  const file = openSecretFile(filename, safeStorage, { platform });
  let cache;
  let writes = Promise.resolve();

  function firmKeyOf(value) {
    if (typeof value !== 'string' || !value || value.length > 200) throw publicError('Choose a firm for the team channel.');
    return value;
  }

  async function load() {
    if (!cache) {
      const saved = await file.read();
      cache = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    }
    return cache;
  }

  function entryOf(all, firmKey) {
    const saved = Object.hasOwn(all, firmKey) ? all[firmKey] : {};
    const entry = {};
    for (const kind of KINDS) {
      try {
        if (saved?.[kind]) entry[kind] = parseWebhook(kind, saved[kind]);
      } catch {
        // A damaged entry is treated as not connected.
      }
    }
    return entry;
  }

  return {
    async get(firmKey) {
      return entryOf(await load(), firmKeyOf(firmKey));
    },
    async set(firmKey, kind, url) {
      const key = firmKeyOf(firmKey);
      requireKind(kind);
      const normalized = url === null ? null : parseWebhook(kind, url);
      const next = writes.then(async () => {
        const all = structuredClone(await load());
        const entry = entryOf(all, key);
        if (normalized) entry[kind] = normalized;
        else delete entry[kind];
        if (Object.keys(entry).length) all[key] = entry;
        else delete all[key];
        await file.write(all);
        cache = all;
      });
      writes = next.catch(() => {});
      return next;
    },
    async summary(firmKey) {
      const entry = entryOf(await load(), firmKeyOf(firmKey));
      return Object.fromEntries(KINDS.map(kind => [kind, entry[kind]
        ? { connected: true, hint: webhookHint(kind, entry[kind]) } : { connected: false, hint: null }]));
    },
    async summaries() {
      const all = await load();
      return Object.fromEntries(Object.keys(all).map(key => {
        const entry = entryOf(all, key);
        return [key, Object.fromEntries(KINDS.map(kind => [kind, Boolean(entry[kind])]))];
      }).filter(([, entry]) => entry.discord || entry.slack));
    },
  };
}

module.exports = {
  KINDS,
  LABELS,
  createChannelStore,
  parseWebhook,
  payload,
  postWebhook,
  render,
  validChatId,
  webhookHint,
};
