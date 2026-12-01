'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrionClient } = require('../desktop/orion.cjs');
const { createWorkflow } = require('../desktop/workflow.cjs');

const ORIGIN = 'https://orionaiapp.com';
const DOWNLOAD = 'https://orionai.co/download/';
const RELEASE = 'https://github.com/SpencerBrown1717/orion-desktop/releases/latest';
const LABEL = 'com.orionaiapp.desktop.review';
const PAGES = {
  today: '/app',
  sales: '/app/outbound',
  accounting: '/app/accounting',
  people: '/app/hats/people',
  marketing: '/app/marketing',
  operations: '/app/activity',
  approvals: '/app/approvals',
  settings: '/app/settings',
};

function homeDir() {
  return process.env.ORION_CLI_HOME || path.join(os.homedir(), '.orion-ai');
}

function stateFile() {
  return path.join(homeDir(), 'state.json');
}

function secretFile() {
  return path.join(homeDir(), 'secret.json');
}

function ensureHome() {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(homeDir(), 0o700); } catch { /* Windows cannot apply this mode. */ }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(file, value) {
  ensureHome();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* The file is still outside the repo. */ }
}

function openExternal(url) {
  const target = new URL(url);
  if (target.origin !== ORIGIN) throw new Error('Refusing to open a non-Orion address.');
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', target.href] : [target.href];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.unref();
}

function createClient() {
  return createOrionClient({
    getSecret: () => readJson(secretFile()),
    setSecret: (value) => { writeJson(secretFile(), value); },
    deleteSecret: () => { fs.rmSync(secretFile(), { force: true }); },
    openExternal,
  });
}

function createApp() {
  const orion = createClient();
  return createWorkflow({
    load: () => readJson(stateFile()),
    save: (value) => writeJson(stateFile(), value),
    orion,
  });
}

function fail(error) {
  const message = error?.publicMessage || error?.message || 'Orion could not finish that command.';
  console.error(message);
  process.exitCode = 1;
}

function wantsJson(argv) {
  return argv.includes('--json');
}

function print(value, argv) {
  if (wantsJson(argv)) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  if (typeof value === 'string') console.log(value);
}

function heldLine(state) {
  const open = (state.items || []).filter((item) => item.status !== 'resolved');
  return {
    held: open.length,
    sends: false,
    charges: false,
    bookings: false,
    arrRecorded: false,
    note: 'Held for a person. This command does not send, charge, book, or record ARR.',
  };
}

function printReview(state, argv) {
  const held = heldLine(state);
  const receipt = state.receipts?.[0];
  if (wantsJson(argv)) {
    print({ ...state, automation: held, download: DOWNLOAD }, argv);
    return;
  }
  console.log(receipt?.message || 'Review finished.');
  console.log(`Mode: ${state.mode}. Open items: ${held.held}.`);
  for (const item of state.items || []) {
    if (item.status === 'resolved') continue;
    const page = PAGES[item.target] || '/app';
    console.log(`- [${item.category}] ${item.title}`);
    console.log(`  ${item.detail}`);
    console.log(`  ${ORIGIN}${page}`);
  }
  console.log(held.note);
}

async function productionHealth() {
  if (process.env.ORION_CLI_OFFLINE === '1') return { skipped: true };
  const response = await fetch(`${ORIGIN}/api/health`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
  const body = await response.json();
  return {
    reachable: response.ok && body?.ok === true,
    db: body?.db === true,
    commit: typeof body?.commit === 'string' ? body.commit : '',
    status: response.status,
  };
}

function parseClock(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value || '');
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function agentDir() {
  return process.env.ORION_LAUNCH_AGENTS_DIR
    || path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function agentPlist(hour, minute) {
  const node = process.execPath;
  const bin = path.resolve(__dirname, '..', 'bin', 'orion');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${bin}</string>
    <string>review</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${hour}</integer>
    <key>Minute</key><integer>${minute}</integer>
  </dict>
  <key>RunAtLoad</key><false/>
</dict></plist>
`;
}

function installAgent(hour, minute) {
  if (process.platform !== 'darwin') {
    return {
      installed: false,
      cron: `${minute} ${hour} * * * ${JSON.stringify(process.execPath)} ${JSON.stringify(path.resolve(__dirname, '..', 'bin', 'orion'))} review`,
    };
  }
  const dir = agentDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${LABEL}.plist`);
  fs.writeFileSync(file, agentPlist(hour, minute), { mode: 0o644 });
  if (process.env.ORION_CLI_OFFLINE === '1') return { installed: true, file, loaded: false };
  const domain = `gui/${process.getuid()}`;
  spawnSync('launchctl', ['bootout', domain, file], { stdio: 'ignore' });
  const loaded = spawnSync('launchctl', ['bootstrap', domain, file], { stdio: 'ignore' });
  return { installed: true, file, loaded: loaded.status === 0 };
}

function removeAgent() {
  if (process.platform !== 'darwin') return { removed: false };
  const file = path.join(agentDir(), `${LABEL}.plist`);
  if (process.env.ORION_CLI_OFFLINE !== '1') {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, file], { stdio: 'ignore' });
  }
  fs.rmSync(file, { force: true });
  return { removed: true, file };
}

