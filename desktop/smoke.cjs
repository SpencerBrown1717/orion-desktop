'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function fixtureClient() {
  let connected = false;
  const descriptor = (name, description, properties, readOnlyHint, openWorldHint = false) => ({
    name, description, inputSchema: { type: 'object', properties },
    annotations: { readOnlyHint, openWorldHint, destructiveHint: false },
  });
  return {
    async status() { return { connected }; },
    async connect() { connected = true; return { connected, label: 'Verification workspace' }; },
    async read() {
      return {
        sales: { due: 1, items: [{ key: 'fixture-sales' }] },
        accounting: { items: [{ key: 'fixture-accounting', title: 'Review overdue invoices' }] },
        people: { items: [] }, marketing: { items: [] }, operations: { items: [] },
        approvals: { items: [{ key: 'fixture-approval' }] },
      };
    },
    async listTools() {
      return [
        descriptor('get_queue', 'Check the follow-up queue.', { limit: { type: 'integer' } }, true),
        descriptor('save_draft', 'Save a draft in Orion.', { body: { type: 'string' } }, false),
        descriptor('claim_approved_email', 'Claim an approved message from a connected mailbox.', {}, false, true),
      ];
    },
    async callTool(name, args) {
      return { isError: false, result: { fixture: true, name, args } };
    },
  };
}

function fixtureDialogs(directory) {
  const { demoCsv } = require('./extensions/operations.cjs');
  const { demoDataset } = require('./extensions/training.cjs');
  const fixtures = new Map();
  for (const [title, filename, data] of [
    ['Import pipeline CSV', 'fixture-pipeline.csv', demoCsv()],
    ['Import WAM dataset', 'fixture-transitions.jsonl', demoDataset()],
  ]) {
    const filePath = path.join(directory, filename);
    fs.writeFileSync(filePath, data, { mode: 0o600 });
    fixtures.set(title, filePath);
  }
  return {
    async showOpenDialog(_window, { title }) {
      const filePath = fixtures.get(title);
      return filePath ? { canceled: false, filePaths: [filePath] } : { canceled: true, filePaths: [] };
    },
    async showSaveDialog() { return { canceled: true }; },
  };
}

const DAY = 86_400_000;
let internClockOffset = 0;
let fixtureObservedAt;
function fixtureNow() { return Date.now() + internClockOffset; }
async function fixtureGithub({ repository, actor, since }) {
  if (fixtureObservedAt) return { status: 'not_observed', reason: 'no_matching_push' };
  internClockOffset += 1000;
  fixtureObservedAt = new Date(Date.parse(since) + 1).toISOString();
  return { status: 'observed', repository, actor, eventId: '101',
    observedAt: fixtureObservedAt, head: 'a'.repeat(40), ref: 'refs/heads/main' };
}

async function fixtureInterviews({ actor }) {
  return { status: 'observed', issues: actor === 'fixture-intern' ? [{
    number: 7, title: 'Fixture founder interview', createdAt: new Date(fixtureNow() - 2 * 3_600_000).toISOString(),
    url: 'https://github.com/orion-fixture/demo/issues/7',
  }] : [] };
}

async function fixtureSetup({ repositories }) {
  return { cli: 'ready', login: 'fixture-owner', repositories: repositories.map(repository => ({ repository, access: 'ok' })) };
}

function fixtureSafeStorage() {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async text => Buffer.from('fixture:' + Buffer.from(text).toString('base64')),
    decryptStringAsync: async bytes => ({ result: Buffer.from(bytes.toString().slice(8), 'base64').toString(), shouldReEncrypt: false }),
  };
}

const fixturePosts = [];
async function fixturePost(kind, _url, body) {
  fixturePosts.push({ kind, body });
  return { status: 'sent' };
}

