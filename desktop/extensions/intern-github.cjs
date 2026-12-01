'use strict';

const { execFile: runFile } = require('node:child_process');
const { accessSync, constants } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');

const API_VERSION = '2026-03-10';
const PAGE_SIZE = 100;
const MAX_OUTPUT = 1024 * 1024;
const TIMEOUT_MS = 10_000;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const REPO_NAME = /^[a-z\d_.-]{1,100}$/i;
const SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const EVENT_ID = /^[1-9]\d{0,24}$/;

function normalizeRepository(value) {
  if (typeof value !== 'string' || value.length > 140) return null;
  const [owner, name, extra] = value.split('/');
  if (extra !== undefined || !LOGIN.test(owner) || !name || !REPO_NAME.test(name) ||
      name === '.' || name === '..') return null;
  return `${owner}/${name}`.toLowerCase();
}

function utcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return new Date(time).toISOString() === canonical ? time : null;
}

function validRef(ref) {
  return typeof ref === 'string' && ref.length > 'refs/heads/'.length &&
    ref.length <= 1024 && ref.startsWith('refs/heads/') && !/[\x00-\x20\x7f]/.test(ref);
}

function observedPush(events, repository, actor, since, checkedAt) {
  if (!Array.isArray(events) || events.length > PAGE_SIZE) return { status: 'unreadable', reason: 'invalid_response' };
  let observation;
  let oldest = Infinity;
  let incomplete = false;
  for (const event of events) {
    if (!event || typeof event.type !== 'string') {
      incomplete = true;
      continue;
    }
    const time = utcTimestamp(event.created_at);
    if (time !== null && time <= checkedAt) oldest = Math.min(oldest, time);
    if (event.type !== 'PushEvent') continue;
    const eventRepository = normalizeRepository(event.repo?.name);
    const eventActor = typeof event.actor?.login === 'string' && event.actor.login.toLowerCase();
    if (!eventRepository || !eventActor) {
      incomplete = true;
      continue;
    }
    if (eventRepository !== repository || eventActor !== actor) continue;
    if (time === null || time > checkedAt) {
      incomplete = true;
      continue;
    }
    if (time <= since) continue;

    const payload = event.payload;
    if (payload?.deleted === true || payload?.size === 0 ||
        (typeof payload?.ref === 'string' && payload.ref.startsWith('refs/tags/'))) continue;
    if (!payload || !validRef(payload.ref) || typeof payload.head !== 'string' || typeof payload.before !== 'string' ||
        !SHA.test(payload.head) || !SHA.test(payload.before) || payload.head.length !== payload.before.length ||
        typeof event.id !== 'string' || !EVENT_ID.test(event.id) ||
        !Number.isSafeInteger(payload.push_id) || payload.push_id < 1) {
      incomplete = true;
      continue;
    }
    const head = payload.head.toLowerCase();
    if (/^0+$/.test(head) || head === payload.before.toLowerCase()) continue;

    if (!observation || Date.parse(observation.observedAt) < time) {
      observation = {
        status: 'observed',
        repository,
        actor,
        eventId: event.id,
        observedAt: new Date(time).toISOString(),
        ref: payload.ref,
        head,
      };
    }
  }
  const coverage = Number.isFinite(oldest) ? { oldestObservedAt: new Date(oldest).toISOString() } : {};
  if (observation) return { ...observation, ...coverage };
  if (events.length === PAGE_SIZE && oldest > since) {
    return { status: 'unreadable', reason: 'incomplete_coverage', ...coverage };
  }
  return incomplete
    ? { status: 'unreadable', reason: 'invalid_response', ...coverage }
    : { status: 'not_observed', reason: 'no_matching_push', ...coverage };
}

function ghExecutable() {
  if (process.platform === 'darwin') {
    // Finder-launched apps may not inherit the user's CLI directories in PATH.
    const candidates = [path.join(homedir(), '.local', 'bin', 'gh'), '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/opt/local/bin/gh'];
    for (const file of candidates) {
      try {
        accessSync(file, constants.X_OK);
        return file;
      } catch {}
    }
  }
  return process.platform === 'win32' ? 'gh.exe' : 'gh';
}

function ghApi(pathname, execFile) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: '', NO_COLOR: '1' };
    // Use gh's existing GitHub.com sign-in. Inherited CI tokens could represent another actor.
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.GH_DEBUG;
    const args = [
      'api', '--hostname', 'github.com', '--method', 'GET',
      '-H', 'Accept: application/vnd.github+json',
      '-H', `X-GitHub-Api-Version: ${API_VERSION}`,
      pathname,
    ];
    execFile(ghExecutable(), args, {
      cwd: homedir(), env, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: 'utf8', windowsHide: true,
    }, (error, output, stderr) => {
      // Only the exit code and gh's own message are used to classify a failure.
      if (error) reject({ code: error.code, stderr: typeof stderr === 'string' ? stderr.slice(0, 2000) : '' });
      else resolve(output);
    });
  });
}

function getRepoEvents(repository, execFile) {
  return ghApi(`repos/${repository}/events?per_page=${PAGE_SIZE}`, execFile);
}

