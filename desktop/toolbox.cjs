'use strict';

const groups = new Map([
  ['Sales', ['sales', 'get_scoreboard get_queue get_outbound_monitor save_draft record_send record_linkedin_send record_reply stage_outbound_campaign prepare_agent_campaign outbound_campaign_status campaign_email claim_approved_email get_pending_email_receipts']],
  ['Customers', ['customers', 'find_people get_person add_people update_person']],
  ['Calls', ['calls', 'run_next_call record_meeting sync_customer_booking claim_meeting_recap record_recap_receipt']],
  ['Fundraising', ['raise', 'get_raise add_raise_paths save_raise_message record_connector_ask record_raise_progress']],
  ['People', ['people-work', 'get_team get_team_work add_team_task update_team_task']],
  ['Marketing', ['marketing', 'get_ad_test save_ad_copy']],
  ['Newsletters', ['newsletter', 'get_newsletter save_newsletter_draft']],
  ['Legal', ['legal', 'get_seal prepare_signature']],
  ['Accounting', ['accounting', 'get_books get_statements billing_status create_payment_request get_payment_request list_payment_requests']],
  ['Planning', ['plan', 'get_plan compare_options']],
  ['Approvals', ['approvals', 'propose_action get_approvals record_outcome']],
  ['Improvements', ['improve', 'get_pace get_scorecard get_improvements propose_improvement record_change']],
  ['Operations', ['operations', 'get_firm_brief get_playbook remember search_firm start_shift end_shift']],
]);
const landing = new Map([...groups].flatMap(([category, [target, words]]) =>
  words.split(' ').map(name => [name, { category, workspaceTarget: target }])));
landing.set('run_next_call', { category: 'Calls', workspaceTarget: 'approvals' });
landing.set('start_shift', { category: 'Operations', workspaceTarget: 'shifts' });
landing.set('end_shift', { category: 'Operations', workspaceTarget: 'shifts' });

// Actions that prepare work or change internal records. Provider claims and evidence
// recording use their source workflow, where the actual delivery or evidence is available.
const internalWrites = new Set([
  'add_people', 'update_person', 'save_draft', 'stage_outbound_campaign',
  'add_raise_paths', 'save_raise_message', 'prepare_agent_campaign',
  'add_team_task', 'update_team_task', 'save_ad_copy', 'save_newsletter_draft',
  'prepare_signature', 'remember', 'propose_action', 'propose_improvement',
  'start_shift', 'end_shift', 'create_payment_request',
]);
// Seal can take a 3 MB PDF encoded as base64, plus its JSON fields.
const MAX_ARGS_BYTES = 4_100_000;

function describe(tool) {
  const { annotations, name } = tool;
  const read = annotations?.readOnlyHint === true && annotations.destructiveHint === false && annotations.openWorldHint === false;
  const approvedWrite = annotations?.readOnlyHint === false && annotations.destructiveHint === false && (
    (annotations.openWorldHint === false && internalWrites.has(name))
    || (annotations.openWorldHint === true && name === 'run_next_call')
  );
  return {
    ...tool,
    ...(landing.get(name) ?? { category: 'Other', workspaceTarget: 'integrations' }),
    execution: read ? 'read' : approvedWrite ? 'confirm' : 'workspace',
  };
}

function publicError(message) {
  return Object.assign(new Error(message), { publicMessage: message });
}

function createToolbox({ client, currentState, confirm }) {
  let generation = 0;
  let tools = new Map();
  let invoking = false;

  async function requireConnection(expected = generation) {
    const state = await currentState();
    if (state.mode !== 'connected' || !state.connection.connected || generation !== expected) {
      throw publicError('Connect to your Orion workspace in Settings to use tools.');
    }
  }

  return {
    invalidate() {
      generation += 1;
      tools.clear();
    },
    async listTools() {
      const expected = generation;
      await requireConnection(expected);
      const catalog = (await client.listTools()).map(describe);
      await requireConnection(expected);
      tools = new Map(catalog.map(tool => [tool.name, tool]));
      return catalog;
    },
    async runTool(name, input, { signal } = {}) {
      const expected = generation;
      await requireConnection(expected);
      if (invoking) throw publicError('Wait for the current tool run to finish.');
      const tool = typeof name === 'string' ? tools.get(name) : undefined;
      if (!tool) throw publicError('Refresh Tools and choose a tool from the workspace catalog.');
      if (tool.execution === 'workspace') throw publicError('Open this tool’s workflow in Orion to use it.');
      if (!input || Object.getPrototypeOf(input) !== Object.prototype) throw publicError('Tool arguments must be a JSON object.');
      let encoded;
      try {
        encoded = JSON.stringify(input);
      } catch {
        throw publicError('Tool arguments must be valid JSON.');
      }
      if (Buffer.byteLength(encoded) > MAX_ARGS_BYTES) throw publicError('Tool arguments are too large.');
      const args = JSON.parse(encoded);
      invoking = true;
      try {
        if (signal?.aborted) return { canceled: true };
        if (tool.execution === 'confirm' && !await confirm(tool, args, { signal })) return { canceled: true };
        await requireConnection(expected);
        if (signal?.aborted) return { canceled: true };
        if (signal?.aborted) return { canceled: true };
        const result = await client.callTool(name, args, { readOnly: tool.execution === 'read' });
        await requireConnection(expected);
        return result;
      } finally {
        invoking = false;
      }
    },
  };
}

module.exports = { createToolbox };
