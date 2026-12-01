'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createOrionClient } = require('../desktop/orion.cjs');
const { internCommand } = require('./interns.cjs');
const { createWorkflow } = require('../desktop/workflow.cjs');

const ORIGIN = 'https://orionaiapp.com';
const DOWNLOAD = 'https://orionai.co/download/';
const RELEASE = 'https://github.com/SpencerBrown1717/orion-desktop/releases/latest';
const LABEL = 'com.orionaiapp.desktop.review';
const DESKTOP_MAX_ARGS = 4_100_000;
const DESKTOP_MAX_REPLY = 4_200_000;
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
  if (!state.connection?.connected) console.log('Connect your Orion workspace with orion connect.');
  if (receipt) console.log(receipt.message);
  else if (state.connection?.connected) console.log('No workspace review has run yet.');
  console.log(`Open items: ${held.held}.`);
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

const desktopUsage = `  orion desktop status          Read the running app’s status
  orion desktop review          Run a review in the app
  orion desktop queue           Read the app’s review queue
  orion desktop history         Read the app’s run receipts
  orion desktop schedule --at HH:MM|--off
  orion desktop resolve <id>    Mark an app review item reviewed
  orion desktop tools           List tools in the connected workspace
  orion desktop call <tool> [--args <JSON>|--args-file <path>|--stdin]

Desktop commands return JSON. The running app handles sign-in, tool policy and confirmations.`;

async function readDesktopInput(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > DESKTOP_MAX_ARGS) throw new Error('Tool arguments must be at most 4.1 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function desktopParameters(command, options) {
  if (['status', 'review', 'queue', 'history', 'tools'].includes(command) && !options.length) return {};
  const [first, second, third, ...extra] = options;
  if (command === 'schedule') {
    if (first === '--off' && options.length === 1) return { enabled: false };
    const clock = first === '--at' && options.length === 2 ? parseClock(second) : null;
    if (clock) return { enabled: true, ...clock };
  }
  if (command === 'resolve' && options.length === 1 && first && !first.startsWith('-')) return { id: first };
  if (command !== 'call' || !/^[A-Za-z0-9_.-]{1,128}$/.test(first || '') || first.startsWith('-')) {
    throw new Error('Run orion desktop --help for the desktop commands.');
  }
  let input;
  if (second === undefined) {
    input = '{}';
  } else if (second === '--args' && third !== undefined && !extra.length) {
    input = third;
  } else if (second === '--args-file' && third && !extra.length) {
    try {
      input = await readDesktopInput(fs.createReadStream(third));
    } catch (error) {
      if (error?.code) throw new Error('Could not read the tool arguments file.');
      throw error;
    }
  } else if (second === '--stdin' && third === undefined) {
    if (process.stdin.isTTY) throw new Error('Pipe a JSON object when using --stdin.');
    input = await readDesktopInput(process.stdin);
  } else {
    throw new Error('Use one of --args <JSON>, --args-file <path>, or --stdin.');
  }
  if (Buffer.byteLength(input) > DESKTOP_MAX_ARGS) throw new Error('Tool arguments must be at most 4.1 MB.');
  let args;
  try { args = JSON.parse(input); }
  catch { throw new Error('Tool arguments must be valid JSON.'); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
  return { name: first, args };
}

function desktopSocket() {
  const unavailable = 'Open Orion AI and try again.';
  const directory = path.join(homeDir(), 'control');
  const socketPath = path.join(directory, 'orion.sock');
  if (typeof process.getuid !== 'function') throw new Error('The Orion AI local control socket requires macOS or Linux.');
  let parent;
  let socket;
  try {
    parent = fs.lstatSync(directory);
    socket = fs.lstatSync(socketPath);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(unavailable);
    throw new Error('Could not access the Orion AI local control socket.');
  }
  const owner = process.getuid();
  if (!parent.isDirectory() || !socket.isSocket() || parent.uid !== owner || socket.uid !== owner
    || (parent.mode & 0o077) !== 0 || (socket.mode & 0o077) !== 0) {
    throw new Error('The Orion AI control socket is outside its private user directory.');
  }
  return socketPath;
}

function desktopRequest(method, params) {
  const socketPath = desktopSocket();
  const outbound = JSON.stringify({ method, params }) + '\n';
  const uncertain = method === 'call' ? ' Check Orion activity before trying again.' : '';
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks = [];
    let size = 0;
    let finished = false;
    function finish(error, reply) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(reply);
    }
    const timeout = setTimeout(() => finish(new Error('Orion AI did not respond in time.' + uncertain)),
      method === 'call' ? 305_000 : 45_000);
    socket.once('connect', () => socket.write(outbound));
    socket.once('error', (error) => {
      const unavailable = error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
      finish(new Error(unavailable ? 'Open Orion AI and try again.' : 'The Orion AI desktop connection ended.' + uncertain));
    });
    socket.once('close', () => finish(new Error('Orion AI closed the connection without a response.' + uncertain)));
    socket.on('data', (chunk) => {
      const newline = chunk.indexOf(10);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      size += part.length;
      if (size > DESKTOP_MAX_REPLY) {
        finish(new Error('The Orion AI response was too large.' + uncertain));
        return;
      }
      chunks.push(part);
      if (newline === -1) return;
      try {
        const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
        if (reply?.ok === true && Object.hasOwn(reply, 'value')) finish(null, { ok: true, value: reply.value });
        else if (reply?.ok === false && typeof reply.message === 'string') finish(null, { ok: false, message: reply.message });
        else throw new Error('invalid response');
      } catch {
        finish(new Error('Orion AI returned an unreadable response.' + uncertain));
      }
    });
  });
}

