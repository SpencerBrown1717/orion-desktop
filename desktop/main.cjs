'use strict';

const {
  app, BrowserWindow, Notification, clipboard, dialog, ipcMain, nativeTheme, powerMonitor, protocol,
  safeStorage, session, shell,
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalControl } = require('./local-control.cjs');
const { createInternRuntime } = require('./extensions/intern-runtime.cjs');
const { observeGithubPush, observeGithubInterviews, githubSetup } = require('./extensions/intern-github.cjs');
const { createChannelStore, postWebhook } = require('./extensions/intern-channels.cjs');
const { openStorage, replaceFile } = require('./storage.cjs');
const { createOrionClient } = require('./orion.cjs');
const { createToolbox } = require('./toolbox.cjs');
const { createWorkflow } = require('./workflow.cjs');
const { createPipelineExtension } = require('./extensions/pipeline-main.cjs');
const { createSystemsMonitor } = require('./extensions/systems-main.cjs');
const { createTraining } = require('./extensions/training-main.cjs');

const { createFirmFiles } = require('./extensions/firm-files.cjs');
const { listDirectory, directoryPath } = require('./extensions/directory.cjs');

const HOME = 'orion-app://desktop/index.html';
const ORION = 'https://orionaiapp.com';
const assets = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/tools.js', 'text/javascript; charset=utf-8'],
  ['/renderer.js', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'text/css; charset=utf-8'],
  ['/extensions/interns-ui.js', 'text/javascript; charset=utf-8'],
  ['/extensions/interns.css', 'text/css; charset=utf-8'],
  ['/extensions/pipeline-ui.js', 'text/javascript; charset=utf-8'],
  ['/extensions/systems-ui.js', 'text/javascript; charset=utf-8'],
  ['/extensions/training-ui.js', 'text/javascript; charset=utf-8'],
  ['/extensions/training.css', 'text/css; charset=utf-8'],
  ['/extensions/firm-files.css', 'text/css; charset=utf-8'],
  ['/extensions/firm-files-ui.js', 'text/javascript; charset=utf-8'],
  ['/extensions/directory.css', 'text/css; charset=utf-8'],
  ['/extensions/directory-ui.js', 'text/javascript; charset=utf-8'],
  ['/assets/orion-mark.png', 'image/png'],
  ['/assets/icon-512.png', 'image/png'],
]);
const pages = new Map(Object.entries({
  today: '/app',
  sales: '/app/outbound',
  customers: '/app/people',
  calls: '/app/calls',
  raise: '/app/raise',
  accounting: '/app/accounting',
  people: '/app/hats/people',
  'people-work': '/app/hats/people/work',
  marketing: '/app/marketing',
  newsletter: '/app/marketing/newsletter',
  legal: '/app/legal',
  plan: '/app/plan',
  shifts: '/app/shifts',
  improve: '/app/improve',
  integrations: '/app/integrations',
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
let toolbox;
let toolContext;
let pipeline;
let interns;
let localControl;
let firmFiles;
let systems;
let training;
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
  const context = state.mode + ':' + state.connection.connected + ':' + (state.connection.label ?? '');
  if (context !== toolContext) toolbox?.invalidate();
  toolContext = context;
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

async function confirmTool(tool, args, { signal } = {}) {
  const parent = await showWindow();
  if (signal?.aborted) return false;
  const input = JSON.stringify(args, null, 2);
  const summary = input.length <= 1_500 ? input : 'Review the full arguments in the tool form.';
  const title = tool.title || tool.name.replaceAll('_', ' ');
  const isCall = tool.name === 'run_next_call';
  const confirmation = await dialog.showMessageBox(parent, {
    title: 'Run Orion tool',
    message: 'Run ' + title + '?',
    detail: (isCall ? 'Orion checks for the owner’s approval before placing a call.' : 'This changes your Orion workspace.') + '\n\n' + summary,
    buttons: ['Cancel', 'Run tool'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    type: 'question',
    signal,
  });
  return confirmation.response === 1;
}

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function mailtoUrl({ to, cc, subject, body }) {
  const address = value => encodeURIComponent(value).replace(/%40/g, '@');
  const query = [
    ...(cc.length ? ['cc=' + cc.map(address).join(',')] : []),
    'subject=' + encodeURIComponent(subject),
    'body=' + encodeURIComponent(body.replace(/\r?\n/g, '\r\n')),
  ];
  return 'mailto:' + address(to) + '?' + query.join('&');
}

async function openEmailDraft(input) {
  const draft = interns.emailDraft(input);
  if (!smoke) await shell.openExternal(mailtoUrl(draft));
  return { opened: !smoke, to: draft.to, cc: draft.cc, subject: draft.subject };
}

async function openIssue(input) {
  const state = interns.handlers.internsState(input?.firmName);
  const interview = state.interns.find(({ id }) => id === input?.internId)?.interviews
    .find(({ id }) => id === input?.interviewId);
  const url = interview?.url;
  if (typeof url !== 'string' || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/.test(url)) {
    throw publicError('This interview has no GitHub issue to open.');
  }
  if (!smoke) await shell.openExternal(url);
  return { opened: !smoke };
}

function copyRecap(input) {
  const { markdown } = interns.recap(input);
  if (!smoke) clipboard.writeText(markdown);
  return { copied: true, characters: markdown.length };
}

async function saveRecap(input) {
  const { fileName, markdown } = interns.recap(input);
  if (smoke) return { saved: false, fileName };
  const result = await dialog.showSaveDialog(await showWindow(), {
    title: 'Save internship recap',
    defaultPath: path.join(app.getPath('documents'), fileName),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return { saved: false };
  fs.writeFileSync(result.filePath, markdown, { mode: 0o600 });
  return { saved: true, fileName: path.basename(result.filePath) };
}

function loginItemState() {
  if (process.platform === 'linux' || smoke) return { supported: process.platform !== 'linux', enabled: false };
  const settings = app.getLoginItemSettings();
  return { supported: true, enabled: settings.openAtLogin === true, status: settings.status ?? null };
}

function setLoginItem(enabled) {
  if (typeof enabled !== 'boolean') throw publicError('Choose whether Orion opens at login.');
  if (process.platform === 'linux') throw publicError('Open at login is available on macOS and Windows.');
  if (smoke) return { supported: true, enabled };
  app.setLoginItemSettings({ openAtLogin: enabled, ...(process.platform === 'win32' ? { args: ['--hidden'] } : {}) });
  return loginItemState();
}

function openedAtLogin() {
  if (smoke) return false;
  if (process.platform === 'darwin') return app.getLoginItemSettings().wasOpenedAtLogin === true;
  return process.argv.includes('--hidden');
}

function controlHandlers() {
  function withFirm(params) {
    const available = interns.handlers.internsFirms();
    const firmName = params.firmName || available.activeFirmName || (available.firms.length === 1 ? available.firms[0].name : '');
    if (!firmName) {
      throw Object.assign(new Error('Specify --firm NAME.'), { publicMessage: 'Specify --firm NAME.' });
    }
    return { ...params, firmName };
  }
  const scoped = name => params => interns.handlers[name](withFirm(params));
  return {
    internsFirms: () => interns.handlers.internsFirms(),
    internsState: params => interns.handlers.internsState(withFirm(params).firmName),
    internsCreateFirm: params => {
      if (!params.firmName) throw publicError('Specify --firm NAME.');
      return interns.handlers.internsCreateFirm(params);
    },
    ...Object.fromEntries([
      'internsAdd', 'internsEdit', 'internsEnd', 'internsRemove', 'internsOnboard', 'internsLogInterview',
      'internsUpdateInterview', 'internsRemoveInterview', 'internsCheck', 'internsHandle', 'internsSaveSettings',
      'internsDismiss', 'internsSetChannel', 'internsTestChannel',
    ].map(name => [name, scoped(name)])),
    internsChannels: params => interns.handlers.internsChannels(withFirm(params).firmName),
    internsNeeds: () => interns.handlers.internsNeeds(),
    internsSummary: () => interns.handlers.internsSummary(),
    internsGithubSetup: () => interns.handlers.internsGithubSetup(),
    internsRecap: params => interns.recap(withFirm(params)),
    internsEmailDraft: params => interns.emailDraft(withFirm(params)),
    internsMonitoring: () => interns.handlers.internsMonitoring(),
    internsSetMonitoring: ({ enabled }) => interns.handlers.internsSetMonitoring(enabled),
    async status() {
      const { mode, connection, schedule, running, lastRunAt } = await workflow.getState();
      return { mode, connection, schedule, running, lastRunAt };
    },
    review: () => workflow.runNow(),
    queue: async () => (await workflow.getState()).items,
    history: async () => (await workflow.getState()).receipts,
    async schedule({ enabled, hour, minute }) {
      const state = await workflow.getState();
      return workflow.setSchedule({
        enabled,
        hour: enabled === false ? state.schedule.hour : hour,
        minute: enabled === false ? state.schedule.minute : minute,
      });
    },
    resolve: ({ id }) => workflow.resolveItem(id),
    tools: () => toolbox.listTools(),
    async call({ name, args }, context) {
      await toolbox.listTools();
      return toolbox.runTool(name, args, context);
    },
  };
}

function registerHandlers(storage) {
  const { trainingDemo: _trainingDemo, ...trainingHandlers } = training.handlers;
  const handlers = {
    getState: () => workflow.getState(),
    runNow: () => workflow.runNow(),
    setSchedule: schedule => workflow.setSchedule(schedule),
    connect: async () => {
      await storage.requireEncryption();
      return workflow.connect();
    },
    disconnect: () => workflow.disconnect(),
    openWorkspace,
    resolveItem: id => workflow.resolveItem(id),
    ...pipeline.handlers,
    ...firmFiles.handlers,
    ...interns.handlers,
    internsOpenEmail: openEmailDraft,
    internsOpenIssue: openIssue,
    internsCopyRecap: copyRecap,
    internsSaveRecap: saveRecap,
    internsLoginItem: loginItemState,
    internsSetLoginItem: setLoginItem,
    getSystems: systems.getState,
    sampleSystems: systems.sampleNow,
    setSystemsMonitoring: systems.setMonitoring,
    ...trainingHandlers,
    listTools: () => toolbox.listTools(),
    runTool: request => toolbox.runTool(request?.name, request?.args),
    getDirectory: listDirectory,
    async openDirectoryTool(id) {
      const route = directoryPath(id);
      if (!route) throw new Error('Unknown workflow');
      if (!smoke) await shell.openExternal(ORION + route);
    },
  };
  const errors = {
    getState: 'The local review state is unavailable.',
    runNow: 'The review could not run. Check the workspace connection and try again.',
    setSchedule: 'The schedule could not be saved.',
    connect: 'Orion sign-in did not finish. Try connecting again.',
    disconnect: 'The Orion connection could not be removed.',
    openWorkspace: 'The workspace could not be opened in your browser.',
    resolveItem: 'The review item could not be updated.',
    ...pipeline.errors,
    ...firmFiles.errors,
    ...interns.errors,
    internsOpenEmail: 'The email draft could not be opened.',
    internsOpenIssue: 'The GitHub issue could not be opened.',
    internsCopyRecap: 'The recap could not be copied.',
    internsSaveRecap: 'The recap could not be saved.',
    internsLoginItem: 'The login setting is unavailable.',
    internsSetLoginItem: 'The login setting could not be saved.',
    getSystems: 'System snapshots are unavailable.',
    sampleSystems: 'The system snapshot could not be recorded.',
    setSystemsMonitoring: 'The monitoring policy could not be saved.',
    ...training.errors,
    listTools: 'The Orion workspace tool catalog could not be loaded.',
    runTool: 'Orion did not confirm the tool result. Check workspace activity before trying again.',
    getDirectory: 'The tool directory is unavailable.',
    openDirectoryTool: 'Choose a web workflow from the directory.',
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
  void interns.tick().catch(() => console.error('The scheduled intern check could not finish.'));
  void systems.tick().catch(() => console.error('Orion could not record a system snapshot.'));
  try {
    pipeline.tick();
  } catch {
    console.error('Orion could not persist a scheduled pipeline review.');
  }
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { if (workflow) void showWindow(); });
  app.on('activate', () => { if (workflow) void showWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !smoke) app.quit(); });
  app.on('will-quit', () => {
    clearInterval(timer);
    training?.dispose();
    void localControl?.close();
    interns?.dispose();
    if (smokeDirectory) {
      try {
        fs.rmSync(smokeDirectory, { recursive: true, force: true });
      } catch (error) {
        // A Chromium process may still hold its test profile open on Windows.
        if (process.platform !== 'win32' || !['EBUSY', 'EPERM'].includes(error.code)) throw error;
      }
    }
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    protocol.handle('orion-app', serveAssets);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const storage = openStorage(app.getPath('userData'), safeStorage);
    const verification = smoke ? require('./smoke.cjs') : null;
    const client = verification ? verification.fixtureClient() : createOrionClient({ ...storage, openExternal: openOrionSignIn });
    workflow = createWorkflow({
      load: storage.load,
      save: storage.save,
      orion: client,
      onUpdate: updateDesktop,
    });
    const directory = app.getPath('userData');
    const getWindow = () => window;
    firmFiles = createFirmFiles({ directory: path.join(directory, 'firm-files'), getWindow, dialog, smoke });
    const fileDialogs = smoke ? verification.fixtureDialogs(directory) : dialog;
    pipeline = createPipelineExtension({ dataDir: path.join(directory, 'pipeline'), getWindow, dialog: fileDialogs });
    systems = createSystemsMonitor({
      directory, replaceFile,
      onUpdate: state => window?.webContents.send('orion:systems-update', state),
    });
    training = createTraining({ directory: path.join(directory, 'training'), getWindow, dialog: fileDialogs, allowSample: false });
    toolbox = createToolbox({
      client,
      currentState: () => workflow.getState(),
      confirm: verification ? async () => true : confirmTool,
    });
    const internDirectory = path.join(directory, 'interns');
    fs.mkdirSync(internDirectory, { recursive: true, mode: 0o700 });
    interns = createInternRuntime({
      directory: internDirectory,
      localFirms: firmFiles.handlers.firmFilesState,
      observeGithubPush: smoke ? verification.fixtureGithub : observeGithubPush,
      observeGithubInterviews: smoke ? verification.fixtureInterviews : observeGithubInterviews,
      githubSetup: smoke ? verification.fixtureSetup : githubSetup,
      channelStore: createChannelStore({
        filename: path.join(internDirectory, 'channels.credential'),
        safeStorage: smoke ? verification.fixtureSafeStorage() : safeStorage,
        platform: smoke ? 'verification' : process.platform,
      }),
      postWebhook: smoke ? verification.fixturePost : postWebhook,
      now: smoke ? verification.fixtureNow : Date.now,
      onUpdate: () => window?.webContents.send('orion:interns-update'),
      notify({ title, body }) {
        if (smoke || !Notification.isSupported()) return;
        const notification = new Notification({ title, body });
        notification.on('click', () => { void showWindow(); });
        notification.show();
      },
    });
    registerHandlers(storage);
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const controlDir = smoke ? path.join(fs.realpathSync(directory), 'control')
        : path.join(os.homedir(), '.orion-ai', 'control');
      try {
        localControl = await startLocalControl({ directory: controlDir, handlers: controlHandlers() });
      } catch (error) {
        if (smoke) throw error;
        console.error('Orion AI could not start local CLI control.');
      }
    }
    if (smoke) {
      const ready = await showWindow();
      await verification.verify(ready, () => workflow.connect(), localControl?.socketPath, { internsTick: () => interns.tick() });
      app.quit();
      return;
    }
    // Opened at login, Orion runs the intern program in the background until the manager opens it.
    if (!openedAtLogin()) await showWindow();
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