/**
 * Reads only the latest page exposed by GitHub's Events API. Event indexing lag
 * and page limits mean absence never proves that a push did not happen.
 * A branch update observes the actor that pushed, independent of commit authorship.
 */
async function observeGithubPush(input, { execFile = runFile, now = Date.now } = {}) {
  const repository = normalizeRepository(input?.repository);
  const actor = typeof input?.actor === 'string' && LOGIN.test(input.actor) ? input.actor.toLowerCase() : null;
  const since = utcTimestamp(input?.since);
  const startedAt = Number(now());
  if (!repository || !actor || since === null || !Number.isFinite(startedAt) || since > startedAt) {
    return { status: 'unreadable', reason: 'invalid_input' };
  }

  let raw;
  try {
    raw = await getRepoEvents(repository, execFile);
  } catch {
    return { status: 'unreadable', reason: 'github_unavailable' };
  }
  try {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_OUTPUT) throw new Error('Unexpected output');
    return observedPush(JSON.parse(raw), repository, actor, since, Number(now()));
  } catch {
    return { status: 'unreadable', reason: 'invalid_response' };
  }
}

const LABEL = /^[^\x00-\x1f\x7f,]{1,50}$/;

function cleanTitle(value) {
  const title = typeof value === 'string'
    ? value.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  return (title || 'Customer interview').slice(0, 150);
}

/**
 * Interviews logged as GitHub issues: issues in the assigned repository that
 * the intern opened with the program label since the assignment began.
 */
async function observeGithubInterviews(input, { execFile = runFile, now = Date.now } = {}) {
  const repository = normalizeRepository(input?.repository);
  const actor = typeof input?.actor === 'string' && LOGIN.test(input.actor) ? input.actor.toLowerCase() : null;
  const since = utcTimestamp(input?.since);
  const label = typeof input?.label === 'string' ? input.label : '';
  const checkedAt = Number(now());
  if (!repository || !actor || since === null || !LABEL.test(label) || label.trim() !== label || !Number.isFinite(checkedAt)) {
    return { status: 'unreadable', reason: 'invalid_input' };
  }
  let raw;
  try {
    raw = await ghApi(`repos/${repository}/issues?labels=${encodeURIComponent(label)}&creator=${actor}` +
      `&state=all&sort=created&direction=desc&per_page=${PAGE_SIZE}`, execFile);
  } catch {
    return { status: 'unreadable', reason: 'github_unavailable' };
  }
  let items;
  try {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_OUTPUT) throw new Error('Unexpected output');
    items = JSON.parse(raw);
  } catch {
    return { status: 'unreadable', reason: 'invalid_response' };
  }
  if (!Array.isArray(items) || items.length > PAGE_SIZE) return { status: 'unreadable', reason: 'invalid_response' };
  const wanted = label.toLowerCase();
  const issues = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.pull_request) continue;
    if (!Number.isSafeInteger(item.number) || item.number < 1) continue;
    if (typeof item.user?.login !== 'string' || item.user.login.toLowerCase() !== actor) continue;
    const labels = Array.isArray(item.labels) ? item.labels.map(entry => typeof entry === 'string' ? entry : entry?.name) : [];
    if (!labels.some(name => typeof name === 'string' && name.toLowerCase() === wanted)) continue;
    const created = utcTimestamp(item.created_at);
    if (created === null || created < since || created > checkedAt) continue;
    if (typeof item.html_url !== 'string' || item.html_url.toLowerCase() !== `https://github.com/${repository}/issues/${item.number}`) continue;
    issues.push({ number: item.number, title: cleanTitle(item.title), createdAt: new Date(created).toISOString(), url: item.html_url });
  }
  issues.sort((left, right) => left.number - right.number);
  return { status: 'observed', issues };
}

/** Which GitHub account the CLI uses, and whether it can see each assigned repository. */
async function githubSetup(input, { execFile = runFile } = {}) {
  let login;
  try {
    const user = JSON.parse(await ghApi('user', execFile));
    login = typeof user?.login === 'string' && LOGIN.test(user.login) ? user.login.toLowerCase() : null;
  } catch (failure) {
    if (failure?.code === 'ENOENT') return { cli: 'missing', repositories: [] };
    if (failure?.code === 4 || /auth login|not logged in|authentication/i.test(failure?.stderr ?? '')) {
      return { cli: 'signed_out', repositories: [] };
    }
    return { cli: 'unavailable', repositories: [] };
  }
  if (!login) return { cli: 'unavailable', repositories: [] };
  const assigned = Array.isArray(input?.repositories) ? input.repositories : [];
  const repositories = [...new Set(assigned.map(normalizeRepository).filter(Boolean))].slice(0, 24);
  const results = [];
  for (const repository of repositories) {
    try {
      const repo = JSON.parse(await ghApi('repos/' + repository, execFile));
      const same = typeof repo?.full_name === 'string' && repo.full_name.toLowerCase() === repository;
      results.push({ repository, access: same ? 'ok' : 'unknown' });
    } catch (failure) {
      results.push({ repository, access: /HTTP 40[34]/.test(failure?.stderr ?? '') ? 'no_access' : 'unknown' });
    }
  }
  return { cli: 'ready', login, repositories: results };
}

module.exports = { observeGithubPush, observeGithubInterviews, githubSetup };
