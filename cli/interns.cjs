'use strict';

const { parseArgs } = require('node:util');

const help = `Orion Interns CLI · runs through the open desktop app and its local program

  orion interns firms
  orion interns new-firm --firm NAME
  orion interns status --firm NAME
  orion interns needs                     What needs you across every firm
  orion interns add --firm NAME --name NAME --repo OWNER/REPO --github LOGIN --start YYYY-MM-DD
                    [--email EMAIL] [--discord USER_ID] [--slack MEMBER_ID]
  orion interns edit --firm NAME --id ID [--name] [--repo] [--github] [--start] [--email] [--discord] [--slack]
  orion interns end --firm NAME --id ID
  orion interns remove --firm NAME --id ID
  orion interns onboard --firm NAME --id ID --step nda|github|chat|welcome [--undo]
  orion interns interview --firm NAME --id ID --date YYYY-MM-DD [--outcome TEXT] [--notes TEXT]
                    [--ask pilot|trial|account|meeting|intros|other] [--result yes|no|pending]
  orion interns ask --firm NAME --id ID --interview INTERVIEW_ID [--ask ASK] [--result yes|no|pending]
  orion interns check --firm NAME --id ID
  orion interns ack --firm NAME --id REMINDER_ID
  orion interns dismiss --firm NAME --need NEED_ID
  orion interns settings --firm NAME [--auto-post on|off] [--manager-name NAME] [--manager-email EMAIL]
                    [--manager-discord USER_ID] [--manager-slack MEMBER_ID] [--cc EMAIL,EMAIL] [--label LABEL]
  orion interns channel --firm NAME --kind discord|slack (--url-stdin | --clear)
  orion interns test --firm NAME [--kind discord|slack]
  orion interns recap --firm NAME --id ID     Print the readout recap as Markdown
  orion interns email --firm NAME --id ID [--reminder REMINDER_ID]
  orion interns github                    GitHub CLI sign-in and repository access
  orion interns monitor [--on|--off]

Results are JSON. Pipe a webhook address to --url-stdin so it stays out of your shell history.
`;

// option name → [request field, required]
const commands = {
  firms: { method: 'internsFirms', options: {} },
  'new-firm': { method: 'internsCreateFirm', options: { firm: ['firmName', true] } },
  status: { method: 'internsState', options: { firm: ['firmName'] } },
  needs: { method: 'internsNeeds', options: {} },
  add: {
    method: 'internsAdd',
    options: {
      firm: ['firmName'], name: ['name', true], repo: ['repository', true], github: ['actor', true], start: ['startsAt', true],
      email: ['email'], discord: ['discordId'], slack: ['slackId'],
    },
  },
  edit: {
    method: 'internsEdit',
    options: {
      firm: ['firmName'], id: ['internId', true], name: ['name'], repo: ['repository'], github: ['actor'], start: ['startsAt'],
      email: ['email'], discord: ['discordId'], slack: ['slackId'],
    },
  },
  end: { method: 'internsEnd', options: { firm: ['firmName'], id: ['internId', true] } },
  remove: { method: 'internsRemove', options: { firm: ['firmName'], id: ['internId', true] } },
  onboard: { method: 'internsOnboard', options: { firm: ['firmName'], id: ['internId', true], step: ['step', true] }, flags: ['undo'] },
  interview: {
    method: 'internsLogInterview',
    options: {
      firm: ['firmName'], id: ['internId', true], date: ['occurredAt', true], outcome: ['outcome'], notes: ['notes'],
      ask: ['ask'], result: ['askResult'],
    },
  },
  ask: {
    method: 'internsUpdateInterview',
    options: { firm: ['firmName'], id: ['internId', true], interview: ['interviewId', true], ask: ['ask'], result: ['askResult'] },
  },
  check: { method: 'internsCheck', options: { firm: ['firmName'], id: ['internId', true] } },
  ack: { method: 'internsHandle', options: { firm: ['firmName'], id: ['reminderId', true] } },
  dismiss: { method: 'internsDismiss', options: { firm: ['firmName'], need: ['needId', true] } },
  settings: {
    method: 'internsSaveSettings',
    options: {
      firm: ['firmName'], 'auto-post': ['autoPost'], 'manager-name': ['managerName'], 'manager-email': ['managerEmail'],
      'manager-discord': ['managerDiscordId'], 'manager-slack': ['managerSlackId'], cc: ['ccEmails'], label: ['interviewLabel'],
    },
  },
  channel: { method: 'internsSetChannel', options: { firm: ['firmName'], kind: ['kind', true] }, flags: ['url-stdin', 'clear'] },
  test: { method: 'internsTestChannel', options: { firm: ['firmName'], kind: ['kind'] } },
  recap: { method: 'internsRecap', options: { firm: ['firmName'], id: ['internId', true] } },
  email: { method: 'internsEmailDraft', options: { firm: ['firmName'], id: ['internId', true], reminder: ['reminderId'] } },
  github: { method: 'internsGithubSetup', options: {} },
  monitor: { method: 'internsMonitoring', options: {}, flags: ['on', 'off'] },
};

async function readStdin(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 4096) throw new Error('The webhook address is too long.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function internCommand(args, call, { stdin = process.stdin } = {}) {
  const [command, ...rest] = args;
  if (!command || command === 'help' || args.includes('--help')) {
    console.log(help.trim());
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(help.trim());
  const spec = commands[command];
  const options = Object.fromEntries(Object.keys(spec.options).map(name => [name, { type: 'string' }]));
  for (const flag of spec.flags ?? []) options[flag] = { type: 'boolean' };
  options.json = { type: 'boolean' };
  const { values } = parseArgs({ args: rest, options });
  for (const [name, [, required]] of Object.entries(spec.options)) {
    if (required && !values[name]?.trim()) throw new Error('Specify --' + name + '. See orion interns --help.');
  }
  const params = Object.fromEntries(Object.entries(spec.options)
    .filter(([option]) => values[option] !== undefined)
    .map(([option, [key]]) => [key, values[option]]));

  if (command === 'monitor') {
    if (values.on && values.off) throw new Error('Choose --on or --off.');
    const result = values.on || values.off
      ? await call('internsSetMonitoring', { enabled: Boolean(values.on) }) : await call(spec.method, {});
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'onboard') params.done = !values.undo;
  if (command === 'settings' && params.autoPost !== undefined) {
    if (!['on', 'off'].includes(params.autoPost)) throw new Error('Use --auto-post on or off.');
    params.autoPost = params.autoPost === 'on';
  }
  if (command === 'channel') {
    if (Boolean(values['url-stdin']) === Boolean(values.clear)) throw new Error('Use --url-stdin or --clear for the webhook address.');
    params.url = values.clear ? null : await readStdin(stdin);
  }
  const result = await call(spec.method, params);
  if (command === 'recap' && !values.json) {
    process.stdout.write(result.markdown);
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { internCommand };
