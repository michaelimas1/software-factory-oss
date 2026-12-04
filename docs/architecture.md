# Architecture and operations

The Control Room accepts an operator’s task and displays its history. The runner owns state transitions, starts T3 sessions in separate Git worktrees, and opens a GitHub PR after an independent review. GitHub reports CI results and merges only if the requested SHA still matches. [System diagram](../README.md#how-it-works)

## Runner installation

The standard install runs on a Mac or Linux host. The Control Room listens on loopback port 4180 and T3 on loopback port 4388. Use the installer to sign into the Control Room. On Linux, reach it from your workstation through an SSH tunnel. The runner and dashboard share the project registry in `~/.software-factory/local`. The dashboard persists a command before acknowledging submission. The runner saves the applied receipt alongside the task before acknowledging delivery, so a restart can safely retry a command. [Setup guide](setup.md)

| Data | Location |
| --- | --- |
| Project registry and model preferences | `~/.software-factory/local/config.json` |
| Tasks, review history, approvals, and uploaded proof | `~/.software-factory/local/factory.sqlite` |
| Local runner and dashboard shared credential | `~/.software-factory/local/local-token`, mode `0600` |
| Worktrees, temporary evidence, logs, and T3 checkpoints | `~/.software-factory/local/` |
| GitHub and agent credentials | The runner account’s CLI sign-ins and credential stores |
| Published branches and PRs | GitHub |

The SQLite export includes uploaded evidence and its content identifiers. To resume a running agent session after moving machines, also preserve the worktree and the T3 data directory. Treat exports and the state directory as private. Factory sends task context to the selected provider through T3.

The registry maps each project to a repo, base branch, command, and required GitHub check names. A second provider is optional. The runner prefers a different provider for review when both are available and otherwise starts a fresh session. Optional usage readings and local pstack skills are independent of task execution. `publishTaskTitle` can be enabled per project for operators who want task titles in commit subjects and PR titles. Proof and task conversation stay in Factory either way.

The runner checks the PR’s repository, base branch, head branch, open state, required CI, and recorded approval. It asks GitHub for a direct squash merge conditional on the approved SHA. Choose branches whose protection rules allow that merge operation.

The runner uses available capacity readings before dispatching and can resume or move work when a provider pauses for quota. The standard install uses configured model names. On Linux, Claude’s optional macOS Keychain usage reader is unavailable. The runner can still use Claude Code and retry after a quota pause.

Set `retryVitestWorkerStart` to `true` for projects that use Vitest to retry the local check once if a test worker exits during startup. Assertion failures and repeated startup failures still block the task.

## Task triage and subscription capacity

Set `triageMode` in the operator's runner config. The setting applies to local and hosted runners.

| Mode | Behavior |
| --- | --- |
| `off` (default) | Uses the existing provider and model routing. |
| `shadow` | Records Jev's suggested effort, model class, readiness, and capacity decision beside the actual route and measured token usage. Dispatch follows the existing policy. |
| `enforce` | Uses those recommendations to select a model, ask for missing product decisions, investigate unknown repo facts, and queue stages that need more quota. |

Shadow and enforce modes use a Vercel AI Gateway credential. On macOS, store it in Keychain under `software-factory-jev-vercel`. On Linux, save it in the runner’s `~/.software-factory/local/jev-token` as a regular file with mode `0600`. Jev receives bounded excerpts from the task, replies, and stage summaries through AI Gateway. Factory removes URLs and excludes attachment contents. If Jev is unavailable, the runner uses the configured model and an unknown effort estimate. It reuses an assessment until the stage, round, or inputs change. Compare the estimates and measured outcomes in **Model routing** before switching to enforce.

An investigation has an eight-minute timeout. The runner checks that the worktree and commit stayed clean before using its findings.

Enforce mode protects an interactive reserve of 15 percentage points by default. Set `interactiveReservePercent` from 0 to 60 in the same config. The runner checks every reported quota window and allows 5, 15, or 30 points for small, medium, and large stages. Unknown effort uses 15 points. It accounts for stages already assigned to the provider. When a provider has no usage readings, automatic dispatch is limited to one small stage at a time.

The task shows why it is waiting and the next expected check. The runner rechecks when it polls, including after waking or restarting. **Run now** can spend the reserve for the current stage. Reported provider limits and cooldowns still apply. Provider percentages can also change outside Factory while a stage is running.

Upgrade the runner and dashboard before enabling enforce mode so the Control Room can accept **Run now**. Changing the runner config takes effect after the runner restarts.

## Hosted Control Room

The hosted mode uses Vercel, Google sign-in, Vercel Queues, and PostgreSQL for task state and proof. Set the deployment's environment using [.env.example](../.env.example). Set `FACTORY_PROJECTS_JSON` to the runner registry's `projects` object, and `FACTORY_ORIGINS` to the complete list of sign-in origins. Keep `INGEST_TOKEN` in Vercel and the matching credential in the runner Mac's Keychain under `software-factory-ingest`. Google OAuth secrets, session signing, the PostgreSQL URL, and the Blob credential used by legacy merge reporting live in Vercel environment settings. Optional Jev routing uses the Mac Keychain service `software-factory-jev-vercel`. GitHub Actions stores its deployment credential in the production environment's `VERCEL_TOKEN` secret.

For an existing installation, set the new hosted variables and release configuration before deploying. On the Mac, `python3 runner/install.py --t3` copies the installed registry out of the application directory on first upgrade and refreshes the existing services. Back up the active runner state before upgrading. Local setup uses separate services and storage and can be tried on the same Mac.

If you use the optional GitHub merge reporting workflow, set `FACTORY_MERGE_URL` to the hosted `/api/merge` endpoint. Set a dedicated `FACTORY_MERGE_REPORT_TOKEN` in both GitHub Actions and Vercel. If a previous workflow had the runner's `INGEST_TOKEN`, rotate that runner credential and remove the old Actions secret.

Legacy Linear installations keep their existing Keychain entries and state. See the [task cutover guide](task-cutover.md) for moving them to PostgreSQL and the [release runbook](../.github/release.md) for hosted deployments.

### Connect ChatGPT to the hosted Factory

Create a custom app in ChatGPT's developer mode. Use your hosted endpoint, for example `https://factory.example.com/api/mcp`, and choose OAuth with Client ID Metadata (CIMD). Sign in with the Google account configured as `FACTORY_OWNER_EMAIL` and approve the connection. The consent screen grants ticket creation and read access. Existing approval and merge controls stay in the Control Room.

| Tool | What it does |
| --- | --- |
| `list_projects` | Lists the configured project names. |
| `create_ticket` | Queues a ticket and returns a request ID for tracking. Reuse the same UUID v4 and inputs to retry a submission. |
| `list_tickets` | Lists recently updated tickets, with project and status filters. |
| `get_ticket` | Looks up a request ID or ticket identifier and includes the latest update, review summary, and PR link when available. |

A queued request becomes visible after the runner picks it up. OAuth uses the hosted Google sign-in and PostgreSQL configuration. On first use, the OAuth exchange creates a table to prevent reused codes or refresh tokens. For clients that support custom bearer headers, a dedicated `FACTORY_MCP_TOKEN` in Vercel is optional. ChatGPT uses OAuth.
