'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createToolbox } = require('../desktop/toolbox.cjs');

const descriptor = (name, readOnlyHint, openWorldHint = false) => ({
  name, inputSchema: { type: 'object' }, annotations: { readOnlyHint, openWorldHint, destructiveHint: false },
});
const catalog = [
  descriptor('get_queue', true), descriptor('save_draft', false),
  descriptor('record_send', false), descriptor('claim_approved_email', false, true),
  descriptor('run_next_call', false, true), descriptor('new_write_tool', false),
];

function harness(confirm = async () => true) {
  let state = { mode: 'connected', connection: { connected: true } };
  const calls = [];
  const toolbox = createToolbox({
    currentState: async () => state,
    client: {
      listTools: async () => catalog,
      callTool: async (...args) => {
        calls.push(args);
        return { isError: false, result: { status: 'waiting_for_owner' } };
      },
    },
    confirm,
  });
  return { toolbox, calls, setState: next => { state = next; } };
}

test('discovers workspace tools and routes provider workflows and unreviewed writes to Orion', async () => {
  const { toolbox, calls } = harness();
  const listed = await toolbox.listTools();
  assert.deepEqual(listed.map(tool => tool.execution), ['read', 'confirm', 'workspace', 'workspace', 'confirm', 'workspace']);
  await assert.rejects(toolbox.runTool('claim_approved_email', {}), /workflow in Orion/);
  await assert.rejects(toolbox.runTool('unknown_tool', {}), /catalog/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await toolbox.runTool('get_queue', { limit: 5 }), {
    isError: false, result: { status: 'waiting_for_owner' },
  });
  assert.deepEqual(calls, [['get_queue', { limit: 5 }, { readOnly: true }]]);
});

test('confirms exact write arguments and forwards server approval state', async () => {
  const confirmed = [];
  const { toolbox, calls } = harness(async (tool, input) => {
    confirmed.push([tool.name, input]);
    return tool.name !== 'save_draft';
  });
  await toolbox.listTools();
  assert.deepEqual(await toolbox.runTool('save_draft', { body: 'Draft' }), { canceled: true });
  assert.deepEqual(calls, []);
  const outcome = await toolbox.runTool('run_next_call', { person_id: 'example' });
  assert.equal(outcome.result.status, 'waiting_for_owner');
  assert.deepEqual(confirmed, [['save_draft', { body: 'Draft' }], ['run_next_call', { person_id: 'example' }]]);
  assert.deepEqual(calls, [['run_next_call', { person_id: 'example' }, { readOnly: false }]]);
});

test('blocks writes after a workspace switch during confirmation', async () => {
  let toolbox;
  let switchMode;
  const h = harness(async () => {
    switchMode({ mode: 'demo', connection: { connected: true } });
    toolbox.invalidate();
    return true;
  });
  toolbox = h.toolbox;
  switchMode = h.setState;
  await toolbox.listTools();
  await assert.rejects(toolbox.runTool('save_draft', { body: 'Draft' }), /Connect to your Orion workspace/);
  assert.deepEqual(h.calls, []);
  await assert.rejects(toolbox.listTools(), /Connect to your Orion workspace/);
});
