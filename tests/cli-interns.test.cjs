'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startLocalControl } = require('../desktop/local-control.cjs');

const bin = path.join(__dirname, '..', 'bin', 'orion');
const unixOnly = { skip: process.platform === 'win32' && 'Desktop control uses a Unix socket.' };
const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DISCORD = 'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68);

function run(args, home, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, ORION_CLI_HOME: home, ORION_CLI_OFFLINE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

test('drives the intern program through the running desktop', unixOnly, async (t) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'orion-cli-interns-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const methods = [
    'internsFirms', 'internsCreateFirm', 'internsState', 'internsNeeds', 'internsAdd', 'internsEdit', 'internsEnd',
    'internsRemove', 'internsOnboard', 'internsLogInterview', 'internsUpdateInterview', 'internsCheck', 'internsHandle',
    'internsDismiss', 'internsSaveSettings', 'internsSetChannel', 'internsTestChannel', 'internsEmailDraft',
    'internsGithubSetup', 'internsMonitoring', 'internsSetMonitoring',
  ];
  const handlers = Object.fromEntries(methods.map(method => [method, params => {
    calls.push([method, params]);
    return { ok: method };
  }]));
  handlers.internsRecap = params => {
    calls.push(['internsRecap', params]);
    return { fileName: 'richard-internship-recap.md', markdown: '# Richard: internship recap\n' };
  };
  const server = await startLocalControl({ directory: path.join(home, 'control'), handlers });
  t.after(() => server.close());

  const expectations = [
    [['new-firm', '--firm', 'Incurable'], ['internsCreateFirm', { firmName: 'Incurable' }]],
    [['add', '--firm', 'Orion AI', '--name', 'Richard Gao', '--repo', 'orion/app', '--github', 'zhgao', '--start', '2026-12-07',
      '--email', 'richard@example.edu', '--discord', '123456789012345678'],
    ['internsAdd', { firmName: 'Orion AI', name: 'Richard Gao', repository: 'orion/app', actor: 'zhgao', startsAt: '2026-12-07',
      email: 'richard@example.edu', discordId: '123456789012345678' }]],
    [['edit', '--firm', 'Orion AI', '--id', ID, '--slack', 'U0123456', '--repo', 'orion/new'],
      ['internsEdit', { firmName: 'Orion AI', internId: ID, slackId: 'U0123456', repository: 'orion/new' }]],
    [['onboard', '--firm', 'Orion AI', '--id', ID, '--step', 'nda'], ['internsOnboard', { firmName: 'Orion AI', internId: ID, step: 'nda', done: true }]],
    [['onboard', '--firm', 'Orion AI', '--id', ID, '--step', 'chat', '--undo'], ['internsOnboard', { firmName: 'Orion AI', internId: ID, step: 'chat', done: false }]],
    [['interview', '--firm', 'Orion AI', '--id', ID, '--date', '2026-12-08', '--outcome', 'Seed founder', '--ask', 'trial', '--result', 'yes'],
      ['internsLogInterview', { firmName: 'Orion AI', internId: ID, occurredAt: '2026-12-08', outcome: 'Seed founder', ask: 'trial', askResult: 'yes' }]],
    [['ask', '--firm', 'Orion AI', '--id', ID, '--interview', OTHER, '--result', 'no'],
      ['internsUpdateInterview', { firmName: 'Orion AI', internId: ID, interviewId: OTHER, askResult: 'no' }]],
    [['settings', '--firm', 'Orion AI', '--auto-post', 'off', '--cc', 'a@example.com,b@example.com',
      '--manager-discord', '223456789012345678', '--manager-name', 'Spencer', '--label', 'customer interview'],
    ['internsSaveSettings', { firmName: 'Orion AI', autoPost: false, ccEmails: 'a@example.com,b@example.com',
      managerDiscordId: '223456789012345678', managerName: 'Spencer', interviewLabel: 'customer interview' }]],
    [['channel', '--firm', 'Orion AI', '--kind', 'slack', '--clear'], ['internsSetChannel', { firmName: 'Orion AI', kind: 'slack', url: null }]],
    [['test', '--firm', 'Orion AI'], ['internsTestChannel', { firmName: 'Orion AI' }]],
    [['email', '--firm', 'Orion AI', '--id', ID, '--reminder', OTHER], ['internsEmailDraft', { firmName: 'Orion AI', internId: ID, reminderId: OTHER }]],
    [['check', '--firm', 'Orion AI', '--id', ID], ['internsCheck', { firmName: 'Orion AI', internId: ID }]],
    [['ack', '--firm', 'Orion AI', '--id', OTHER], ['internsHandle', { firmName: 'Orion AI', reminderId: OTHER }]],
    [['dismiss', '--firm', 'Orion AI', '--need', 'channel:orion ai'], ['internsDismiss', { firmName: 'Orion AI', needId: 'channel:orion ai' }]],
    [['end', '--firm', 'Orion AI', '--id', ID], ['internsEnd', { firmName: 'Orion AI', internId: ID }]],
    [['remove', '--firm', 'Orion AI', '--id', ID], ['internsRemove', { firmName: 'Orion AI', internId: ID }]],
    [['needs'], ['internsNeeds', {}]],
    [['github'], ['internsGithubSetup', {}]],
    [['monitor', '--off'], ['internsSetMonitoring', { enabled: false }]],
    [['status', '--firm', 'Orion AI'], ['internsState', { firmName: 'Orion AI' }]],
  ];
  for (const [args, expected] of expectations) {
    const result = await run(['interns', ...args], home);
    assert.equal(result.status, 0, args.join(' ') + '\n' + result.stderr);
    assert.deepEqual(calls.at(-1), expected, args.join(' '));
    assert.deepEqual(JSON.parse(result.stdout), { ok: expected[0] }, args.join(' '));
  }

  const channel = await run(['interns', 'channel', '--firm', 'Orion AI', '--kind', 'discord', '--url-stdin'], home, DISCORD + '\n');
  assert.equal(channel.status, 0, channel.stderr);
  assert.deepEqual(calls.at(-1), ['internsSetChannel', { firmName: 'Orion AI', kind: 'discord', url: DISCORD }]);
  assert.doesNotMatch(channel.stdout, /webhooks/);

  const recap = await run(['interns', 'recap', '--firm', 'Orion AI', '--id', ID], home);
  assert.equal(recap.status, 0, recap.stderr);
  assert.equal(recap.stdout, '# Richard: internship recap\n');
  assert.deepEqual(calls.at(-1), ['internsRecap', { firmName: 'Orion AI', internId: ID }]);

  const count = calls.length;
  for (const [args, message] of [
    [['add', '--firm', 'Orion AI', '--name', 'X'], /Specify --repo/],
    [['settings', '--firm', 'Orion AI', '--auto-post', 'maybe'], /--auto-post on or off/],
    [['channel', '--firm', 'Orion AI', '--kind', 'discord'], /--url-stdin or --clear/],
    [['onboard', '--firm', 'Orion AI', '--id', ID], /Specify --step/],
    [['launch'], /Orion Interns CLI/],
  ]) {
    const result = await run(['interns', ...args], home);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
  assert.equal(calls.length, count, 'invalid commands never reach the desktop');
  const help = await run(['interns', '--help'], home);
  for (const command of ['new-firm', 'needs', 'edit', 'onboard', 'ask', 'settings', 'channel', 'test', 'recap', 'email', 'github']) {
    assert.match(help.stdout, new RegExp('orion interns ' + command + '\\b'), command);
  }
});
