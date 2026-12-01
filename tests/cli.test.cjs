const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const bin = path.join(__dirname, '..', 'bin', 'orion');

function temporaryHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function run(args, home, extra = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ORION_CLI_HOME: home,
      ORION_CLI_OFFLINE: '1',
      ORION_LAUNCH_AGENTS_DIR: path.join(home, 'agents'),
      ...extra,
    },
  });
}

function authorizeFixture(home, { unavailable = false } = {}) {
  const clientId = 'oc_fixture_example_client_abcd';
  const accessToken = 'orion_at_fixture.access.fixture';
  fs.writeFileSync(path.join(home, 'secret.json'), JSON.stringify({
    clientId, accessToken,
    refreshToken: 'orion_rt_fixture.refresh.fixture',
    expiresAt: Date.now() + 3600_000,
  }), { mode: 0o600 });

  const preload = path.join(home, 'fixture.cjs');
  fs.writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const results = {
      get_queue: { due: 1, people: [] },
      get_books: { overdue: { invoices: 0 }, invoices_to_make: [] },
      get_team_work: { needs_attention: [] },
      get_ad_test: { ad_test: null },
      get_firm_brief: { assistant_work: { paused: false }, since_yesterday: [] },
      get_approvals: { actions: [] },
    };
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://orionaiapp.com/api/mcp');
      assert.equal(options.headers.authorization, 'Bearer ${accessToken}');
      const calls = JSON.parse(options.body);
      assert.deepEqual(calls.map(call => call.params.name), Object.keys(results));
      assert.deepEqual(calls.map(call => call.method), Array(6).fill('tools/call'));
      if (${unavailable}) return Response.json({ error: 'Unavailable fixture' }, { status: 503 });
      return Response.json(calls.map(({ id, params }) => ({
        jsonrpc: '2.0', id, result: {
          isError: false, content: [{ type: 'text', text: JSON.stringify(results[params.name]) }],
        },
      })));
    };
  `);
  return { NODE_OPTIONS: '--require ' + JSON.stringify(preload) };
}

test('review reads an authorized workspace and holds all resulting actions', (t) => {
  const home = temporaryHome(t);
  const result = run(['review', '--json'], home, authorizeFixture(home));
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.mode, 'connected');
  assert.equal(body.connection.connected, true);
  assert.equal(body.receipts[0].message, 'Orion workspace review completed.');
  assert.equal(body.items.length, 1);
  assert.equal(body.automation.held, 1);
  assert.equal(body.automation.sends, false);
  assert.equal(body.automation.charges, false);
  assert.equal(body.automation.bookings, false);
  assert.equal(body.automation.arrRecorded, false);
});

test('workspace reviews, schedules and install commands require sign-in', (t) => {
  const home = temporaryHome(t);
  for (const args of [['review'], ['review', '--workspace'], ['schedule', '--at', '09:15'], ['automate']]) {
    const result = run(args, home);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Connect Orion before/, args.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.equal(fs.existsSync(path.join(home, 'agents')), false);
  const queue = run(['queue'], home);
  assert.equal(queue.status, 0, queue.stderr);
  assert.match(queue.stdout, /orion connect/);
  assert.doesNotMatch(queue.stdout, /review finished|sample/i);
});

test('automate reviews an authorized workspace before installing and removing a daily agent', (t) => {
  const home = temporaryHome(t);
  const fixture = authorizeFixture(home);
  const started = run(['automate', '--at', '09:15', '--json'], home, fixture);
  assert.equal(started.status, 0, started.stderr);
  const body = JSON.parse(started.stdout);
  assert.equal(body.schedule.enabled, true);
  assert.equal(body.schedule.hour, 9);
  assert.equal(body.schedule.minute, 15);
  assert.equal(body.receipts[0].status, 'completed');

  const plist = path.join(home, 'agents', 'com.orionaiapp.desktop.review.plist');
  if (process.platform === 'darwin') {
    assert.equal(body.agent.installed, true);
    assert.match(fs.readFileSync(plist, 'utf8'), /<integer>9<\/integer>/);
  } else {
    assert.equal(body.agent.installed, false);
    assert.match(body.agent.cron, /^15 9 \* \* \*/);
  }
  const removed = run(['automate', '--remove'], home, fixture);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(plist), false);
  assert.match(removed.stdout, /removed/);
});

test('automate preserves the failed receipt and leaves its daily agent off when the workspace cannot be read', (t) => {
  const home = temporaryHome(t);
  const result = run(['automate', '--json'], home, authorizeFixture(home, { unavailable: true }));
  assert.equal(result.status, 1);
  const body = JSON.parse(result.stdout);
  assert.equal(body.receipts[0].status, 'failed');
  assert.equal(body.schedule.enabled, false);
  assert.equal(body.agent, undefined);
  assert.equal(fs.existsSync(path.join(home, 'agents')), false);
});

test('status stays local and empty when disconnected and help lists the live and local commands', (t) => {
  const home = temporaryHome(t);
  const result = run(['status', '--json'], home);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.mode, 'connected');
  assert.equal(body.connection.connected, false);
  assert.deepEqual(body.items, []);
  assert.deepEqual(body.receipts, []);
  assert.equal(body.production.skipped, true);
  assert.equal(body.download, 'https://orionai.co/download/');

  const help = run(['--help'], home);
  assert.doesNotMatch(help.stdout, /demo|sample/i);
  assert.match(help.stdout, /orion desktop --help/);
  assert.match(help.stdout, /orion interns --help/);
  const invalid = run(['review', '--demo'], home);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage: orion review/);
});
