'use strict';

// Runs the intern program while Orion is open: GitHub checks every 15 minutes,
// calendar messages and nudges posted to each firm's team channel, and a
// notification to the manager only when something needs a person.

const fs = require('node:fs');
const path = require('node:path');
const { replaceFile } = require('../storage.cjs');
const { createInterns, firmKey } = require('./interns.cjs');
const cadence = require('./intern-cadence.cjs');
const channels = require('./intern-channels.cjs');

const INTERVAL = 15 * 60_000;

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function createInternRuntime({
  directory,
  observeGithubPush,
  observeGithubInterviews = null,
  githubSetup = async () => ({ cli: 'unavailable', repositories: [] }),
  channelStore,
  postWebhook = channels.postWebhook,
  localFirms,
  notify = () => {},
  onUpdate = () => {},
  now = Date.now,
}) {
  let links = null;
  const connected = () => new Set(Object.entries(links ?? {})
    .filter(([, entry]) => entry.discord || entry.slack).map(([key]) => key));
  const engine = createInterns({
    directory, observeGithubPush, observeGithubInterviews, connectedFirms: connected, now: () => new Date(now()),
  });
  const filename = path.join(directory, 'monitor.json');
  let monitoring = { enabled: false, nextAt: null, pausedByUser: false };
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('The intern monitor settings could not be read.');
  }
  if (saved?.enabled === true && Number.isFinite(Date.parse(saved.nextAt))) {
    monitoring = { enabled: true, nextAt: saved.nextAt, pausedByUser: false };
  } else if (saved?.pausedByUser === true) {
    monitoring = { enabled: false, nextAt: null, pausedByUser: true };
  }
  let setup = null;
  let inFlight;

  function save(next) {
    replaceFile(filename, JSON.stringify(next));
    monitoring = next;
    onUpdate();
    return { ...monitoring };
  }

  function hasActiveInterns() {
    return engine.repositories().length > 0;
  }

  // 0.4 started with checks off. A roster that exists should run unless the manager paused it.
  if (!monitoring.enabled && !monitoring.pausedByUser && hasActiveInterns()) {
    save({ enabled: true, nextAt: new Date(now()).toISOString(), pausedByUser: false });
  }

  function setMonitoring(enabled) {
    if (typeof enabled !== 'boolean') throw publicError('Monitoring must be on or off.');
    if (enabled === monitoring.enabled && monitoring.pausedByUser === !enabled) return { ...monitoring };
    return save({ enabled, nextAt: enabled ? new Date(now()).toISOString() : null, pausedByUser: !enabled });
  }

  async function refreshLinks() {
    try {
      links = await channelStore.summaries();
    } catch {
      // A locked credential store leaves the last known channel state in place.
    }
    return links;
  }

  function people(claim) {
    return {
      intern: { name: claim.intern.name, discordId: claim.intern.discordId, slackId: claim.intern.slackId },
      manager: { name: claim.settings.managerName, discordId: claim.settings.managerDiscordId, slackId: claim.settings.managerSlackId },
    };
  }

  async function deliver() {
    const sent = [];
    const failed = [];
    for (const claim of engine.claimDeliveries()) {
      let urls;
      try {
        urls = await channelStore.get(claim.firmKey);
      } catch {
        continue;
      }
      const alreadySent = Object.values(claim.channels).some(entry => entry.status === 'sent');
      if (!channels.KINDS.some(kind => urls[kind]) && !alreadySent) {
        engine.recordDelivery({ firmKey: claim.firmKey, messageId: claim.messageId, skipped: 'no_channel' });
        continue;
      }
      const message = cadence.composeMessage(claim.kind, {
        firmName: claim.firmName, intern: claim.intern, label: claim.settings.interviewLabel, week: claim.week, now: new Date(now()),
      });
      const results = {};
      await Promise.all(channels.KINDS.map(async (kind) => {
        if (claim.channels[kind]?.status === 'sent') return;
        if (!urls[kind]) {
          if (claim.channels[kind]?.status === 'retry') results[kind] = { status: 'failed', error: 'Webhook removed' };
          return;
        }
        try {
          results[kind] = await postWebhook(kind, urls[kind], channels.payload(kind, message, people(claim)));
        } catch {
          results[kind] = { status: 'failed', error: 'Invalid webhook' };
        }
      }));
      const text = cadence.plainText(message, { intern: claim.intern.name, manager: claim.settings.managerName ?? 'the team lead' });
      const outcome = engine.recordDelivery({ firmKey: claim.firmKey, messageId: claim.messageId, results, text });
      if (outcome.failed.length) failed.push({ firmName: claim.firmName, kinds: outcome.failed });
      if (Object.values(results).some(result => result.status === 'sent')) {
        sent.push({ firmName: claim.firmName, kind: claim.kind, intern: claim.intern, week: claim.week });
      }
    }
    return { sent, failed };
  }

  function announce({ created, messages, sent, failed }) {
    const lines = [];
    for (const reminder of created) {
      const intern = engine.handlers.internsState(reminder.firmName).interns.find(({ id }) => id === reminder.internId);
      if (!intern) continue;
      const quiet = reminder.firstPush ? 'without a first push' : 'without a push';
      if (reminder.kind === 'escalation') lines.push(`Check in with ${intern.name}: 7 days ${quiet}.`);
      else if (!reminder.queued) {
        const link = links?.[firmKey(reminder.firmName)];
        lines.push(`Nudge ${intern.name}: 3 days ${quiet}. ` + (link?.discord || link?.slack
          ? `Automatic posting is off for ${reminder.firmName}.` : `No team channel is connected for ${reminder.firmName}.`));
      }
    }
    for (const { firmName, kinds } of failed) {
      lines.push(`Orion couldn't post to ${kinds.map(kind => channels.LABELS[kind]).join(' and ')} for ${firmName}. Check the webhook in Interns.`);
    }
    for (const message of messages) {
      if (message.kind !== 'readout_soon') continue;
      const intern = engine.handlers.internsState(message.firmName).interns.find(({ id }) => id === message.internId);
      if (intern) lines.push(`${intern.name}'s 5-minute readout is ${cadence.formatDay(intern.readoutAt)}.`);
    }
    const wraps = sent.filter(entry => entry.kind === 'week_wrap');
    if (wraps.length) {
      lines.push('Friday wraps posted: ' + wraps.map(({ intern, week }) => {
        const count = cadence.interviewProgress(intern).weeks[week - 1]?.count ?? 0;
        return `${intern.name} ${count}/4 interviews`;
      }).join(', ') + '.');
    }
    if (!lines.length) return;
    notify({ title: 'Orion Interns', body: lines.length === 1 ? lines[0] : `${lines[0]} (+${lines.length - 1} more in Interns)` });
  }

  function tick() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      await refreshLinks();
      if (!monitoring.enabled) return;
      const summary = { created: [], messages: [], sent: [], failed: [] };
      if (Date.parse(monitoring.nextAt) <= now()) {
        try {
          summary.created.push(...(await engine.internsCheckAll()).created);
        } finally {
          if (monitoring.enabled) save({ enabled: true, nextAt: new Date(now() + INTERVAL).toISOString(), pausedByUser: false });
        }
      }
      const calendar = engine.tick();
      summary.created.push(...calendar.created);
      summary.messages.push(...calendar.messages);
      const delivered = await deliver();
      summary.sent.push(...delivered.sent);
      summary.failed.push(...delivered.failed);
      announce(summary);
      if (summary.created.length || summary.messages.length || summary.sent.length || summary.failed.length) onUpdate();
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  function onUpdated(result) {
    onUpdate();
    return result;
  }

  function firmNames() {
    const local = localFirms();
    const activeFirmName = local.firms.find(firm => firm.id === local.activeFirmId)?.name;
    const names = new Map([...local.firms.map(firm => firm.name), ...engine.listFirms()].map(name => [name.toLowerCase(), name]));
    return { firms: [...names.values()].map(name => ({ name })), activeFirmName: activeFirmName ?? null };
  }

  function addIntern(value) {
    const result = engine.handlers.internsAdd(value);
    if (!monitoring.enabled && !monitoring.pausedByUser) save({ enabled: true, nextAt: new Date(now()).toISOString(), pausedByUser: false });
    return onUpdated(result);
  }

  async function setChannel(input) {
    const key = firmKey(input?.firmName);
    if (!channels.KINDS.includes(input?.kind)) throw publicError('Choose Discord or Slack for the team channel webhook.');
    await channelStore.set(key, input.kind, input.url === null || input.url === '' ? null : input.url);
    await refreshLinks();
    onUpdate();
    return channelStore.summary(key);
  }

  async function testChannel(input) {
    const key = firmKey(input?.firmName);
    const urls = await channelStore.get(key);
    const kinds = channels.KINDS.filter(kind => urls[kind] && (!input?.kind || input.kind === kind));
    if (!kinds.length) throw publicError('Connect a Discord or Slack webhook for this firm first.');
    const state = engine.handlers.internsState(input.firmName);
    const message = cadence.composeMessage('test', { firmName: state.firmName, intern: { repository: '' } });
    const results = {};
    for (const kind of kinds) results[kind] = await postWebhook(kind, urls[kind], channels.payload(kind, message, {}));
    return results;
  }

  async function needs() {
    await refreshLinks();
    return engine.needs({ channels: links });
  }

  async function checkSetup() {
    setup = { ...await githubSetup({ repositories: engine.repositories() }), checkedAt: new Date(now()).toISOString() };
    return { ...setup, repositories: [...setup.repositories] };
  }

  const wrap = action => value => onUpdated(action(value));
  const { handlers } = engine;
  return {
    tick,
    dispose: engine.dispose,
    emailDraft: engine.emailDraft,
    recap: engine.recap,
    handlers: {
      internsState: handlers.internsState,
      internsFirms: firmNames,
      internsCreateFirm: wrap(handlers.internsCreateFirm),
      internsAdd: addIntern,
      internsEdit: wrap(handlers.internsEdit),
      internsEnd: wrap(handlers.internsEnd),
      internsRemove: wrap(handlers.internsRemove),
      internsOnboard: wrap(handlers.internsOnboard),
      internsLogInterview: wrap(handlers.internsLogInterview),
      internsUpdateInterview: wrap(handlers.internsUpdateInterview),
      internsRemoveInterview: wrap(handlers.internsRemoveInterview),
      internsHandle: wrap(handlers.internsHandle),
      internsSaveSettings: wrap(handlers.internsSaveSettings),
      internsDismiss: wrap(handlers.internsDismiss),
      internsCheck: async value => onUpdated(await handlers.internsCheck(value)),
      internsSummary: () => engine.summary(),
      internsMonitoring: () => ({ ...monitoring }),
      internsSetMonitoring: setMonitoring,
      internsNeeds: needs,
      internsChannels: firmName => channelStore.summary(firmKey(firmName)),
      internsSetChannel: setChannel,
      internsTestChannel: testChannel,
      internsGithubSetup: checkSetup,
      internsGithubStatus: () => setup && { ...setup, repositories: [...setup.repositories] },
    },
    errors: {
      ...engine.errors,
      internsFirms: 'Local firm names could not be loaded.',
      internsSummary: 'The roster summary is unavailable.',
      internsMonitoring: 'Intern monitoring status is unavailable.',
      internsSetMonitoring: 'Intern monitoring could not be saved.',
      internsNeeds: 'Needs you could not be loaded.',
      internsChannels: 'The team channel status could not be read.',
      internsSetChannel: 'The team channel could not be saved.',
      internsTestChannel: 'The test message could not be sent.',
      internsGithubSetup: 'The GitHub setup check could not finish.',
      internsGithubStatus: 'The GitHub setup status is unavailable.',
    },
  };
}

module.exports = { createInternRuntime };
