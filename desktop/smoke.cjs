'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function verify(window) {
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
  await waitFor('!document.querySelector("#run-now").disabled', 'review controls');
  assert.equal((await evaluate('orion.getState()')).mode, 'demo');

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

  await evaluate('orion.setMode("connected")');
  const live = await evaluate('orion.getState()');
  assert.equal(live.connection.connected, false);
  assert.deepEqual(live.receipts, []);
  assert.deepEqual(live.items, []);
  assert.equal(live.schedule.enabled, false);
  await evaluate('orion.setMode("demo")');
  assert.equal((await evaluate('orion.getState()')).receipts[0].id, completed.receipts[0].id);

  window.setSize(390, 760);
  await delay(200);
  assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false);
  await capture('overview-390');
  console.log('Orion desktop smoke passed.');
}
module.exports = { verify };
