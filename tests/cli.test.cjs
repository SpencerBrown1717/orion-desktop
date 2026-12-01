const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const bin = path.join(__dirname, '..', 'bin', 'orion');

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

test('review runs the sample book and holds every external action', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
  const result = run(['review', '--json'], home);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.mode, 'demo');
  assert.equal(body.receipts[0].message, 'Sample workspace review completed.');
  const open = body.items.filter((item) => item.status !== 'resolved');
  assert.ok(open.length >= 5);
  assert.equal(body.automation.held, open.length);
  assert.equal(body.automation.sends, false);
  assert.equal(body.automation.charges, false);
  assert.equal(body.automation.bookings, false);
  assert.equal(body.automation.arrRecorded, false);
  assert.match(result.stdout, /does not send, charge, book, or record ARR/);
});

test('a workspace review waits for Orion sign-in', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
  const result = run(['review', '--workspace'], home);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Connect Orion before running a workspace review/);
});

test('automate installs a daily agent and removes it again', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
  const started = run(['automate', '--at', '09:15', '--json'], home);
  assert.equal(started.status, 0, started.stderr);
  const body = JSON.parse(started.stdout);
  assert.equal(body.schedule.enabled, true);
  assert.equal(body.schedule.hour, 9);
  assert.equal(body.schedule.minute, 15);
  assert.equal(body.agent.installed, true);
  const plist = path.join(home, 'agents', 'com.orionaiapp.desktop.review.plist');
  assert.match(fs.readFileSync(plist, 'utf8'), /<integer>9<\/integer>/);
  const removed = run(['automate', '--remove'], home);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(plist), false);
  assert.match(removed.stdout, /removed/);
});

test('status stays local when the production check is skipped', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-cli-'));
  const result = run(['status', '--json'], home);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.mode, 'demo');
  assert.equal(body.production.skipped, true);
  assert.equal(body.download, 'https://orionai.co/download/');
});
