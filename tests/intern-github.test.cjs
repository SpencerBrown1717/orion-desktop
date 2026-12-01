'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { observeGithubPush } = require('../desktop/extensions/intern-github.cjs');

const input = {
  repository: 'Training-Team/Intern-Workspace',
  actor: 'Learner-1',
  since: '2026-11-14T12:00:00.000Z',
};
const now = () => Date.parse('2026-11-15T12:00:00.000Z');
const head = '0a'.repeat(20);
const before = '1a'.repeat(20);
const zero = '0'.repeat(40);

function event(overrides = {}, payload = {}) {
  return {
    id: '987654321',
    type: 'PushEvent',
    actor: { login: 'learner-1' },
    repo: { name: 'training-team/intern-workspace' },
    payload: { push_id: 100, ref: 'refs/heads/practice', head, before, ...payload },
    created_at: '2026-11-14T14:30:20Z',
    ...overrides,
  };
}

function fakeResponse(events) {
  return (_file, _args, _options, finish) => finish(null, JSON.stringify(events));
}

test('uses the existing GitHub CLI for a bounded GET and returns latest matching push', async () => {
  let count = 0;
  const execFile = (file, args, options, finish) => {
    count += 1;
    assert.match(file, /(?:^|\/)gh(?:\.exe)?$/);
    assert.deepEqual(args, [
      'api', '--hostname', 'github.com', '--method', 'GET',
      '-H', 'Accept: application/vnd.github+json',
      '-H', 'X-GitHub-Api-Version: 2026-03-10',
      'repos/training-team/intern-workspace/events?per_page=100',
    ]);
    assert.equal(options.timeout, 10_000);
    assert.equal(options.maxBuffer, 1_048_576);
    assert.equal(options.env.GH_PROMPT_DISABLED, '1');
    assert.equal(options.env.GH_DEBUG, undefined);
    assert.equal(options.env.GH_TOKEN, undefined);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.equal(options.shell, undefined);
    finish(null, JSON.stringify([
      event(),
      event({ id: '987654322', created_at: '2026-11-14T16:00:00Z' }, { before: zero }),
      event({ id: '987654323', actor: { login: 'someone-else', display_login: 'Learner-1' }, created_at: '2026-11-14T17:00:00Z' }),
      event({ id: '987654324', repo: { name: 'different-team/intern-workspace' }, created_at: '2026-11-14T18:00:00Z' }),
    ]));
  };

  const result = await observeGithubPush(input, { execFile, now });
  assert.equal(count, 1);
  assert.deepEqual(result, {
    status: 'observed', repository: 'training-team/intern-workspace', actor: 'learner-1',
    eventId: '987654322', observedAt: '2026-11-14T16:00:00.000Z', ref: 'refs/heads/practice', head,
    oldestObservedAt: '2026-11-14T14:30:20.000Z',
  });
});

test('ignores old or equal timestamps, tag pushes, deletes, unchanged heads and empty payload counts', async () => {
  const events = [
    event({ created_at: '2026-11-14T12:00:00Z' }),
    event({ created_at: '2026-11-13T12:00:00Z' }),
    event({}, { ref: 'refs/tags/one' }),
    event({}, { head: zero }),
    event({}, { deleted: true }),
    event({}, { before: head.toUpperCase() }),
    event({}, { size: 0 }),
    event({ type: 'DeleteEvent' }),
    event({ type: 'CreateEvent' }),
  ];
  const result = await observeGithubPush(input, { execFile: fakeResponse(events), now });
  assert.deepEqual(result, {
    status: 'not_observed', reason: 'no_matching_push', oldestObservedAt: '2026-11-13T12:00:00.000Z',
  });
});

test('an empty successful page confirms no matching event was visible', async () => {
  const result = await observeGithubPush(input, { execFile: fakeResponse([]), now });
  assert.deepEqual(result, { status: 'not_observed', reason: 'no_matching_push' });
});

test('reports unreadable responses and errors independently of absence', async () => {
  const failed = (_file, _args, _options, finish) => finish(new Error('path/secret should not escape'));
  assert.deepEqual(await observeGithubPush(input, { execFile: failed, now }), {
    status: 'unreadable', reason: 'github_unavailable',
  });
  for (const raw of ['not JSON', '{"events":[]}', JSON.stringify(Array(101).fill(event())), ' '.repeat(1_048_577)]) {
    const execFile = (_file, _args, _options, finish) => finish(null, raw);
    assert.equal((await observeGithubPush(input, { execFile, now })).reason, 'invalid_response');
  }
  const incomplete = [
    event({}, { head: 'abcd' }),
    event({ payload: { ref: 'refs/heads/work' } }),
    event({ created_at: '2026-11-15T12:00:01Z' }),
    event({ actor: {} }),
    null,
  ];
  for (const entry of incomplete) {
    const result = await observeGithubPush(input, { execFile: fakeResponse([entry]), now });
    assert.equal(result.status, 'unreadable');
    assert.equal(result.reason, 'invalid_response');
  }
});

test('full pages distinguish a covered interval from an unread interval', async () => {
  const newer = event({ actor: { login: 'another-person' } });
  const fullPage = Array(100).fill(newer);
  const unread = await observeGithubPush(input, { execFile: fakeResponse(fullPage), now });
  assert.deepEqual(unread, { status: 'unreadable', reason: 'incomplete_coverage', oldestObservedAt: '2026-11-14T14:30:20.000Z' });

  fullPage[99] = event({ created_at: '2026-11-14T11:59:59Z' });
  const covered = await observeGithubPush(input, { execFile: fakeResponse(fullPage), now });
  assert.deepEqual(covered, { status: 'not_observed', reason: 'no_matching_push', oldestObservedAt: '2026-11-14T11:59:59.000Z' });
});

test('rejects input outside the GitHub hostname, name and timestamp restrictions without a CLI call', async () => {
  const execFile = () => assert.fail('Invalid input should never reach gh');
  const invalidEdits = [
    { repository: 'https://github.com/training-team/intern-workspace' },
    { repository: 'training-team/intern-workspace?method=DELETE' },
    { repository: 'training-team/..' },
    { repository: '-o/intern-workspace' },
    { actor: 'learner,other' },
    { since: '2026-02-29T12:00:00Z' },
    { since: '2026-11-16T12:00:00Z' },
  ];
  for (const edits of invalidEdits) {
    assert.deepEqual(await observeGithubPush({ ...input, ...edits }, { execFile, now }), {
      status: 'unreadable', reason: 'invalid_input',
    });
  }
});
