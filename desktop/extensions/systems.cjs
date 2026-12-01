'use strict';

const os = require('node:os');
const { execFile } = require('node:child_process');
const { statfs } = require('node:fs/promises');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const USB_SOURCE = 'macOS USB inventory';
const KATMAI_VENDOR_IDS = new Set(['2e8a', '2341']);
const KATMAI_USB_PROFILE = '2e8a:00c0';
const GIB = 1024 ** 3;

function usbId(value) {
  if (Number.isInteger(value) && value >= 0 && value <= 0xffff) {
    return value.toString(16).padStart(4, '0');
  }
  return typeof value === 'string'
    ? value.trim().match(/^(?:0x)?([\da-f]{4})(?:\s|$)/i)?.[1]?.toLowerCase() ?? null
    : null;
}

function usbName(value) {
  if (typeof value !== 'string') return 'USB device';
  return value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 100) || 'USB device';
}

function unobservedKatmai(detail, source = USB_SOURCE) {
  return { status: 'unknown', source, devices: [], detail };
}

function parseKatmaiUsbInventory(inventory) {
  if (!Array.isArray(inventory?.SPUSBDataType)) {
    return unobservedKatmai('The USB inventory response was incomplete.');
  }

  const devices = [];
  const queue = [...inventory.SPUSBDataType];
  while (queue.length > 0) {
    const node = queue.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node) ||
        (node._items !== undefined && !Array.isArray(node._items))) {
      return unobservedKatmai('The USB inventory response was incomplete.');
    }
    if (node._items) {
      for (const child of node._items) queue.push(child);
    }
    const vendorId = usbId(node.vendor_id);
    if (node.vendor_id !== undefined && vendorId === null) {
      return unobservedKatmai('The USB inventory response was incomplete.');
    }
    if (KATMAI_VENDOR_IDS.has(vendorId)) {
      devices.push({ name: usbName(node._name), vendorId, productId: usbId(node.product_id) });
    }
  }

  let status = 'disconnected';
  let detail = 'The host did not report a USB device matching the Katmai desktop vendor filters.';
  if (devices.length > 0) {
    const first = devices[0];
    // The stock Pico USB profile is shared by other equipment. Firmware identity requires a separate check.
    if (devices.length === 1 && `${first.vendorId}:${first.productId}` === KATMAI_USB_PROFILE) {
      status = 'present';
      detail = 'The host sees one device with the expected USB profile. Katmai firmware identity is unverified.';
    } else {
      status = 'ambiguous';
      detail = 'The USB inventory shows possible devices. Katmai firmware identity is unverified.';
    }
  }
  return { status, source: USB_SOURCE, devices, detail };
}

async function getKatmaiSnapshot() {
  if (process.platform !== 'darwin') {
    return unobservedKatmai('Passive USB inventory is available on macOS.', null);
  }
  try {
    const { stdout, stderr } = await execFileAsync('/usr/sbin/system_profiler', [
      'SPUSBDataType', '-json', '-detailLevel', 'mini',
    ], { timeout: 5000, maxBuffer: 1024 ** 2 });
    if (stderr.trim()) return unobservedKatmai('The host reported a USB inventory error.');
    return parseKatmaiUsbInventory(JSON.parse(stdout));
  } catch {
    return unobservedKatmai('The host did not return a readable USB inventory.');
  }
}

async function getDiskSnapshot(dataDir) {
  try {
    const filesystem = await statfs(dataDir, { bigint: true });
    const blockSize = filesystem.frsize > 0n ? filesystem.frsize : filesystem.bsize;
    const totalBytes = Number(filesystem.blocks * blockSize);
    const availableBytes = Number(filesystem.bavail * blockSize);
    if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) ||
        totalBytes <= 0 || availableBytes < 0 || availableBytes > totalBytes) return null;
    return { totalBytes, availableBytes, path: dataDir };
  } catch {
    return null;
  }
}

async function getSystemsSnapshot({ dataDir = os.homedir() } = {}) {
  const [disk, katmai] = await Promise.all([getDiskSnapshot(dataDir), getKatmaiSnapshot()]);
  const host = {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    cpuCount: os.availableParallelism(),
    loadAverage: os.platform() === 'win32' ? null : os.loadavg(),
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    disk,
  };
  const alerts = [];
  if (disk && (disk.availableBytes < 5 * GIB || disk.availableBytes / disk.totalBytes < 0.05)) {
    alerts.push({ level: 'warning', message: 'The workspace volume is low on available storage.' });
  }
  return { capturedAt: new Date().toISOString(), host, hardware: { katmai }, alerts };
}

module.exports = { getSystemsSnapshot, parseKatmaiUsbInventory };
