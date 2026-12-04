# Factory task cutover

The hosted Control Room can use Neon Postgres for tasks, conversations, approvals, and private proof. The Mac runner keeps its worktrees and T3 checkpoints. The Control Room accepts commands through the existing Vercel queue. The runner commits each task change and command receipt in the same PostgreSQL write before acknowledging the delivery.

Neon proof has a 3 MiB limit per file and a 64 MiB total budget. The same file can be uploaded again without consuming more of that budget. The media endpoint requires the owner session or the existing runner ingest credential.

## Rehearse

1. Connect Neon to Development and set `FACTORY_DATABASE_URL` on a rehearsal deployment or local API. Leave the task backend in Linear mode and use an isolated command queue or keep the rehearsal runner disconnected from queue delivery.
2. Run `python3 runner/migrate_tasks.py` to reconcile the configured Linear projects with the Mac's run state.
3. Point `FACTORY_ENDPOINT` and the runner's ingest credential at the rehearsal API. Run `python3 runner/migrate_tasks.py --import-into-inactive-backend --backup /private/path/factory-rehearsal.json`. The import verifies the saved rows and copies linked media through the same API as new proof.
4. Verify a representative task in the Control Room on desktop and mobile. Exercise runner restart, command redelivery, reply, changed PR head, failing CI, and a successful merge on a test repository. Check that signed-out requests for private proof fail.

## Switch production

1. Deploy the release with `FACTORY_DATABASE_URL` set and Linear still active. Set `FACTORY_TASK_INTAKE_PAUSED=1` and deploy it before the final export. Let the old runner handle accepted queue commands, reconcile any leased deliveries, and stop the old runner.
2. Back up the local run file and the T3 state, retaining the original Linear workspace. Import the final state through the inactive hosted API with a fresh private backup path. Reconcile the counts, active review IDs and commit SHAs, conversation history, and attachments.
3. Deploy with `FACTORY_TASK_BACKEND=postgres` and intake still paused. Set `taskBackend` to `postgres` in the Mac runner's `cloud.json` and start the updated runner. Verify the hosted and runner task modes match, the expected tasks appear, and proof opens.
4. Re-enable intake. Complete an ordinary Control Room task before removing Linear setup or credentials. Keep an independent copy of the task database and proof, and test a restore.

If verification fails before reopening intake, keep intake paused and restore the previous release and Mac configuration. If actions were already accepted in PostgreSQL, reconcile those actions and any PR changes before returning ownership to Linear.
