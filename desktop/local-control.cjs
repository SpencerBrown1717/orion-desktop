'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const SOCKET_NAME = 'orion.sock';
const MAX_REQUEST_BYTES = 4_200_000;
const MAX_RESPONSE_BYTES = 4_200_000;
const MAX_CONNECTIONS = 24;
const FRAME_TIMEOUT_MS = 10_000;
const HANDLER_TIMEOUT_MS = 5 * 60_000;
const SOCKET_UNAVAILABLE = 'The Orion Desktop control socket could not be opened.';
const MALFORMED = 'Send one JSON request with a method and an optional params object.';
const FAILED = 'The Orion Desktop command could not finish.';
const decode = new TextDecoder('utf-8', { fatal: true });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function localError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function stat(filename) {
  try {
    return fs.lstatSync(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function ensureDirectory(directory, uid) {
  const parent = path.dirname(directory);
  const ancestor = path.dirname(parent);
  if (fs.realpathSync(ancestor) !== ancestor) throw localError(SOCKET_UNAVAILABLE);
  if (!stat(parent)) fs.mkdirSync(parent, { mode: 0o700 });
  const parentInfo = stat(parent);
  if (!parentInfo.isDirectory() || fs.realpathSync(parent) !== parent) throw localError(SOCKET_UNAVAILABLE);
  if (parentInfo.uid !== uid || (parentInfo.mode & 0o022) !== 0) throw localError(SOCKET_UNAVAILABLE);
  if (!stat(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  const info = stat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700 || fs.realpathSync(directory) !== directory) {
    throw localError('Orion Desktop needs a private, owner-only control directory.');
  }
}

function probe(socketPath) {
  return new Promise((resolve, reject) => {
    const stream = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => finish('active'), 1000);
    function finish(state, error) {
      clearTimeout(timer);
      stream.destroy();
      if (error) reject(error);
      else resolve(state);
    }
    stream.once('connect', () => finish('active'));
    stream.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') finish('stale');
      else if (error.code === 'ENOENT') finish('missing');
      else finish(null, localError(SOCKET_UNAVAILABLE));
    });
  });
}

async function clearStale(socketPath, uid) {
  const previous = stat(socketPath);
  if (!previous) return;
  if (!previous.isSocket() || previous.uid !== uid) throw localError('Orion Desktop found an unsafe control socket path.');
  const state = await probe(socketPath);
  if (state === 'active') throw localError('Orion Desktop is already listening for local commands.');
  const current = stat(socketPath);
  if (!current) return;
  if (state !== 'stale' || !current.isSocket() || current.ino !== previous.ino || current.dev !== previous.dev) {
    throw localError(SOCKET_UNAVAILABLE);
  }
  fs.unlinkSync(socketPath);
}

function reply(stream, message) {
  if (stream.destroyed) return;
  let data = JSON.stringify({ ok: false, message: FAILED });
  try {
    const encoded = JSON.stringify(message);
    if (Buffer.byteLength(encoded) <= MAX_RESPONSE_BYTES) data = encoded;
  } catch {
    // A handler's result must be JSON, and its serialization error can carry private data.
  }
  stream.setTimeout(10_000, () => stream.destroy());
  stream.end(`${data}\n`);
}

function parseFrame(frame, handlers) {
  let request;
  try {
    request = JSON.parse(decode.decode(frame));
  } catch {
    throw localError(MALFORMED);
  }
  if (!object(request) || !Object.hasOwn(request, 'method') || typeof request.method !== 'string'
    || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(request.method)
    || (Object.hasOwn(request, 'params') && !object(request.params))) throw localError(MALFORMED);
  if (!handlers.has(request.method)) throw localError('This Orion Desktop command is unavailable.');
  return { run: handlers.get(request.method), params: request.params ?? {} };
}

function handle(stream, handlers) {
  let bytes = 0;
  let pending = true;
  let runningTimer;
  const cancellation = new AbortController();
  const chunks = [];
  const frameTimer = setTimeout(() => stop({ ok: false, message: 'The Orion Desktop command timed out while waiting for a request.' }), FRAME_TIMEOUT_MS);

  function stop(result) {
    if (!pending) return;
    pending = false;
    clearTimeout(frameTimer);
    clearTimeout(runningTimer);
    reply(stream, result);
  }

  stream.on('error', () => stream.destroy());
  stream.on('close', () => {
    if (pending) cancellation.abort();
    pending = false;
    clearTimeout(frameTimer);
    clearTimeout(runningTimer);
  });
  stream.on('end', () => {
    if (!pending) return;
    if (runningTimer) {
      cancellation.abort();
      stream.destroy();
    } else {
      stop({ ok: false, message: MALFORMED });
    }
  });
  stream.on('data', (chunk) => {
    if (!pending || runningTimer) return;
    const delimiter = chunk.indexOf(0x0a);
    const prefix = delimiter === -1 ? chunk : chunk.subarray(0, delimiter);
    bytes += prefix.length;
    if (bytes > MAX_REQUEST_BYTES) {
      stop({ ok: false, message: 'The Orion Desktop command exceeds the request limit.' });
      return;
    }
    chunks.push(prefix);
    if (delimiter === -1) return;
    clearTimeout(frameTimer);
    if (delimiter !== chunk.length - 1) {
      stop({ ok: false, message: MALFORMED });
      return;
    }
    let call;
    try {
      call = parseFrame(Buffer.concat(chunks, bytes), handlers);
    } catch (error) {
      stop({ ok: false, message: error.publicMessage ?? FAILED });
      return;
    } finally {
      chunks.length = 0;
    }
    runningTimer = setTimeout(() => {
      cancellation.abort();
      stop({ ok: false, message: 'Orion Desktop could not confirm the result. Check the desktop before trying again.' });
    }, HANDLER_TIMEOUT_MS);
    Promise.resolve().then(() => call.run(call.params, { signal: cancellation.signal })).then(
      value => stop({ ok: true, value: value ?? null }),
      error => stop({ ok: false, message: typeof error?.publicMessage === 'string' ? error.publicMessage.slice(0, 1000) : FAILED }),
    );
  });
}

async function startLocalControl({ directory, handlers }) {
  if (typeof process.getuid !== 'function' || typeof directory !== 'string') throw localError(SOCKET_UNAVAILABLE);
  const uid = process.getuid();
  const absolute = path.resolve(directory);
  const socketPath = path.join(absolute, SOCKET_NAME);
  const commands = new Map(Object.entries(handlers ?? {}).filter(([, run]) => typeof run === 'function'));
  const connections = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (stream) => {
    connections.add(stream);
    stream.once('close', () => connections.delete(stream));
    handle(stream, commands);
  });
  server.maxConnections = MAX_CONNECTIONS;
  try {
    ensureDirectory(absolute, uid);
    await clearStale(socketPath, uid);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', () => {
      server.close();
      for (const stream of connections) stream.destroy();
    });
    fs.chmodSync(socketPath, 0o600);
    const info = stat(socketPath);
    if (!info?.isSocket() || info.uid !== uid || (info.mode & 0o7777) !== 0o600) throw localError(SOCKET_UNAVAILABLE);
  } catch (error) {
    if (server.listening) server.close();
    throw typeof error?.publicMessage === 'string' ? error : localError(SOCKET_UNAVAILABLE);
  }
  return {
    socketPath,
    close() {
      return new Promise((resolve) => {
        server.close(resolve);
        for (const stream of connections) stream.destroy();
      });
    },
  };
}

module.exports = { startLocalControl };
