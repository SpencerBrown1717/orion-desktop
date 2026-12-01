'use strict';

const { parseArgs } = require('node:util');

const help = `Orion Interns CLI · uses the running desktop and its local program

  orion interns firms
  orion interns status --firm NAME
  orion interns add --firm NAME --name NAME --repo OWNER/REPO --github LOGIN --start YYYY-MM-DD
  orion interns interview --firm NAME --id ID --date YYYY-MM-DD [--outcome OUTCOME] [--notes NOTE]
  orion interns check --firm NAME --id ID
  orion interns ack --firm NAME --id REMINDER_ID
  orion interns monitor [--on|--off]

Results are JSON. Create local firms in Desktop → Firm files or supply a firm name when adding an intern.
`;

const commands = {
  firms: { method: 'internsFirms', options: {} },
  status: { method: 'internsState', options: { firm: 'firmName' } },
  add: { method: 'internsAdd', options: { firm: 'firmName', name: 'name', repo: 'repository', github: 'actor', start: 'startsAt' } },
  interview: { method: 'internsLogInterview', options: { firm: 'firmName', id: 'internId', date: 'occurredAt', notes: 'notes', outcome: 'outcome' } },
  check: { method: 'internsCheck', options: { firm: 'firmName', id: 'internId' } },
  ack: { method: 'internsHandle', options: { firm: 'firmName', id: 'reminderId' } },
  monitor: { method: 'internsMonitoring', options: {} },
};

async function internCommand(args, call) {
  const [command, ...rest] = args;
  if (!command || command === 'help' || args.includes('--help')) {
    console.log(help.trim());
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(help.trim());
  const spec = commands[command];
  const options = Object.fromEntries(Object.keys(spec.options).map(name => [name, { type: 'string' }]));
  options.json = { type: 'boolean' };
  if (command === 'monitor') {
    options.on = { type: 'boolean' };
    options.off = { type: 'boolean' };
  }
  const { values } = parseArgs({ args: rest, options });
  if (values.on && values.off) throw new Error('Choose --on or --off.');
  const required = Object.keys(spec.options).filter(name => !['firm', 'notes', 'outcome'].includes(name));
  for (const name of required) {
    if (!values[name]?.trim()) throw new Error('Specify --' + name + '. See orion interns --help.');
  }
  const params = Object.fromEntries(Object.entries(spec.options)
    .filter(([option]) => values[option] !== undefined)
    .map(([option, key]) => [key, values[option]]));
  const result = command === 'monitor' && (values.on || values.off)
    ? await call('internsSetMonitoring', { enabled: Boolean(values.on) })
    : await call(spec.method, params);
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { internCommand };