async function desktopCommand(argv) {
  const [method, ...options] = argv.filter((argument) => argument !== '--json');
  if (!method || ['help', '--help', '-h'].includes(method)) {
    console.log(desktopUsage);
    return;
  }
  let reply;
  try {
    reply = await desktopRequest(method, await desktopParameters(method, options));
  } catch (error) {
    reply = { ok: false, message: error.message };
  }
  console.log(JSON.stringify(reply, null, 2));
  if (!reply.ok || (method === 'call' && (reply.value?.isError || reply.value?.canceled))
      || (method === 'review' && reply.value?.receipts?.[0]?.status === 'failed')) process.exitCode = 1;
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
  orion review              Review your connected Orion workspace
  orion queue               Show items still waiting for a person
  orion resolve <id>        Mark one desktop reminder reviewed
  orion connect             Sign in to Orion in your browser
  orion disconnect          Remove the saved workspace sign-in
  orion schedule --at HH:MM Turn on the daily review
  orion schedule --off      Turn the daily review off
  orion automate            Run a review and install the daily schedule
  orion automate --remove   Remove the daily agent
  orion open                Open the installed desktop app, or Orion on the web
  orion download            Print the production download address

  orion desktop --help      Drive the running Orion AI app
  orion interns --help      Drive the local internship program

Add --json for a machine-readable result.
Daily reviews prepare an action queue for your workspace.
Download: ${DOWNLOAD}`;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const app = () => createApp();
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (command === 'desktop') return desktopCommand(rest);
  if (command === 'interns') return internCommand(rest, async (method, params) => {
    const result = await desktopRequest(method, params);
    if (!result.ok) throw new Error(result.message);
    return result.value;
  });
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
      console.log(state.connection?.connected ? 'Workspace connected.' : 'Connect your Orion workspace with orion connect.');
      console.log(`Open items: ${body.automation.held}. Last run: ${state.lastRunAt || 'never'}.`);
      if (production.skipped) console.log('Production check skipped.');
      else if (production.reachable) console.log(`Production ${ORIGIN} is up at ${production.commit || 'unknown commit'}.`);
      else console.log(`Production ${ORIGIN} did not answer a health check.`);
    }
    if (rest.includes('--require-prod') && production.reachable !== true) process.exitCode = 1;
    return;
  }
  if (command === 'review') {
    if (rest.some((part) => !['--json', '--workspace'].includes(part))) throw new Error('Usage: orion review [--json]');
    const state = await app().runNow();
    printReview(state, argv);
    if (state.receipts?.[0]?.status === 'failed') process.exitCode = 1;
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
    print(wantsJson(argv) ? state : 'Workspace connected.', argv);
    return;
  }
  if (command === 'disconnect') {
    const state = await app().disconnect();
    print(wantsJson(argv) ? state : 'Disconnected. The workspace queue on this computer was cleared.', argv);
    return;
  }
  if (command === 'schedule') {
    const options = rest.filter((part) => part !== '--json');
    const off = options.length === 1 && options[0] === '--off';
    const at = options.length === 2 && options[0] === '--at' ? options[1] : null;
    if (!off && options.length && !parseClock(at)) throw new Error('Usage: orion schedule --at HH:MM or orion schedule --off');
    const workflow = app();
    const current = await workflow.getState();
    if (off) {
      const state = await workflow.setSchedule({ enabled: false, hour: current.schedule.hour, minute: current.schedule.minute });
      print(wantsJson(argv) ? state : 'Daily review is off.', argv);
      return;
    }
    const clock = parseClock(at || `${String(current.schedule.hour).padStart(2, '0')}:${String(current.schedule.minute).padStart(2, '0')}`);
    if (!clock) throw Object.assign(new Error('bad clock'), { publicMessage: 'Usage: orion schedule --at HH:MM' });
    const state = await workflow.setSchedule({ enabled: true, ...clock });
    print(wantsJson(argv) ? state : `Daily review is on at ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}.`, argv);
    return;
  }
  if (command === 'automate') {
    const options = rest.filter((part) => !['--json', '--workspace', '--full'].includes(part));
    if (options.length === 1 && options[0] === '--remove') {
      const workflow = app();
      const current = await workflow.getState();
      const state = await workflow.setSchedule({ enabled: false, hour: current.schedule.hour, minute: current.schedule.minute });
      const agent = removeAgent();
      const body = { ...state, agent, automation: heldLine(state) };
      if (wantsJson(argv)) print(body, argv);
      else console.log('Daily unattended review is removed. Queued items were kept.');
      return;
    }
    const at = !options.length ? '09:00' : options.length === 2 && options[0] === '--at' ? options[1] : null;
    const clock = parseClock(at);
    if (!clock) throw Object.assign(new Error('bad clock'), { publicMessage: 'Usage: orion automate --at HH:MM' });
    const workflow = app();
    const reviewed = await workflow.runNow();
    if (reviewed.receipts?.[0]?.status === 'failed') {
      printReview(reviewed, argv);
      process.exitCode = 1;
      return;
    }
    const state = await workflow.setSchedule({ enabled: true, ...clock });
    const agent = installAgent(clock.hour, clock.minute);
    const body = { ...state, agent, automation: heldLine(state) };
    if (wantsJson(argv)) print(body, argv);
    else {
      printReview(state, argv);
      if (agent.installed) console.log(`Daily run installed at ${at}. ${agent.loaded ? 'The Mac will run it while you are signed in.' : `Plist: ${agent.file}`}`);
      else console.log(`Add this cron line for the daily run:\n${agent.cron}`);
    }
    return;
  }
  if (command === 'open') {
    if (process.platform === 'darwin') {
      const roots = [path.join(os.homedir(), 'Applications'), '/Applications'];
      const candidates = ['Orion AI.app', 'Orion AI Desktop.app'].flatMap((name) => roots.map((root) => path.join(root, name)));
      const appPath = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'Contents', 'Info.plist')));
      if (appPath) {
        spawn('open', ['-a', appPath], { stdio: 'ignore', detached: true }).unref();
        console.log(appPath);
        return;
      }
    }
    openExternal(`${ORIGIN}/signin`);
    console.log(`${ORIGIN}/signin`);
    return;
  }
  throw Object.assign(new Error('unknown'), { publicMessage: `Unknown command: ${command}\n\n${usage()}` });
}

module.exports = { main, heldLine, fail };
