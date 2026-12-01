# Orion AI Desktop · Beta

Orion AI Desktop is the business operations app for macOS. It runs a daily Orion workspace review, collects the exceptions in one queue, keeps a receipt for each run, and runs each firm's intern program. Connect your Orion account in Settings to review your own workspace.

## Daily review

| Check | What the desktop prepares |
| --- | --- |
| Sales | Follow-ups currently due in the Orion outbound queue |
| Accounting | Overdue invoice and invoice-preparation exceptions |
| People | Work that needs attention |
| Marketing | The current ad test to review |
| Operations | Paused assistant work or stuck activity |
| Approvals | Proposed actions waiting for a decision |

Use **Run review** to start a run. To automate it, enable the daily schedule in Settings. The selected workspace runs at the saved local time while the app is open, including when its window is closed on macOS. If the Mac is asleep or the app was quit, the next launch or wake runs the latest missed occurrence.

A failed check is recorded as unavailable. A partial or failed run lets you distinguish a service outage from a clean review. **Mark reviewed** clears the desktop reminder. Open the Orion workspace to perform the action or update the original record. The connected review uses a fixed list of Orion read tools. The desktop stores de-identified review details and receipts on this Mac, and workspace credentials are encrypted with macOS Keychain-backed storage. Disconnecting clears the local connected queue and schedule.

## Command line

The same review runs without opening the window. From this checkout, after `npm ci`:

```sh
node bin/orion review
node bin/orion status
node bin/orion automate --at 09:00
```

Run `orion connect` to sign in before using `orion review`. `orion automate` runs the signed-in review and installs a daily agent. The review holds the queue for a person. The command does not send, charge, book, or record ARR.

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

The beta provides ad hoc signed macOS builds, unsigned Windows installers, and Linux AppImage and Debian packages. Linux account sign-in requires a supported secret service. Desktop CLI control is available on macOS and Linux. The app uses the existing Orion OAuth and MCP endpoints on `orionaiapp.com`. The test suite uses local simulation and mocked authorization. Authenticated production verification requires the owner's consent in Orion.

The shell and connection cues follow the Katmai desktop app. The separate workflow runner, review queue, and run receipts follow BoxBox Sky Canvas. The next automation tranche is to save internal drafts and assign routine work through Orion after each workflow has explicit policy, idempotent execution, and an audit receipt. Outbound sends, invoice dispatch, payments, and legal commitments go through Orion's existing approval and provider paths.

## Local tools

- **Pipeline CSV** imports up to 250 local records using `company,contact,stage,last_contacted_at`. Available stages are lead, qualified, proposal, won, and lost. Dates are YYYY-MM-DD or blank. The review produces prioritized follow-ups and a downloadable receipt. Keep approval on or enable automatic reporting with its own schedule. The local pipeline is independent of the connected review and stays on this Mac.
- **Systems** records CPU, memory, storage, and passive Katmai USB inventory. Enable 15-minute sampling to keep a rolling record while Orion runs. Katmai candidates are based on USB descriptors. Firmware qualification remains in the Katmai station.
- **WAM Studio** trains a local action-conditioned transition model from JSONL. Each row includes `state` and `nextState` objects with matching numeric fields and an `action` string. Import a dataset, compare held-out error to a no-change baseline, and export your checkpoint. The latest checkpoint survives restart. Cloud execution and video or robot trajectory training require additional adapters.

The consolidated 0.2 build keeps the existing app identity and local connected review profile. The local tools have their own files in that profile. Each desktop installation starts with a fresh local profile.

## Workflows, connected tools, and firm files

The **Workflows** directory opens Orion's existing Seal, MIT I-Corps internships, onboarding, hiring, People, contact import, outbound, fundraising, marketing, accounting, planning and approvals workflows in the browser. Orion web uses the browser's signed-in firm. The internship workspace holds the standard three-week program, discovery goal, GitHub assignment and recap. Seal handles private signing links and signed copies.

**Connected tools** lists the tools advertised by the Orion account authorized in desktop Settings. The desktop confirms supported write actions and leaves provider sends or evidence collection in the corresponding Orion workflow. A connected mailbox and owner-approved campaign are required by Orion's outbound flow.