function usage() {
  return `Orion AI desktop CLI

  orion status              Local review state and production health
  orion review              Run the current review (sample book until you connect)
  orion review --workspace  Run the signed-in Orion workspace
  orion queue               Show items still waiting for a person
  orion resolve <id>        Mark one desktop reminder reviewed
  orion connect             Sign in to Orion in your browser
  orion disconnect          Remove the saved workspace sign-in
  orion schedule --at HH:MM Turn on the daily review
  orion schedule --off      Turn the daily review off
  orion automate            Daily unattended review. External actions stay held
  orion automate --remove   Remove the daily agent
  orion open                Open the installed desktop app, or Orion on the web
  orion download            Print the production download address

Add --json for a machine-readable result.
Full automation prepares the queue on a schedule. It does not send, charge, book, or record ARR.
Download: ${DOWNLOAD}`;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const app = () => createApp();
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (command === 'download') {
    print({ download: DOWNLOAD, release: RELEASE, cli: `${RELEASE}/download/orion-cli.tar.gz` }, argv);
    if (!wantsJson(argv)) console.log(`${DOWNLOAD}\n${RELEASE}`);
    return;
  }
  if (command === 'status') {
    const state = await app().getState();
    let production = { skipped: true };
    try { production = await productionHealth(); } catch { production = { reachable: false }; }
    const body = { ...state, production, automation: heldLine(state), download: DOWNLOAD };
    if (wantsJson(argv)) print(body, argv);
    else {
      console.log(`Mode: ${state.mode}. Connected: ${state.connection?.connected === true}.`);
      console.log(`Open items: ${body.automation.held}. Last run: ${state.lastRunAt || 'never'}.`);
      if (production.skipped) console.log('Production check skipped.');
      else if (production.reachable) console.log(`Production ${ORIGIN} is up at ${production.commit || 'unknown commit'}.`);
      else console.log(`Production ${ORIGIN} did not answer a health check.`);
    }
    if (rest.includes('--require-prod') && production.reachable !== true) process.exitCode = 1;
    return;
  }
  if (command === 'review') {
    const workflow = app();
    if (rest.includes('--workspace')) await workflow.setMode('connected');
    const state = await workflow.runNow();
    printReview(state, argv);
    return;
  }
  if (command === 'queue') {
    const state = await app().getState();
    printReview(state, argv);
    return;
  }
  if (command === 'resolve') {
    const id = rest.find((part) => !part.startsWith('--'));
    if (!id) throw Object.assign(new Error('Name the review item to resolve.'), { publicMessage: 'Usage: orion resolve <id>' });
    printReview(await app().resolveItem(id), argv);
    return;
  }
  if (command === 'connect') {
    const state = await app().connect();
    print(wantsJson(argv) ? state : `Connected. Mode: ${state.mode}.`, argv);
    return;
  }
  if (command === 'disconnect') {
    const state = await app().disconnect();
    print(wantsJson(argv) ? state : 'Disconnected. The workspace queue on this computer was cleared.', argv);
    return;
  }
  if (command === 'schedule') {
    const workflow = app();
    const current = await workflow.getState();
    if (rest.includes('--off')) {
      const state = await workflow.setSchedule({ enabled: false, hour: current.schedule.hour, minute: current.schedule.minute });
      print(wantsJson(argv) ? state : 'Daily review is off.', argv);
      return;
    }
    const at = rest.includes('--at') ? rest[rest.indexOf('--at') + 1] : null;
    const clock = parseClock(at || `${String(current.schedule.hour).padStart(2, '0')}:${String(current.schedule.minute).padStart(2, '0')}`);
    if (!clock) throw Object.assign(new Error('bad clock'), { publicMessage: 'Usage: orion schedule --at HH:MM' });
    const state = await workflow.setSchedule({ enabled: true, ...clock });
    print(wantsJson(argv) ? state : `Daily review is on at ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}.`, argv);
    return;
  }
  if (command === 'automate') {
    if (rest.includes('--remove')) {
      const workflow = app();
      const current = await workflow.getState();
      const state = await workflow.setSchedule({ enabled: false, hour: current.schedule.hour, minute: current.schedule.minute });
      const agent = removeAgent();
      const body = { ...state, agent, automation: heldLine(state) };
      if (wantsJson(argv)) print(body, argv);
      else console.log('Daily unattended review is removed. Queued items were kept.');
      return;
    }
    const at = rest.includes('--at') ? rest[rest.indexOf('--at') + 1] : '09:00';
    const clock = parseClock(at);
    if (!clock) throw Object.assign(new Error('bad clock'), { publicMessage: 'Usage: orion automate --at HH:MM' });
    const workflow = app();
    if (rest.includes('--workspace') || rest.includes('--full')) await workflow.setMode('connected');
    await workflow.setSchedule({ enabled: true, ...clock });
    const state = await workflow.runNow();
    const agent = installAgent(clock.hour, clock.minute);
    const body = { ...state, agent, automation: heldLine(state) };
    if (wantsJson(argv)) print(body, argv);
    else {
      printReview(state, argv);
      if (agent.installed) console.log(`Daily run installed at ${at}. ${agent.loaded ? 'The Mac will run it while you are signed in.' : `Plist: ${agent.file}`}`);
      else console.log(`Add this cron line for the daily run:\n${agent.cron}`);
      if (state.mode !== 'connected') console.log('This daily run uses the sample book until you run: orion connect');
    }
    return;
  }
  if (command === 'open') {
    if (process.platform === 'darwin') {
      for (const root of [path.join(os.homedir(), 'Applications'), '/Applications']) {
        const appPath = path.join(root, 'Orion AI Desktop.app');
        if (fs.existsSync(path.join(appPath, 'Contents', 'Info.plist'))) {
          spawn('open', ['-a', appPath], { stdio: 'ignore', detached: true }).unref();
          console.log(appPath);
          return;
        }
      }
    }
    openExternal(`${ORIGIN}/signin`);
    console.log(`${ORIGIN}/signin`);
    return;
  }
  throw Object.assign(new Error('unknown'), { publicMessage: `Unknown command: ${command}\n\n${usage()}` });
}

module.exports = { main, heldLine, fail };
