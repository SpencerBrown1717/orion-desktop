const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { createOrionClient } = require('../desktop/orion.cjs');

const origin = 'https://orionaiapp.com';
const clientId = 'oc_abcdefghijklmnopqrstuvwxyz';
const accessToken = 'orion_at_fixture.access.fixture';
const refreshToken = 'orion_rt_fixture.refresh.fixture';
const renewedToken = 'orion_at_fixture.access.renewed';
const code = 'fixture-code-from-orion-server';

function grant(access = accessToken, refresh = refreshToken) {
  return { token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: 3600 };
}

function storedSecret(expiresAt = Date.now() + 3600000) {
  return { clientId, accessToken, refreshToken, expiresAt };
}

function fixture({ saved = null, fetchImpl, openExternal = () => {} }) {
  let secret = saved;
  const client = createOrionClient({
    getSecret: () => secret, setSecret: (value) => { secret = value; }, deleteSecret: () => { secret = null; },
    fetchImpl, openExternal,
  });
  return { client, secret: () => secret };
}

const response = (value, status = 200) => Response.json(value, { status });
const toolAnswer = (id, value, isError = false) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], isError } });

async function replyToSignIn(authorize, overrides = {}) {
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({ code, state: authorize.searchParams.get('state'), iss: origin, ...overrides });
  const result = await fetch(callback);
  await result.text();
  return result.status;
}

test('connect binds browser consent to a loopback port, state, issuer, and S256 verifier', async () => {
  let redirectUri;
  let challenge;
  const { client, secret } = fixture({
    async openExternal(target) {
      const authorize = new URL(target);
      assert.equal(authorize.origin, origin);
      assert.equal(authorize.pathname, '/api/oauth/authorize');
      assert.equal(authorize.searchParams.get('client_id'), clientId);
      assert.equal(authorize.searchParams.get('redirect_uri'), redirectUri);
      assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorize.searchParams.get('scope'), 'workspace');
      challenge = authorize.searchParams.get('code_challenge');
      assert.equal(await replyToSignIn(authorize, { state: 'unexpected' }), 400);
      assert.equal(await replyToSignIn(authorize, { iss: 'https://wrong.test' }), 400);
      assert.equal(await replyToSignIn(authorize), 200);
    },
    async fetchImpl(url, options) {
      assert.equal(options.redirect, 'error');
      if (url === `${origin}/api/oauth/register`) {
        const body = JSON.parse(options.body);
        assert.equal(body.client_name, 'Orion AI Desktop');
        [redirectUri] = body.redirect_uris;
        assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/orion\/callback$/);
        return response({ client_id: clientId }, 201);
      }
      assert.equal(url, `${origin}/api/oauth/token`);
      assert.equal(options.body.get('grant_type'), 'authorization_code');
      assert.equal(options.body.get('redirect_uri'), redirectUri);
      assert.equal(options.body.get('code'), code);
      assert.equal(options.body.get('resource'), `${origin}/api/mcp`);
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      return response(grant());
    },
  });
  const pending = client.connect();
  assert.equal(await client.status().then((status) => status.connecting), true);
  assert.deepEqual(await pending, { connected: true, label: 'Orion workspace' });
  assert.equal(secret().accessToken, accessToken);
});

test('disconnect cancels pending browser consent and reports local disconnection', async () => {
  let signalOpen;
  const opened = new Promise((resolve) => { signalOpen = resolve; });
  const { client } = fixture({
    openExternal: signalOpen,
    fetchImpl: async (url) => {
      assert.equal(url, `${origin}/api/oauth/register`);
      return response({ client_id: clientId }, 201);
    },
  });
  const connecting = client.connect();
  const cancelled = assert.rejects(connecting, /canceled/);
  await opened;
  assert.deepEqual(await client.disconnect(), { connected: false });
  await cancelled;
});