function localCall(socketPath, method, params) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    socket.setEncoding('utf8');
    socket.setTimeout(4000, () => socket.destroy(new Error('Desktop control timed out')));
    let response = '';
    socket.once('connect', () => socket.write(JSON.stringify({ method, params }) + '\n'));
    socket.on('data', chunk => { response += chunk; });
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        const result = JSON.parse(response);
        if (!result.ok) throw new Error(method + ': ' + result.message);
        resolve(result.value);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function verify(window, enableTools, socketPath, { internsTick = async () => {} } = {}) {
  const contents = window.webContents;
  const evaluate = script => contents.executeJavaScript(script, true);
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  async function waitFor(script, label) {
    const end = Date.now() + 7_000;
    while (!await evaluate(script)) {
      if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
      await delay(30);
    }
  }
  const screenshotDirectory = process.env.ORION_SMOKE_SCREENSHOTS;
  async function capture(name) {
    if (!screenshotDirectory) return;
    fs.mkdirSync(screenshotDirectory, { recursive: true });
    // The first capture requests a compositor frame from the hidden window.
    await contents.capturePage();
    await delay(200);
    const image = await contents.capturePage();
    assert.equal(image.isEmpty(), false);
    fs.writeFileSync(path.join(screenshotDirectory, name + '.png'), image.toPNG());
  }

  assert.equal(contents.getURL(), 'orion-app://desktop/index.html');
  assert.equal(await evaluate('typeof require'), 'undefined');
  window.setSize(1440, 900);
  const firstRun = await evaluate('orion.getState()');
  assert.equal(firstRun.connection.connected, false);
  assert.deepEqual(firstRun.receipts, []);
  assert.deepEqual(firstRun.items, []);
  await assert.rejects(evaluate('orion.runNow()'), /Connect/);
  await assert.rejects(evaluate('orion.listTools()'), /Connect to your Orion workspace/);
  assert.equal(await evaluate('typeof orion.setMode'), 'undefined');
  assert.equal(await evaluate('typeof orion.pipeline.sample'), 'undefined');
  assert.equal(await evaluate('typeof orion.trainingDemo'), 'undefined');
  await enableTools();
  await waitFor('!document.querySelector("#run-now").disabled', 'connected review controls');

  await click('#run-now');
  await waitFor('orion.getState().then(s => s.receipts[0]?.status === "completed")', 'completed review');
  await waitFor('document.querySelector("#overview-runs").textContent.includes("Completed")', 'run receipt on Overview');
  const completed = await evaluate('orion.getState()');
  assert.ok(completed.items.some(item => item.category === 'sales' && item.status === 'open'));
  assert.ok(completed.items.some(item => item.category === 'accounting' && item.status === 'open'));
  assert.ok(completed.items.some(item => item.category === 'approvals' && item.status === 'open'));
  await capture('overview');

  await click('[data-view="queue"]');
  await waitFor('!document.querySelector("#view-queue").hidden', 'review queue');
  await capture('review-queue');
  const item = completed.items.find(entry => entry.status === 'open');
  await evaluate(`orion.resolveItem(${JSON.stringify(item.id)})`);
  await click('[data-view="settings"]');
  await waitFor('!document.querySelector("#view-settings").hidden', 'settings');
  await evaluate(`
    document.querySelector('#schedule-enabled').click();
    const timeField = document.querySelector('#schedule-time');
    timeField.value = '07:35';
    timeField.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#save-schedule').click();
  `);
  await waitFor('orion.getState().then(s => s.schedule.enabled && s.schedule.hour === 7 && s.schedule.minute === 35)', 'scheduled review');

  await new Promise(resolve => {
    contents.once('did-finish-load', resolve);
    contents.reload();
  });
  await waitFor('!document.querySelector("#run-now").disabled', 'reloaded desktop');
  const reloaded = await evaluate('orion.getState()');
  assert.equal(reloaded.schedule.enabled, true);
  assert.equal(reloaded.items.find(entry => entry.id === item.id).status, 'resolved');
  assert.equal(reloaded.receipts[0].id, completed.receipts[0].id);

  await click('[data-view="pipeline"]');
  await waitFor('!document.querySelector("#view-pipeline").hidden', 'pipeline navigation');
  await waitFor('!document.querySelector("#pipeline-import").disabled', 'pipeline controls');
  await click('#pipeline-import');
  await waitFor('orion.pipeline.snapshot().then(s => s.dataset?.count === 5)', 'pipeline sample');
  await click('#pipeline-run');
  await waitFor('!document.querySelector("#pipeline-approval").hidden', 'pipeline approval');
  await click('#pipeline-approve');
  await waitFor('orion.pipeline.snapshot().then(s => s.runs[0]?.report?.followUps.length === 3)', 'pipeline result');
  await capture('pipeline');

  await click('[data-view="systems"]');
  await waitFor('!document.querySelector("#systems-sample").disabled', 'systems navigation');
  await click('#systems-sample');
  await waitFor('orion.getSystems().then(s => s.samples.length === 1)', 'systems sample');
  assert.ok((await evaluate('orion.getSystems()')).samples[0].host.cpuCount > 0);
  await capture('systems');

  await click('[data-view="training"]');
  await waitFor('!document.querySelector("#view-training").hidden', 'WAM Studio navigation');
  await waitFor('!document.querySelector("#wam-import").disabled', 'WAM Studio controls');
  await click('#wam-import');
  await waitFor('!document.querySelector("#wam-train").disabled', 'training dataset selection');
  await click('#wam-train');
  await waitFor('!document.querySelector("#wam-results").hidden', 'WAM Studio checkpoint');
  const model = (await evaluate('orion.trainingState()')).artifact;
  assert.equal(model.metrics.validationRows, 27);
  assert.ok(model.metrics.validationMae < model.metrics.baselineMae);
  await evaluate(`
    document.querySelector('#wam-action').value = 'prioritize';
    document.querySelector('#wam-feature-0').value = '40';
    document.querySelector('#wam-feature-1').value = '8';
    document.querySelector('#wam-predict-form').requestSubmit();
  `);
  await waitFor('document.querySelector("#wam-prediction-values").textContent.includes("36")', 'WAM prediction');
  await capture('wam-studio');

  await click('[data-view="directory"]');
  await waitFor('document.querySelectorAll(".directory-card").length >= 15', 'standard workflows');
  assert.match(await evaluate('document.querySelector("#directory-results").textContent'), /MIT I-Corps internship/);
  assert.match(await evaluate('document.querySelector("#directory-results").textContent'), /Seal/);
  await assert.rejects(evaluate('orion.openDirectoryTool("https://example.com")'), /Choose a web workflow/);
  await evaluate(`
    document.querySelector('#directory-search').value = 'I-Corps';
    document.querySelector('#directory-search').dispatchEvent(new Event('input'));
  `);
  assert.equal(await evaluate('document.querySelectorAll(".directory-card").length'), 1);
  await capture('workflows');

  await click('[data-view="firms"]');
  await waitFor('!document.querySelector("#firm-files-name").disabled', 'firm library ready');
  await evaluate(`
    document.querySelector('#firm-files-name').value = 'First fixture firm';
    document.querySelector('#firm-files-create').requestSubmit();
  `);
  await waitFor('orion.firmFilesState().then(s => s.firms.length === 1 && Boolean(s.activeFirmId))', 'local firm creation');
  await evaluate('orion.firmFilesCreate("Second fixture firm")');
  const firms = await evaluate('orion.firmFilesState()');
  assert.equal(firms.firms.length, 2);
  await capture('firm-files');

  {
    const firmName = 'First fixture firm';
    const call = (method, payload) => evaluate(`orion.${method}(${JSON.stringify(payload)})`);
    const startDay = new Date(Date.now() - DAY);
    const startsAt = [startDay.getFullYear(), startDay.getMonth() + 1, startDay.getDate()]
      .map((value, index) => String(value).padStart(index ? 2 : 4, '0')).join('-');
    // Fixture time moves forward to fixed local hours so quiet hours never hold a nudge.
    const advanceTo = (days, hour) => {
      const today = new Date();
      internClockOffset = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour).getTime() - Date.now();
    };
    const roster = await call('internsAdd', {
      firmName, startsAt, name: 'Fixture Intern', repository: 'orion-fixture/demo', actor: 'fixture-intern',
      email: 'intern@example.com', discordId: '123456789012345678',
    });
    const internId = roster.interns[0].id;
    assert.equal((await call('internsMonitoring')).enabled, true, 'adding an intern starts the program');
    await call('internsLogInterview', { firmName, internId, occurredAt: startsAt, outcome: 'Test buyer', notes: 'Synthetic evidence', ask: 'trial' });
    await call('internsSaveSettings', { firmName, managerName: 'Fixture Owner', managerDiscordId: '223456789012345678', managerEmail: 'owner@example.com' });

    await click('[data-view="interns"]');
    await waitFor('!document.querySelector("#interns-firm").disabled', 'Interns firm selection');
    await evaluate(`
      const picker = document.querySelector('#interns-firm');
      picker.selectedIndex = [...picker.options].findIndex(option => option.textContent === 'First fixture firm');
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await waitFor('document.querySelector("#interns-profile-title").textContent.includes("Fixture Intern")', 'intern profile');
    await evaluate(`
      document.querySelector('#interns-discord-url').value = ${JSON.stringify('https://discord.com/api/webhooks/123456789012345678/' + 'f'.repeat(68))};
      document.querySelector('#interns-discord-form').requestSubmit();
    `);
    await waitFor('document.querySelector("#interns-discord-status").textContent.includes("Connected")', 'Discord connected');
    await waitFor('!document.querySelector("#interns-channel-test").disabled', 'test message control');
    await click('#interns-channel-test');
    await waitFor('document.querySelector("#interns-notice").textContent.includes("Test message posted to Discord")', 'test message');
    assert.ok(fixturePosts.some(post => /Orion is connected/.test(post.body.content)));

    await click('#interns-github-check');
    await waitFor('document.querySelector("#interns-count-total").textContent.includes("2 / 12")', 'GitHub interview import');
    assert.match(await evaluate('document.querySelector("#interns-interviews").textContent'), /GitHub issue #7/);
    await internsTick();
    const welcome = fixturePosts.find(post => /welcome to the First fixture firm internship/.test(post.body.content));
    assert.match(welcome.body.content, /^Hi <@123456789012345678>/);

    advanceTo(4, 12);
    await call('internsCheck', { firmName, internId });
    await internsTick();
    assert.ok(fixturePosts.some(post => /friendly nudge from Orion/.test(post.body.content)), 'the 72-hour nudge posts');
    advanceTo(8, 12);
    await call('internsCheck', { firmName, internId });
    await internsTick();
    const escalation = fixturePosts.find(post => /looping in/.test(post.body.content));
    assert.deepEqual(escalation.body.allowed_mentions.users, ['123456789012345678', '223456789012345678']);
    const needs = await call('internsNeeds');
    assert.equal(needs.items[0].kind, 'escalation');
    await waitFor('document.querySelector("#interns-needs").textContent.includes("Check in with Fixture Intern")', 'Needs you');
    await waitFor('document.querySelector("#interns-messages").textContent.includes("7-day check-in")', 'message log');
    assert.equal(await evaluate('document.querySelector("#interns-badge").textContent'), String(needs.total));
    await evaluate('document.querySelector("#view-interns").scrollIntoView()');
    await capture('interns');
    await evaluate('document.querySelector("#interns-onboarding-panel").scrollIntoView()');
    await capture('interns-detail');
    window.setSize(390, 760);
    await delay(200);
    assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, 'interns overflows at 390px');
    await evaluate('document.querySelector("#interns-needs-panel").scrollIntoView()');
    await capture('interns-390');
    window.setSize(1440, 900);
    await delay(200);

    await click('#interns-edit-toggle');
    await waitFor('!document.querySelector("#interns-edit").hidden', 'edit form');
    await evaluate(`
      document.querySelector('#interns-edit-slack').value = 'U0FIXTURE1';
      document.querySelector('#interns-edit').requestSubmit();
    `);
    await waitFor('document.querySelector("#interns-notice").textContent.includes("Intern saved")', 'intern edit');
    assert.equal((await call('internsState', firmName)).interns[0].slackId, 'U0FIXTURE1');
    await click('#interns-recap-copy');
    await waitFor('document.querySelector("#interns-notice").textContent.includes("Recap copied")', 'recap copy');
    await evaluate(`
      [...document.querySelectorAll('#interns-needs button')].find(button => button.textContent === 'Mark handled').click();
    `);
    await waitFor('!document.querySelector("#interns-needs").textContent.includes("Check in with Fixture Intern")', 'escalation handled');
    await evaluate(`
      [...document.querySelectorAll('#interns-needs button')].find(button => button.textContent === 'Dismiss').click();
    `);
    await waitFor('!document.querySelector("#interns-needs").textContent.includes("Finish onboarding")', 'onboarding dismissed');
    await click('#interns-monitor');
    await waitFor('document.querySelector("#interns-status-title").textContent === "Paused"', 'program paused');
    assert.equal((await call('internsMonitoring')).pausedByUser, true);
    await click('#interns-monitor');
    await waitFor('document.querySelector("#interns-status-title").textContent === "Orion is running the program"', 'program resumed');
    await evaluate(`
      const cc = document.querySelector('#interns-cc');
      cc.value = 'hr@example.com, chunk@example.com';
      cc.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#interns-settings').requestSubmit();
    `);
    await waitFor('document.querySelector("#interns-notice").textContent.includes("Program settings saved")', 'settings saved');
    assert.deepEqual((await call('internsState', firmName)).settings.ccEmails, ['hr@example.com', 'chunk@example.com']);
    await evaluate('document.querySelector("#interns-settings-panel").scrollIntoView()');
    await capture('interns-settings');
    if (socketPath) {
      const recap = await localCall(socketPath, 'internsRecap', { firmName, internId });
      assert.match(recap.markdown, /^# Fixture Intern: internship recap/);
      assert.match(recap.markdown, /Asks made: 1/);
    }
    await click('[data-view="overview"]');
    await waitFor('/^\\d+$/.test(document.querySelector("#overview-interns-count").textContent)', 'Overview interns count');
  }

  window.setSize(390, 760);
  await delay(200);
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
  for (const key of ['directory', 'firms', 'interns', 'pipeline', 'systems', 'training', 'overview']) {
    await click('[data-view="' + key + '"]');
    assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, key + ' overflows');
  }
  await capture('overview-390');
  await click('[data-view="tools"]');
  await waitFor('!document.querySelector("#view-tools").hidden', 'tools view');
  const tools = await evaluate('orion.listTools()');
  assert.deepEqual(tools.map(tool => tool.execution), ['read', 'confirm', 'workspace']);
  await waitFor('document.querySelectorAll(".tool-choice").length === 3', 'workspace catalog');
  await evaluate(`
    Array.from(document.querySelectorAll('.tool-choice')).find(button => button.textContent.includes('Get queue')).click();
    document.querySelector('#tool-input-0').value = '5';
    document.querySelector('#tool-run').click();
  `);
  await waitFor('document.querySelector("#tool-result-content").textContent.includes("fixture")', 'tool form result');
  assert.match(await evaluate('document.querySelector("#tool-result-content").textContent'), /"limit": 5/);
  const saved = await evaluate('orion.runTool("save_draft", {body: "Fixture draft"})');
  assert.equal(saved.result.args.body, 'Fixture draft');
  await assert.rejects(evaluate('orion.runTool("claim_approved_email", {})'), /workflow in Orion/);
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
  await capture('tools-390');
  window.setSize(1440, 900);
  await capture('tools');
  console.log('Orion desktop smoke passed.');
}
module.exports = {
  verify, fixtureClient, fixtureGithub, fixtureNow, fixtureDialogs,
  fixtureInterviews, fixtureSetup, fixtureSafeStorage, fixturePost, fixturePosts,
};
