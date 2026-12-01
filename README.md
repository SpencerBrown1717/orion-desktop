# Orion AI Desktop · Beta

Orion AI Desktop is the business operations app for macOS. It runs a daily Orion workspace review, collects the exceptions in one queue, and keeps a receipt for each run. It starts in Demo with sample records. In Settings, select Orion workspace and connect in your default browser to review your own workspace.

## Daily review

| Check | What the desktop prepares |
| --- | --- |
| Sales | Follow-ups currently due in the Orion outbound queue |
| Accounting | Overdue invoice and invoice-preparation exceptions |
| People | Work that needs attention |
| Marketing | The current ad test to review |
| Operations | Paused assistant work or stuck activity |
| Approvals | Proposed actions waiting for a decision |

Use **Run review** to start a run. To automate it, enable the daily schedule in Settings. The selected workspace runs at the saved local time while the app is open, including when its window is closed on macOS. If the Mac is asleep or the app was quit, the next launch or wake runs the latest missed occurrence. Demo and connected mode have separate schedules, queues and receipts. They can be reviewed independently by switching modes.

A failed check is recorded as unavailable. A partial or failed run lets you distinguish a service outage from a clean review. **Mark reviewed** clears the desktop reminder. Open the Orion workspace to perform the action or update the original record. The connected review uses a fixed list of Orion read tools. The desktop stores de-identified review details and receipts on this Mac, and workspace credentials are encrypted with macOS Keychain-backed storage. Disconnecting clears the local connected queue and schedule.

## Command line

The same review runs without opening the window. From this checkout, after `npm ci`:

```sh
node bin/orion review
node bin/orion status
node bin/orion automate --at 09:00
```

`orion review` uses the sample book until `orion connect` finishes browser sign-in. `orion automate` runs that review now and installs a daily agent. A connected daily run reads the live Orion workspace. Sample and live runs both hold the queue for a person. The command does not send, charge, book, or record ARR.

Install the command for this account:

```sh
sh scripts/install-cli.sh
"$HOME/.local/bin/orion" status
```

The public download page is [orionai.co/download](https://orionai.co/download/). Releases are on [orion-desktop](https://github.com/SpencerBrown1717/orion-desktop/releases/latest).

## Build and verify

Run from this directory on macOS with Node 24.

```sh
npm ci
npx --no-install install-electron
npm test
npm run smoke
npm run pack:mac -- --arm64
```

The macOS build is ad hoc signed for local use. Distribution to other Macs requires Developer ID signing and notarization. The app uses the existing Orion OAuth and MCP endpoints on `orionaiapp.com`. The test suite uses local simulation and mocked authorization. Authenticated production verification requires the owner's consent in Orion.

The shell and connection cues follow the Katmai desktop app. The separate workflow runner, review queue, and run receipts follow BoxBox Sky Canvas. The next automation tranche is to save internal drafts and assign routine work through Orion after each workflow has explicit policy, idempotent execution, and an audit receipt. Outbound sends, invoice dispatch, payments, and legal commitments go through Orion's existing approval and provider paths.