test('workspace report uses only allowlisted reads and projects the fields it displays', async () => {
  const values = {
    get_queue: { due: 1, people: [{ person_id: 'raw-person-id', name: 'Jo\u202e Example', company: 'Studio', reason: 'reply', notes: 'private notes', email: 'someone@example.test' }] },
    get_books: { overdue: { invoices: 2, amount: '$5' }, invoices_to_make: [{ customer: 'private customer' }] },
    get_team_work: { needs_attention: [{ task_id: 'raw-task-id', title: 'Check work', why: ['Late'], note: 'private note' }] },
    get_ad_test: { error: 'The provider asked for private credentials.' },
    get_firm_brief: { assistant_work: { paused: true, why: 'Lease expired' }, since_yesterday: [{ hat: 'revenue', stuck: 1 }] },
    get_approvals: { actions: [{ id: 'raw-approval-id', label: 'Email', title: 'private approval title', detail: 'private approval detail', status: 'proposed' }] },
  };
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async (url, options) => {
      assert.equal(url, `${origin}/api/mcp`);
      assert.equal(options.headers.authorization, `Bearer ${accessToken}`);
      const calls = JSON.parse(options.body);
      assert.deepEqual(calls.map((row) => row.method), Array(6).fill('tools/call'));
      assert.deepEqual(calls.map((row) => row.params.name), Object.keys(values));
      assert.deepEqual(calls[5].params.arguments, { view: 'waiting', limit: 12 });
      return response(calls.map(({ id, params }) => toolAnswer(id, values[params.name])));
    },
  });
  const data = await client.read();
  assert.equal(data.sales.due, 1);
  assert.equal(data.sales.items[0].name, 'Jo Example');
  assert.equal(data.sales.items[0].action, 'Review reply');
  assert.equal(data.accounting.items[0].detail, '2 overdue · $5');
  assert.equal(data.people.items[0].title, 'Check work');
  assert.deepEqual(data.marketing, { items: [], unavailable: true });
  assert.equal(data.operations.items.length, 2);
  assert.equal(data.approvals.items[0].title, 'Email');
  assert.doesNotMatch(JSON.stringify(data), /private|raw-|someone@example/);
  const another = await client.read();
  assert.equal(data.sales.items[0].key, another.sales.items[0].key);
});

test('an expired token rotates only once for overlapping reads and revokes the current grant', async () => {
  const freshRefresh = 'orion_rt_fixture.refresh.renewed';
  const paths = [];
  const { client, secret } = fixture({
    saved: storedSecret(1),
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/api/oauth/token') {
        assert.equal(options.body.get('grant_type'), 'refresh_token');
        assert.equal(options.body.get('refresh_token'), refreshToken);
        return response(grant(renewedToken, freshRefresh));
      }
      if (path === '/api/oauth/revoke') {
        assert.equal(options.body.get('token'), freshRefresh);
        return response({});
      }
      assert.equal(path, '/api/mcp');
      assert.equal(options.headers.authorization, `Bearer ${renewedToken}`);
      return response([toolAnswer(1, { due: 0, people: [] })]);
    },
  });
  const [first, second] = await Promise.all([client.read(), client.read()]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.sales, { due: 0, items: [] });
  assert.equal(first.operations.unavailable, true);
  assert.equal(secret().refreshToken, freshRefresh);
  assert.deepEqual(await client.disconnect(), { connected: false });
  assert.deepEqual(paths, ['/api/oauth/token', '/api/mcp', '/api/oauth/revoke']);
  assert.equal(secret(), null);
});

test('a rejected refresh clears revoked credentials and stops before fetching firm data', async () => {
  const { client, secret } = fixture({
    saved: storedSecret(1),
    fetchImpl: async (url) => {
      assert.equal(url, `${origin}/api/oauth/token`);
      return response({ error: 'invalid_grant' }, 400);
    },
  });
  await assert.rejects(client.read(), /expired or was revoked/);
  assert.equal(secret(), null);
  assert.deepEqual(await client.status(), { connected: false });
});

