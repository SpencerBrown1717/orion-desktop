'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const { test } = require('node:test');
const { getSystemsSnapshot, parseKatmaiUsbInventory } = require('../desktop/extensions/systems.cjs');

const expectedProfile = {
  _name: 'Pico\u202e',
  vendor_id: '0x2e8a  (Raspberry Pi)',
  product_id: '0x00c0',
  serial_num: 'not-returned',
};

test('labels the expected USB profile as present without reporting firmware identity or serial data', () => {
  const result = parseKatmaiUsbInventory({
    SPUSBDataType: [{ _items: [{ _items: [expectedProfile] }] }],
  });
  assert.equal(result.status, 'present');
  assert.match(result.detail, /firmware identity is unverified/);
  assert.deepEqual(result.devices, [{ name: 'Pico', vendorId: '2e8a', productId: '00c0' }]);
});

test('reports vendor-only and multiple candidate observations as ambiguous', () => {
  const vendorOnly = { _name: 'Serial Device', vendor_id: 0x2341 };
  for (const candidates of [[vendorOnly], [vendorOnly, expectedProfile]]) {
    const result = parseKatmaiUsbInventory({ SPUSBDataType: [{ _items: candidates }] });
    assert.equal(result.status, 'ambiguous');
    assert.equal(result.devices.length, candidates.length);
  }
});

test('distinguishes missing candidates from malformed or incomplete evidence', () => {
  const noMatch = { SPUSBDataType: [{ _name: 'Other', vendor_id: '0x1234' }] };
  assert.equal(parseKatmaiUsbInventory(noMatch).status, 'disconnected');
  assert.equal(parseKatmaiUsbInventory({ SPUSBDataType: [] }).status, 'disconnected');
  assert.equal(parseKatmaiUsbInventory({}).status, 'unknown');
  const incomplete = { SPUSBDataType: [{ _items: {} }, expectedProfile] };
  assert.equal(parseKatmaiUsbInventory(incomplete).status, 'unknown');
  const unreadableId = { SPUSBDataType: [{ vendor_id: 'invalid' }] };
  assert.equal(parseKatmaiUsbInventory(unreadableId).status, 'unknown');
});

test('returns measured host capacity and an explicit status for USB inventory', async () => {
  const snapshot = await getSystemsSnapshot({ dataDir: os.tmpdir() });
  assert.ok(Number.isFinite(Date.parse(snapshot.capturedAt)));
  assert.equal(snapshot.host.platform, process.platform);
  assert.ok(snapshot.host.cpuCount > 0);
  assert.ok(snapshot.host.memory.totalBytes > 0);
  assert.ok(snapshot.host.memory.freeBytes >= 0);
  const { disk } = snapshot.host;
  assert.ok(disk.availableBytes >= 0 && disk.totalBytes >= disk.availableBytes);
  const expected = process.platform === 'darwin'
    ? ['present', 'ambiguous', 'disconnected', 'unknown']
    : ['unknown'];
  assert.ok(expected.includes(snapshot.hardware.katmai.status));
});
