'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startLocalControl } = require('../desktop/local-control.cjs');
const unixOnly = { skip: process.platform === 'win32' && 'Desktop control uses a Unix socket.' };

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'orion-ctl-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const directory = path.join(parent, 'control');
  return { directory, socketPath: path.join(directory, 'orion.sock') };
}

function exchange(socketPath, ...chunks) {
  return new Promise((resolve, reject) => {
    const stream = net.createConnection({ path: socketPath });
    let output = '';
    stream.setEncoding('utf8');
    stream.setTimeout(3_000, () => stream.destroy(new Error('No socket response')));
    stream.on('error', reject);
    stream.on('data', (part) => { output += part; });
    stream.on('end', () => {
      assert.ok(output.endsWith('\n'));
      resolve(JSON.parse(output));
    });
    stream.on('connect', async () => {
      for (const part of chunks) {
        stream.write(part);
        await new Promise(setImmediate);
      }
      const last = chunks.at(-1);
      if (typeof last === 'string' && !last.endsWith('\n')) stream.end();
    });
  });
}

function unixMode(filename) {
  return fs.lstatSync(filename).mode & 0o7777;
}

test('creates a private owner socket and serves fragmented JSON', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  let signal;
  const server = await startLocalControl({ directory, handlers: { status: (params, context) => {
    signal = context.signal;
    return { name: params.name };
  } } });
  try {
    assert.equal(server.socketPath, socketPath);
    assert.equal(unixMode(directory), 0o700);
    assert.equal(unixMode(socketPath), 0o600);
    assert.equal(fs.lstatSync(socketPath).uid, process.getuid());
    assert.deepEqual(await exchange(socketPath, '{"method":"sta', 'tus","params":{"name":"Orion"}}\n'), { ok: true, value: { name: 'Orion' } });
  } finally {
    await server.close();
  }
  assert.equal(fs.existsSync(socketPath), false);
  assert.equal(signal.aborted, false);
});

test('rejects unsafe command shapes and does not disclose private handler errors', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  let calls = 0;
  const server = await startLocalControl({
    directory,
    handlers: {
      task: () => { calls += 1; throw new Error('private auth token'); },
      safe: () => { throw Object.assign(new Error('private secret'), { publicMessage: 'Connect to Orion first.' }); },
    },
  });
  try {
    for (const malformed of ['{"method":"task","params":[]}\n', '{bad}\n', '{"method":"task"}', '{"method":"task"}\n{"method":"task"}\n', Buffer.from([0xc0, 0x80, 10])]) {
      assert.deepEqual(await exchange(socketPath, malformed), { ok: false, message: 'Send one JSON request with a method and an optional params object.' });
    }
    assert.equal(calls, 0);
    assert.deepEqual(await exchange(socketPath, '{"method":"constructor"}\n'), { ok: false, message: 'This Orion Desktop command is unavailable.' });
    assert.deepEqual(await exchange(socketPath, '{"method":"task"}\n'), { ok: false, message: 'The Orion Desktop command could not finish.' });
    assert.deepEqual(await exchange(socketPath, '{"method":"safe"}\n'), { ok: false, message: 'Connect to Orion first.' });
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('rejects an oversized frame before invoking a handler', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  const server = await startLocalControl({ directory, handlers: { status: () => { throw new Error('must not call'); } } });
  try {
    const body = `${JSON.stringify({ method: 'status', params: { large: 'A'.repeat(4_200_000) } })}\n`;
    assert.deepEqual(await exchange(socketPath, body), { ok: false, message: 'The Orion Desktop command exceeds the request limit.' });
  } finally {
    await server.close();
  }
});

test('refuses public permissions and preserves symlinks and regular files', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  fs.mkdirSync(directory, { mode: 0o755 });
  await assert.rejects(startLocalControl({ directory, handlers: {} }), /private, owner-only/);
  fs.chmodSync(directory, 0o700);
  fs.writeFileSync(socketPath, 'other data');
  await assert.rejects(startLocalControl({ directory, handlers: {} }), /unsafe control socket/);
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'other data');
  fs.unlinkSync(socketPath);
  const target = path.join(directory, 'target');
  fs.writeFileSync(target, 'other data');
  fs.symlinkSync(target, socketPath);
  await assert.rejects(startLocalControl({ directory, handlers: {} }), /unsafe control socket/);
  assert.ok(fs.lstatSync(socketPath).isSymbolicLink());
  const linked = path.join(path.dirname(directory), 'link');
  fs.symlinkSync(directory, linked);
  await assert.rejects(startLocalControl({ directory: linked, handlers: {} }), /private, owner-only/);
});

test('preserves an active socket and safely replaces a stale socket after an unclean exit', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  fs.mkdirSync(directory, { mode: 0o700 });
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => console.log("ready"))', socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  const original = fs.lstatSync(socketPath);
  await assert.rejects(startLocalControl({ directory, handlers: {} }), /already listening/);
  assert.equal(fs.lstatSync(socketPath).ino, original.ino);
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(fs.lstatSync(socketPath).isSocket());
  const server = await startLocalControl({ directory, handlers: { status: () => 'ready' } });
  try {
    assert.equal(unixMode(socketPath), 0o600);
    assert.deepEqual(await exchange(socketPath, '{"method":"status"}\n'), { ok: true, value: 'ready' });
  } finally {
    await server.close();
  }
});

test('aborts an in-flight confirmation when the caller disconnects', unixOnly, async (t) => {
  const { directory, socketPath } = fixture(t);
  let entered;
  let canceled;
  const invoked = new Promise((resolve) => { entered = resolve; });
  const aborts = new Promise((resolve) => { canceled = resolve; });
  const server = await startLocalControl({ directory, handlers: {
    async confirm(_params, { signal }) {
      entered();
      await once(signal, 'abort');
      canceled(signal.aborted);
    },
  } });
  const stream = net.createConnection({ path: socketPath });
  try {
    await once(stream, 'connect');
    stream.write('{"method":"confirm"}\n');
    await invoked;
    stream.destroy();
    assert.equal(await aborts, true);
  } finally {
    await server.close();
  }
});
