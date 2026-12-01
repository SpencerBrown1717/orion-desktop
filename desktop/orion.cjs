const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { createServer } = require('node:http');

const origin = 'https://orionaiapp.com';
const resource = `${origin}/api/mcp`;
const callbackPath = '/orion/callback';
const connected = { connected: true, label: 'Orion workspace' };
const disconnected = { connected: false };
const maxPayload = 512 * 1024;
const maxToolArguments = 4_100_000;
const connectTimeout = 10 * 60 * 1000;

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const list = (value) => Array.isArray(value) ? value : [];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const clean = (value) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
  : '';
const item = (kind, id, title, detail) => ({
  key: `${kind}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 24)}`,
  title,
  detail,
});
const todo = (items) => ({ items });
const toolName = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(value);

function descriptor(value) {
  if (!object(value) || !toolName(value.name) || typeof value.description !== 'string'
    || !object(value.inputSchema) || value.inputSchema.type !== 'object' || !object(value.annotations)) return null;
  const { readOnlyHint, destructiveHint, openWorldHint } = value.annotations;
  if ([readOnlyHint, destructiveHint, openWorldHint].some((flag) => typeof flag !== 'boolean')) return null;
  return {
    name: value.name,
    description: value.description.slice(0, 4000),
    ...(typeof value.title === 'string' && clean(value.title) ? { title: clean(value.title) } : {}),
    inputSchema: value.inputSchema,
    annotations: { readOnlyHint, destructiveHint, openWorldHint },
  };
}

function toolResponse(rpcResult) {
  const block = rpcResult?.content?.[0];
  if (typeof rpcResult?.isError !== 'boolean' || block?.type !== 'text' || typeof block.text !== 'string') return null;
  try {
    return { isError: rpcResult.isError, result: JSON.parse(block.text) };
  } catch {
    return null;
  }
}

const actions = {
  reply: 'Review reply',
  reminder: 'Review reminder',
  first_warm: 'Prepare warm outreach',
  first_cold: 'Prepare first outreach',
};

function sales(data) {
  if (!count(data.due) || !Array.isArray(data.people)) return null;
  const items = data.people.slice(0, 12).flatMap((person) => {
    if (!object(person) || !clean(person.name) || typeof person.person_id !== 'string') return [];
    const action = Object.hasOwn(actions, person.reason) ? actions[person.reason] : 'Review in Orion';
    const key = item('sales', `${person.person_id}:${action}`, '', '').key;
    return [{ key, name: clean(person.name), company: clean(person.company), action }];
  });
  return { due: data.due, items };
}

function accounting(data) {
  if (!object(data.overdue) || !count(data.overdue.invoices) || !Array.isArray(data.invoices_to_make)) return null;
  const items = [];
  if (data.overdue.invoices) {
    items.push(item('accounting', 'overdue', 'Review overdue invoices', `${data.overdue.invoices} overdue · ${clean(data.overdue.amount)}`));
  }
  if (data.invoices_to_make.length) {
    items.push(item('accounting', 'prepare', 'Prepare invoices in Orion', data.invoices_to_make.length === 10
      ? '10 or more agreements ready to invoice'
      : `${data.invoices_to_make.length} ${data.invoices_to_make.length === 1 ? 'agreement' : 'agreements'} ready to invoice`));
  }
  return todo(items);
}

function people(data) {
  if (!Array.isArray(data.needs_attention)) return null;
  return todo(data.needs_attention.slice(0, 12).flatMap((task) => {
    if (!object(task) || typeof task.task_id !== 'string' || !clean(task.title)) return [];
    return [item('people', task.task_id, clean(task.title), list(task.why).map(clean).filter(Boolean).join(' · ') || 'Review in People')];
  }));
}

function marketing(data) {
  if (data.ad_test === null) return todo([]);
  const test = data.ad_test;
  if (!object(test) || typeof test.test_id !== 'string' || !clean(test.name)) return null;
  const detail = [clean(test.channel), clean(test.where_it_stands) || clean(test.status)].filter(Boolean).join(' · ');
  return todo([item('marketing', test.test_id, clean(test.name), detail)]);
}

