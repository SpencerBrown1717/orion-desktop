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

async function verify(window, enableTools, socketPath) {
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

  if (socketPath) {
    const firmName = 'First fixture firm';
    const startsAt = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    const roster = await localCall(socketPath, 'internsAdd', {
      firmName, startsAt, name: 'Fixture Intern', repository: 'orion-fixture/demo', actor: 'fixture-intern',
    });
    const internId = roster.interns[0].id;
    await localCall(socketPath, 'internsLogInterview', {
      firmName, internId, occurredAt: startsAt, outcome: 'Test buyer', notes: 'Synthetic evidence',
    });
    const observed = await localCall(socketPath, 'internsCheck', { firmName, internId });
    assert.equal(observed.status, 'observed');
    internClockOffset += 4 * DAY;
    await localCall(socketPath, 'internsCheck', { firmName, internId });
    const checked = await localCall(socketPath, 'internsState', { firmName });
    assert.equal(checked.reminders.length, 1);
    await click('[data-view="interns"]');
    await waitFor('!document.querySelector("#interns-firm").disabled', 'Interns firm selection');
    await evaluate(`
      const picker = document.querySelector('#interns-firm');
      picker.selectedIndex = [...picker.options].findIndex(option => option.textContent === 'First fixture firm');
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await waitFor('document.querySelector("#interns-count-total").textContent.includes("1 / 12")', 'interview logged through CLI visible in desktop');
    assert.match(await evaluate('document.querySelector("#interns-profile-title").textContent'), /Fixture Intern/);
    await capture('interns');
    await localCall(socketPath, 'internsHandle', { firmName, reminderId: checked.reminders[0].id });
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
module.exports = { verify, fixtureClient, fixtureGithub, fixtureNow, fixtureDialogs };
