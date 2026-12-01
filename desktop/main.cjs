'use strict';

const {
  app, BrowserWindow, Notification, dialog, ipcMain, nativeTheme, powerMonitor, protocol,
  safeStorage, session, shell,
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStorage } = require('./storage.cjs');
const { createOrionClient } = require('./orion.cjs');
const { createWorkflow } = require('./workflow.cjs');

const HOME = 'orion-app://desktop/index.html';
const ORION = 'https://orionaiapp.com';
const assets = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/renderer.js', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'text/css; charset=utf-8'],
  ['/assets/orion-mark.png', 'image/png'],
  ['/assets/icon-512.png', 'image/png'],
]);
const pages = new Map(Object.entries({
  today: '/app',
  sales: '/app/outbound',
  accounting: '/app/accounting',
  people: '/app/hats/people',
  marketing: '/app/marketing',
  operations: '/app/activity',
  approvals: '/app/approvals',
  settings: '/app/settings',
}));
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
  "connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const smoke = process.argv.includes('--smoke-test');
const displayName = 'Orion AI Desktop';
let window;
let workflow;
let timer;
let lastNotifiedReceipt;
let smokeDirectory;

app.setName(displayName);
protocol.registerSchemesAsPrivileged([
  { scheme: 'orion-app', privileges: { standard: true, secure: true } },
]);
if (smoke) {
  smokeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-smoke-'));
  app.setPath('userData', smokeDirectory);
} else {
  app.setPath('userData', path.join(app.getPath('appData'), displayName));
}

function serveAssets(request) {
  const url = new URL(request.url);
  const type = assets.get(url.pathname);
  if (request.method !== 'GET' || url.host !== 'desktop' || !type) {
    return new Response('Missing', { status: 404 });
  }
  const filename = path.join(__dirname, url.pathname.slice(1));
  const headers = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' };
  if (url.pathname === '/index.html') headers['Content-Security-Policy'] = csp;
  return new Response(fs.readFileSync(filename), { headers });
}

async function showWindow() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    if (!smoke) window.show();
    window.focus();
    return window;
  }
  window = new BrowserWindow({
    title: displayName,
    width: 1280,
    height: 840,
    minWidth: 390,
    minHeight: 560,
    backgroundColor: '#0b0d12',
    show: false,
    icon: path.join(__dirname, 'assets/icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-frame-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('closed', () => { window = undefined; });
  await window.loadURL(HOME);
  if (!smoke) window.show();
  return window;
}

function updateDesktop(state) {
  window?.webContents.send('orion:update', state);
  const receipt = state.receipts?.[0];
  if (smoke || state.running || !receipt || receipt.id === lastNotifiedReceipt
    || receipt.trigger !== 'scheduled' || Date.now() - Date.parse(receipt.finishedAt) > 60_000) return;
  lastNotifiedReceipt = receipt.id;
  if (receipt.mode !== 'connected' || (window?.isVisible() && !window.isMinimized()) || !Notification.isSupported()) return;
  const notification = new Notification({
    title: displayName,
    body: receipt.status === 'completed' ? 'Your scheduled review is ready.' : 'A scheduled review needs attention.',
    silent: true,
  });
  notification.on('click', () => { void showWindow(); });
  notification.show();
}

function openOrionSignIn(value) {
  const url = new URL(value);
  if (smoke || url.origin !== ORION || url.pathname !== '/api/oauth/authorize' || url.username || url.password) {
    throw new Error('Invalid Orion authorization URL');
  }
  return shell.openExternal(url.href);
}

async function openWorkspace(target) {
  const page = pages.get(target);
  if (!page) {
    const error = new Error('Unknown workspace view.');
    error.publicMessage = 'Choose a workspace view in Orion.';
    throw error;
  }
  if (!smoke) await shell.openExternal(ORION + page);
}

function registerHandlers(storage) {
  const handlers = {
    getState: () => workflow.getState(),
    runNow: () => workflow.runNow(),
    setSchedule: schedule => workflow.setSchedule(schedule),
    setMode: mode => workflow.setMode(mode),
    connect: async () => {
      await storage.requireEncryption();
      return workflow.connect();
    },
    disconnect: () => workflow.disconnect(),
    openWorkspace,
    resolveItem: id => workflow.resolveItem(id),
  };
  const errors = {
    getState: 'The local review state is unavailable.',
    runNow: 'The review could not run. Check the workspace connection and try again.',
    setSchedule: 'The schedule could not be saved.',
    setMode: 'The mode could not be changed.',
    connect: 'Orion sign-in did not finish. Try connecting again.',
    disconnect: 'The Orion connection could not be removed.',
    openWorkspace: 'The workspace could not be opened in your browser.',
    resolveItem: 'The review item could not be updated.',
  };
  for (const [method, action] of Object.entries(handlers)) {
    ipcMain.handle('orion:' + method, async (event, payload) => {
      const frame = event.senderFrame;
      if (!window || event.sender !== window.webContents || !frame || frame.parent || frame.url !== HOME) {
        return { ok: false, message: 'This operation is only available in Orion AI Desktop.' };
      }
      if (smoke && ['connect', 'disconnect'].includes(method)) {
        return { ok: false, message: 'Live sign-in is disabled in verification mode.' };
      }
      try {
        return { ok: true, value: await action(payload) };
      } catch (error) {
        return { ok: false, message: error?.publicMessage ?? errors[method] };
      }
    });
  }
}

function tick() {
  // Errors reported by the workflow stay in the run receipts. An I/O error
  // here must not terminate the scheduler or expose a private path.
  void workflow.tick().catch(() => console.error('Orion could not persist a scheduled review.'));
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { if (workflow) void showWindow(); });
  app.on('activate', () => { if (workflow) void showWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !smoke) app.quit(); });
  app.on('will-quit', () => {
    clearInterval(timer);
    if (smokeDirectory) fs.rmSync(smokeDirectory, { recursive: true, force: true });
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    protocol.handle('orion-app', serveAssets);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const storage = openStorage(app.getPath('userData'), safeStorage);
    workflow = createWorkflow({
      load: storage.load,
      save: storage.save,
      orion: createOrionClient({ ...storage, openExternal: openOrionSignIn }),
      onUpdate: updateDesktop,
    });
    registerHandlers(storage);
    const ready = await showWindow();
    if (smoke) {
      await require('./smoke.cjs').verify(ready);
      app.quit();
      return;
    }
    timer = setInterval(tick, 30_000);
    powerMonitor.on('resume', tick);
    tick();
  }).catch(error => {
    if (smoke) console.error(error);
    else dialog.showErrorBox(displayName, 'Orion AI Desktop could not open its local workspace.');
    app.exit(1);
  });
} else {
  app.quit();
}
