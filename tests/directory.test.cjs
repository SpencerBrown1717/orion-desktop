const test = require('node:test');
const assert = require('node:assert/strict');
const { listDirectory, directoryPath } = require('../desktop/extensions/directory.cjs');

test('every Workflows entry has a unique id and web routes stay on Orion', () => {
  const entries = listDirectory();
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
  for (const entry of entries.filter(item => item.opensWeb)) {
    const route = directoryPath(entry.id);
    assert.match(route, /^\/[^/]/, `${entry.id} must be a path on orionaiapp.com`);
    assert.equal(new URL('https://orionaiapp.com' + route).host, 'orionaiapp.com');
  }
});

test('Accounting and its quarterly tax view open in Orion web', () => {
  assert.equal(directoryPath('accounting'), '/app/accounting');
  assert.equal(directoryPath('accounting-taxes'), '/app/accounting/statements?kind=year#taxes');
  assert.equal(listDirectory().find(entry => entry.id === 'accounting-taxes').category, 'Operations');
});