**Firm files** saves up to 64 CSVs per local firm, each up to 2 MiB, and exports an exact copy for the browser contact importer. Files stay in the desktop profile. Selecting a local CSV library does not change the browser account or the desktop OAuth grant. Check the signed-in web firm before importing contacts. Use the People workflow for known leads and contact intake, and the Outbound workflow for recipient and copy review.

Version 0.5 is packaged for Apple Silicon and Intel Mac, Windows x64, and Linux x64. Verification covers the local file store and simulated connected-tool flows. Browser entry points follow the current Orion repository and signed-out redirects. Authenticated production actions are outside automated verification.

## Intern program

**Interns** runs a standard three-week program for each firm while Orion is open: 12 customer discovery interviews (four a week), a push to the assigned repository at least every two days, five lessons each Friday, and a five-minute readout on the last weekday. Adding the first intern starts the program; **Pause** stops every check and post until you resume.

What Orion does on its own:

| When | Orion |
| --- | --- |
| Every 15 minutes | Checks the assigned repository for the intern's pushes and for issues they opened with the interview label (default `interview`), which count as logged interviews |
| First day, 9am | Posts a welcome that explains the program and tags the intern |
| 72 hours without a push | Posts a friendly nudge tagging the intern. The clock starts at the assignment, so a missing first push is nudged too |
| 7 days without a push | Posts a check-in that tags the intern and you, adds it to **Needs you**, and offers an email draft with your CC list |
| Fridays, 3pm | Posts a week wrap with interview progress and asks for five lessons, and sends you a one-line digest |
| Two weekdays before the readout | Reminds the intern what to cover and adds the readout to **Needs you** |
| After the readout | Adds the recap to **Needs you**; **Copy recap** and **Save recap** produce a Markdown summary of interviews, asks, pushes and onboarding |

Nudges wait for 8am to 9pm on this computer. A push that arrives first cancels a queued nudge. Messages go to the firm's Discord or Slack incoming webhook, which is stored encrypted with the system credential store and never shown again in full. Outages are retried up to five times; a rejected webhook goes to **Needs you**. Without a team channel, nudges come to you instead.

**Needs you** lists only what needs a person, across all firms: seven-day check-ins, nudges Orion couldn't post, a missing team channel, GitHub access problems that persist for 45 minutes, readouts, unfinished onboarding (NDA, GitHub access, team chat), completed programs, and interns without a chat ID. The count appears on the Interns tab and the Overview.

Each intern has an onboarding checklist, a log of every message Orion posted, interview asks with results (yes, no or pending) for the scoreboard, and **Edit**, **End program** and **Remove**. Changing the repository, GitHub username or start date starts a fresh push record for the new assignment.

Orion reads GitHub through the local GitHub CLI. Run `gh auth login` with an account that can see each assigned repository; **Check GitHub setup** confirms the sign-in and access. GitHub's activity feed can lag or omit events, so Orion reports unreadable or incomplete evidence instead of treating it as a quiet period. On macOS and Windows, **Open Orion at login** keeps the program running after a restart.

Drive the same program from terminal:

```sh
orion interns firms
orion interns new-firm --firm "Katmai"
orion interns add --firm "Katmai" --name "Intern Name" --repo owner/repo --github github-login --start YYYY-MM-DD \
  --email intern@example.edu --discord DISCORD_USER_ID
orion interns needs
orion interns status --firm "Katmai"
orion interns interview --firm "Katmai" --id INTERN_ID --date YYYY-MM-DD --outcome "Seed founder" --ask trial --result pending
orion interns settings --firm "Katmai" --manager-name "Your Name" --manager-discord YOUR_DISCORD_ID --cc hr@example.com
printf '%s' "$DISCORD_WEBHOOK_URL" | orion interns channel --firm "Katmai" --kind discord --url-stdin
orion interns test --firm "Katmai"
orion interns recap --firm "Katmai" --id INTERN_ID > recap.md
orion interns monitor --on

orion desktop tools
orion desktop call get_team_work --args '{}'
```

The running desktop owns the local control socket. Workspace tools use its connected Orion account and the same tool policy and confirmations as the desktop. The intern roster stays on this computer; **Open hosted intern program** opens the separate web roster with private intern links.