function operations(data) {
  if (!object(data.assistant_work) || typeof data.assistant_work.paused !== 'boolean' || !Array.isArray(data.since_yesterday)) return null;
  const items = [];
  if (data.assistant_work.paused) items.push(item('operations', 'paused', 'Review assistant controls', clean(data.assistant_work.why) || 'Assistant work is paused in Orion.'));
  for (const shift of data.since_yesterday.slice(0, 12)) {
    if (!object(shift) || !clean(shift.hat) || !count(shift.stuck) || shift.stuck === 0) continue;
    const label = clean(shift.hat).replaceAll('_', ' ');
    items.push(item('operations', shift.hat, `Review ${label} activity`, `${shift.stuck} stuck ${shift.stuck === 1 ? 'action' : 'actions'} since yesterday`));
  }
  return todo(items);
}

function approvals(data) {
  if (!Array.isArray(data.actions)) return null;
  return todo(data.actions.slice(0, 12).flatMap((approval) => {
    if (!object(approval) || typeof approval.id !== 'string' || approval.status !== 'proposed') return [];
    const label = clean(approval.label) || 'Action';
    return [item('approvals', approval.id, label, 'Waiting for your decision in Orion Approvals')];
  }));
}

// The renderer cannot supply a tool name or arguments. Every request uses this read-only set.
const reads = [
  ['sales', 'get_queue', { limit: 12 }, sales],
  ['accounting', 'get_books', {}, accounting],
  ['people', 'get_team_work', { limit: 1 }, people],
  ['marketing', 'get_ad_test', {}, marketing],
  ['operations', 'get_firm_brief', {}, operations],
  ['approvals', 'get_approvals', { view: 'waiting', limit: 12 }, approvals],
];

function usableToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{20,300}$/.test(value);
}

function usableClientId(value) {
  return typeof value === 'string' && /^oc_[A-Za-z0-9_-]{20,64}$/.test(value);
}

function validSecret(secret) {
  return object(secret) && usableClientId(secret.clientId) && usableToken(secret.accessToken)
    && usableToken(secret.refreshToken) && Number.isFinite(secret.expiresAt);
}

function fromExchange(clientId, data) {
  if (!object(data) || typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' || !usableToken(data.access_token)
    || !usableToken(data.refresh_token) || !count(data.expires_in) || data.expires_in === 0 || data.expires_in > 86400) {
    throw publicError('Orion sent an invalid sign-in response. Try connecting again.');
  }
  return { clientId, accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000 };
}

async function boundedJson(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxPayload) throw new Error('Invalid response size');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPayload) {
        await reader.cancel();
        throw new Error('Invalid response size');
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

function sameState(sent, expected) {
  if (typeof sent !== 'string' || sent.length !== expected.length) return false;
  const left = Buffer.from(sent);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function browserReply(response, status, body) {
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  });
  response.end(body);
}

async function listenForCode(state, signal) {
  let finish;
  let fail;
  const code = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  code.catch(() => {});
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, (request, response) => {
    const address = server.address();
    if (!address || request.headers.host !== `127.0.0.1:${address.port}` || request.method !== 'GET' || !request.url?.startsWith('/')) {
      browserReply(response, 404, 'Open Orion AI to start a connection.');
      return;
    }
    const url = new URL(`http://127.0.0.1:${address.port}${request.url}`);
    if (url.pathname !== callbackPath || !sameState(url.searchParams.get('state'), state) || url.searchParams.get('iss') !== origin) {
      browserReply(response, 400, 'This Orion connection request does not match.');
      return;
    }
    const answer = url.searchParams.get('code');
    if (url.searchParams.has('error') || !usableToken(answer)) {
      browserReply(response, 400, 'Orion connection was declined. Return to the desktop app to try again.');
      fail(publicError('Orion connection was declined.'));
      return;
    }
    browserReply(response, 200, 'Orion returned your approval. Return to the desktop app to finish connecting.');
    finish(answer);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  }).catch(() => { throw publicError('Orion could not open the local sign-in callback.'); });
  server.on('error', () => fail(publicError('The Orion sign-in callback stopped. Try connecting again.')));
  const cancel = () => fail(publicError('Orion connection was canceled.'));
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timeout = setTimeout(() => fail(publicError('Orion sign-in timed out. Try connecting again.')), connectTimeout);
  return {
    redirectUri: `http://127.0.0.1:${server.address().port}${callbackPath}`,
    code,
    close() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      server.close();
      server.closeAllConnections();
    },
  };
}