const descriptor = (name, readOnlyHint) => ({
  name, description: `Describe ${name}.`,
  inputSchema: { type: 'object', properties: { limit: { type: 'integer', maximum: 25 } } },
  annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
});

test('discovers standard Orion descriptors and calls one tool with exact arguments', async () => {
  const definition = descriptor('get_queue', true);
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async (url, options) => {
      assert.equal(url, `${origin}/api/mcp`);
      assert.equal(options.headers.authorization, `Bearer ${accessToken}`);
      const body = JSON.parse(options.body);
      if (body.method === 'tools/list') {
        return response({ jsonrpc: '2.0', id: body.id, result: { tools: [{ ...definition, serverExtra: 'ignored' }] } });
      }
      assert.deepEqual(body, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_queue', arguments: { limit: 2 } } });
      return response(toolAnswer(body.id, { people: [], due: 0 }));
    },
  });
  assert.deepEqual(await client.listTools(), [definition]);
  assert.deepEqual(await client.callTool('get_queue', { limit: 2 }, { readOnly: true }), { isError: false, result: { people: [], due: 0 } });
});

test('rejects malformed catalog descriptors and unsafe argument shapes', async () => {
  const definition = { ...descriptor('get_queue', true), annotations: { readOnlyHint: 'yes' } };
  let httpCalls = 0;
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async () => {
      httpCalls += 1;
      return response({ jsonrpc: '2.0', id: 1, result: { tools: [definition] } });
    },
  });
  await assert.rejects(client.listTools(), /unreadable tool catalog/);
  await assert.rejects(client.callTool('get_queue', []), /JSON object/);
  await assert.rejects(client.callTool('get_queue', { long: 'x'.repeat(4_100_000) }), /at most 4\.1 MB/);
  assert.equal(httpCalls, 1);
});

test('returns explicit server tool errors and never retries uncertain writes', async () => {
  const confirmedFailure = { error: 'Check the arguments.' };
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async (_url, options) => {
      const { id } = JSON.parse(options.body);
      return response(toolAnswer(id, confirmedFailure, true));
    },
  });
  assert.deepEqual(await client.callTool('add_team_task', {}), { isError: true, result: confirmedFailure });
  let attempted = 0;
  const { client: interrupted } = fixture({
    saved: storedSecret(),
    fetchImpl: async () => {
      attempted += 1;
      throw new Error('private transport detail');
    },
  });
  await assert.rejects(interrupted.callTool('add_team_task', {}), /Check Activity before running/);
  assert.equal(attempted, 1);
});

test('refreshes after an unauthorized response but leaves write retries to the user', async () => {
  const paths = [];
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/api/oauth/token') return response(grant(renewedToken));
      if (options.headers.authorization === `Bearer ${accessToken}`) return response({}, 401);
      return response(toolAnswer(1, { added: true }));
    },
  });
  await assert.rejects(client.callTool('add_team_task', {}), /refreshed your connection/);
  assert.deepEqual(paths, ['/api/mcp', '/api/oauth/token']);
  assert.deepEqual(await client.callTool('add_team_task', {}), { isError: false, result: { added: true } });
  assert.deepEqual(paths, ['/api/mcp', '/api/oauth/token', '/api/mcp']);
});

test('discard a tool response if its workspace was disconnected while the request was running', async () => {
  let entered;
  let complete;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const pending = new Promise((resolve) => { complete = resolve; });
  const { client } = fixture({
    saved: storedSecret(),
    fetchImpl: async (url) => {
      if (url.endsWith('/api/oauth/revoke')) return response({});
      entered();
      return pending;
    },
  });
  const call = client.callTool('get_queue', {}, { readOnly: true });
  await waiting;
  await client.disconnect();
  complete(response(toolAnswer(1, { due: 1, people: [{ name: 'Old workspace' }] })));
  await assert.rejects(call, /Orion was disconnected/);
});
