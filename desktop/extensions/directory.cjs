'use strict';

// Orion web routes are fixed here so a renderer cannot open arbitrary URLs.
// Browser sign-in determines the firm for every web workflow.
const entries = [
  { id: 'seal', title: 'Seal · Document sharing', keywords: 'DocSend document sending signatures', category: 'Legal', description: 'Prepare private signing links, manage templates, and track signed copies.', path: '/app/legal' },
  { id: 'seal-send', title: 'Prepare a document', category: 'Legal', description: 'Upload a document and prepare a signature request for review.', path: '/app/legal/send' },
  { id: 'interns', title: 'MIT I-Corps internship', category: 'People', description: 'Run local discovery, GitHub checks and reminders for each firm.', view: 'interns' },
  { id: 'interns-web', title: 'Hosted intern program', category: 'People', description: 'Track discovery interviews, assigned GitHub repositories, recap sheets, and final readouts.', path: '/app/hats/people/interns' },
  { id: 'onboarding', title: 'Team onboarding', category: 'People', description: 'Use the welcome guide, share setup links, and follow the first-month plan.', path: '/app/hats/people/onboarding' },
  { id: 'hiring', title: 'Hiring', category: 'People', description: 'Manage applicants and start an onboarding track when a hire is confirmed.', path: '/app/hats/people/hiring' },
  { id: 'leads', title: 'Leads and contacts', keywords: 'lead gen lead generation prospecting', category: 'Revenue', description: 'Build your prospect list from sourced contacts, imports, and marketing. Review contact history before outreach.', path: '/app/people' },
  { id: 'import-people', title: 'Import contacts into Orion', category: 'Revenue', description: 'Preview and import CSV or Excel, deduplicate records, and choose a customer or investor list.', path: '/app/people/import' },
  { id: 'outbound', title: 'Outbound campaigns', category: 'Revenue', description: 'Review recipients and message drafts, then use Orion’s campaign approval and pause controls.', path: '/app/outbound' },
  { id: 'fundraising', title: 'Investor pipeline', category: 'Revenue', description: 'Manage investor contacts and download the investor sheet.', path: '/app/raise' },
  { id: 'marketing', title: 'Marketing', category: 'Revenue', description: 'Run marketing tests and review campaign results.', path: '/app/marketing' },
  { id: 'firm-setup', title: 'Firm setup', category: 'Operations', description: 'Set the firm name and site for the account signed in to Orion.', path: '/onboarding' },
  { id: 'approvals', title: 'Approvals', category: 'Operations', description: 'Review proposed actions in the current Orion account.', path: '/app/approvals' },
  { id: 'accounting', title: 'Accounting', category: 'Operations', description: 'Manage invoices and inspect billing, costs, and statements.', path: '/app/accounting' },
  { id: 'accounting-taxes', title: 'Quarterly financials and estimated taxes', keywords: 'tax taxes quarterly q1 q2 q3 q4 estimated set-aside statements', category: 'Operations', description: 'See the year by quarter, what to set aside for estimated taxes, and which payments are marked.', path: '/app/accounting/statements?kind=year#taxes' },
  { id: 'plan', title: 'Planning and research evidence', keywords: 'literature review lit gen', category: 'Operations', description: 'Review the firm’s plans and any research evidence available to that account.', path: '/app/plan' },
  { id: 'integrations', title: 'Assistant integrations', category: 'Operations', description: 'Connect and manage assistants for the signed-in account.', path: '/app/integrations' },
  { id: 'firm-files', title: 'Firm CSV library', category: 'Local', description: 'Keep source lists separate by firm. Export a list for import into the matching Orion account.', view: 'firms' },
  { id: 'pipeline', title: 'Pipeline CSV reviews', category: 'Local', description: 'Generate or schedule a review of your local sales pipeline.', view: 'pipeline' },
  { id: 'systems', title: 'Systems monitoring', category: 'Local', description: 'Inspect this Mac’s compute capacity and Katmai USB observations.', view: 'systems' },
  { id: 'wam', title: 'WAM Studio', category: 'Local', description: 'Train and evaluate local world-action models from JSONL transitions.', view: 'training' },
];

function listDirectory() {
  return entries.map(({ path, ...entry }) => ({ ...entry, opensWeb: Boolean(path) }));
}

function directoryPath(id) {
  return entries.find(entry => entry.id === id)?.path;
}

module.exports = { listDirectory, directoryPath };