function createOrionClient({ getSecret, setSecret, deleteSecret, openExternal, fetchImpl = globalThis.fetch }) {
  let transactions = Promise.resolve();
  let connection = null;
  let connectionAbort;
  let revision = 0;
  let reading;

  function transact(work) {
    const current = transactions.then(work);
    transactions = current.catch(() => {});
    return current;
  }

  async function request(path, body, accessToken, signal) {
    const timeout = AbortSignal.timeout(20000);
    try {
      return await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json',
          ...(accessToken ? { authorization: `Bearer ${accessToken}`, 'mcp-protocol-version': '2025-11-25' } : {}),
        },
        body: body instanceof URLSearchParams ? body : JSON.stringify(body),
        redirect: 'error',
        cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw publicError(signal?.aborted ? 'Orion connection was canceled.' : 'Orion could not be reached. Try again in a moment.');
    }
  }

  async function dataFrom(response) {
    try {
      return await boundedJson(response);
    } catch {
      throw publicError('Orion returned an unreadable response. Try again in a moment.');
    }
  }

  async function tokenGrant(clientId, params, signal) {
    const response = await request('/api/oauth/token', new URLSearchParams({ client_id: clientId, resource, ...params }), undefined, signal);
    const data = await dataFrom(response);
    if (!response.ok) {
      if (data?.error === 'invalid_grant' || data?.error === 'invalid_client') return null;
      throw publicError('Orion sign-in could not be completed. Try again in a moment.');
    }
    return fromExchange(clientId, data);
  }

  async function revoke(secret) {
    const response = await request('/api/oauth/revoke', new URLSearchParams({ token: secret.refreshToken, client_id: secret.clientId }));
    await response.body?.cancel();
    return response.ok;
  }

  async function secretOrNull() {
    const secret = await getSecret();
    return validSecret(secret) ? secret : null;
  }

  const status = async () => (await secretOrNull()) ? { ...connected } : { ...disconnected, ...(connection ? { connecting: true } : {}) };

  function connect() {
    if (connection) return connection;
    const controller = new AbortController();
    connectionAbort = controller;
    connection = transact(async () => {
      if (controller.signal.aborted) throw publicError('Orion connection was canceled.');
      if (await secretOrNull()) return { ...connected };
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const callback = await listenForCode(state, controller.signal);
      try {
        const registered = await request('/api/oauth/register', {
          client_name: 'Orion AI Desktop',
          redirect_uris: [callback.redirectUri],
          token_endpoint_auth_method: 'none',
        }, undefined, controller.signal);
        const clientId = (await dataFrom(registered))?.client_id;
        if (!registered.ok || !usableClientId(clientId)) throw publicError('Orion could not register this desktop app. Try connecting again.');
        const authorize = new URL('/api/oauth/authorize', origin);
        authorize.search = new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: callback.redirectUri,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          scope: 'workspace',
          resource,
          state,
        });
        try {
          await openExternal(authorize.href);
        } catch {
          throw publicError('Orion could not open the browser for sign-in.');
        }
        const code = await callback.code;
        const secret = await tokenGrant(clientId, {
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: callback.redirectUri,
        }, controller.signal);
        if (!secret) throw publicError('Orion sign-in expired. Try connecting again.');
        try {
          await setSecret(secret);
        } catch {
          await revoke(secret).catch(() => {});
          throw publicError('Orion could not save its sign-in securely on this Mac.');
        }
        return { ...connected };
      } finally {
        callback.close();
      }
    }).finally(() => {
      connection = null;
      connectionAbort = null;
    });
    return connection;
  }

  function disconnect() {
    revision += 1;
    reading = null;
    connectionAbort?.abort();
    return transact(async () => {
      const secret = await secretOrNull();
      const revoked = !secret || await revoke(secret).catch(() => false);
      await deleteSecret();
      return { ...disconnected, ...(revoked ? {} : { revoked: false }) };
    });
  }

  function accessToken(rejectedToken, expectedRevision) {
    return transact(async () => {
      if (revision !== expectedRevision) throw publicError('Orion was disconnected.');
      const secret = await secretOrNull();
      if (!secret) throw publicError('Connect your Orion workspace before running Orion workflows.');
      if (secret.expiresAt > Date.now() + 30000 && secret.accessToken !== rejectedToken) return secret.accessToken;
      const renewed = await tokenGrant(secret.clientId, { grant_type: 'refresh_token', refresh_token: secret.refreshToken });
      if (!renewed) {
        await deleteSecret();
        throw publicError('Your Orion connection expired or was revoked. Connect again to continue.');
      }
      try {
        await setSecret(renewed);
      } catch {
        await revoke(renewed).catch(() => {});
        await deleteSecret();
        throw publicError('Orion could not save its sign-in securely on this Mac.');
      }
      return renewed.accessToken;
    });
  }

  function checkRevision(expectedRevision) {
    if (revision !== expectedRevision) throw publicError('Orion was disconnected.');
  }

  async function mcp(body, expectedRevision, readOnly) {
    const token = await accessToken(undefined, expectedRevision);
    async function attempt(bearer) {
      checkRevision(expectedRevision);
      return request('/api/mcp', body, bearer).catch((error) => {
        if (readOnly) throw error;
        throw publicError('Orion could not confirm the outcome. Check Activity before running the tool again.');
      });
    }
    let response = await attempt(token);
    if (readOnly && response.status === 401) {
      await response.body?.cancel();
      response = await attempt(await accessToken(token, expectedRevision));
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 && !readOnly) {
        // Authenticate again for the next user-initiated call, without repeating this one.
        await accessToken(token, expectedRevision);
        throw publicError('Orion refreshed your connection. Review the tool and run it again if needed.');
      }
      throw publicError(response.status === 401
        ? 'Orion could not authorize this connection. Disconnect it and connect again.'
        : readOnly ? 'Orion could not load your workspace. Try again in a moment.'
          : 'Orion could not confirm the outcome. Check Activity before running the tool again.');
    }
    const results = await dataFrom(response).catch((error) => {
      if (readOnly) throw error;
      throw publicError('Orion could not confirm the outcome. Check Activity before running the tool again.');
    });
    checkRevision(expectedRevision);
    return results;
  }

  async function report(expectedRevision) {
    const body = reads.map(([, name, args], index) => ({
      jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name, arguments: args },
    }));
    const results = await mcp(body, expectedRevision, true);
    if (!Array.isArray(results)) throw publicError('Orion returned an unreadable workspace response.');
    return Object.fromEntries(reads.map(([key, , , project], index) => {
      const response = toolResponse(results.find((entry) => entry?.jsonrpc === '2.0' && entry.id === index + 1)?.result);
      let output;
      if (response?.isError === false && object(response.result) && typeof response.result.error !== 'string') {
        try {
          output = project(response.result);
        } catch {
          // An unavailable department stays visibly separate from a verified empty list.
        }
      }
      return [key, output ?? { items: [], unavailable: true, ...(key === 'sales' ? { due: null } : {}) }];
    }));
  }

  function read() {
    if (reading) return reading;
    const pending = report(revision).finally(() => { if (reading === pending) reading = null; });
    reading = pending;
    return pending;
  }

  async function listTools() {
    const reply = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, revision, true);
    if (reply?.jsonrpc !== '2.0' || reply.id !== 1 || !Array.isArray(reply.result?.tools)
      || reply.result.tools.length > 200) throw publicError('Orion returned an unreadable tool catalog.');
    const catalog = reply.result.tools.map(descriptor);
    if (catalog.some((tool) => !tool) || new Set(catalog.map((tool) => tool.name)).size !== catalog.length) {
      throw publicError('Orion returned an unreadable tool catalog.');
    }
    return catalog;
  }

  async function callTool(name, args, { readOnly = false } = {}) {
    if (!toolName(name) || !object(args)) throw publicError('Choose a tool and enter its arguments as a JSON object.');
    let argumentsJson;
    try {
      const encoded = JSON.stringify(args);
      if (Buffer.byteLength(encoded) <= maxToolArguments) argumentsJson = JSON.parse(encoded);
    } catch {
      // Serialization errors are reported without including argument contents.
    }
    if (!object(argumentsJson)) throw publicError('Enter a valid JSON object of at most 4.1 MB for the tool arguments.');
    const reply = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: argumentsJson } }, revision, readOnly === true);
    const result = reply?.jsonrpc === '2.0' && reply.id === 1 && toolResponse(reply.result);
    if (!result) throw publicError(readOnly === true ? 'Orion returned an unreadable tool result.'
      : 'Orion could not confirm the outcome. Check Activity before running the tool again.');
    return result;
  }

  return { status, connect, disconnect, read, listTools, callTool };
}

module.exports = { createOrionClient };
