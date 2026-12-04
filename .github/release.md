# Factory dashboard releases

The **Production release** workflow follows successful checks on `main`. It stages the checked-out commit in Vercel, checks the dashboard manifest, then promotes that deployment and verifies the public domain points to it. GitHub's run summary links the deployment and records the full commit. A rerun for an older commit skips promotion.

## Enable GitHub releases

1. Create a `production` GitHub Actions environment restricted to `main`. Store a dedicated Vercel access token for the project team in its `VERCEL_TOKEN` secret.
2. Set the GitHub Actions variable `FACTORY_VERCEL_RELEASE_CONFIG` to your private deployment manifest. See [the example](vercel-release.example.json). For an existing installation, use its current manifest so the release target stays the same.
3. Keep Vercel Git auto-deploy disabled. Run **Production release** on `main` with **stage only** checked. The workflow tests the protected deployment with the Vercel CLI, which creates a project Automation Bypass when needed. The live deployment stays on its current revision during this check.
4. Once that check passes, set the repository variable `VERCEL_RELEASE_ENABLED` to `true`. Run again with **stage only** unchecked to release the current commit. Later successful changes to the app release after CI.

For a failed build, inspect the linked deployment or rerun the workflow on the current revision. If production verification fails after promotion, use Vercel to restore the last verified deployment, then fix and release from `main`.

Install or update the runner separately using the [setup guide](../docs/setup.md).

## Publish the open-source repository

The private repository’s history includes internal proof and deployment configuration. Seed the public repository from the reviewed source tree using `git archive --format=zip --prefix=software-factory/ -o software-factory-public-source.zip HEAD`. This includes tracked release files and omits Git history and local state. Enable GitHub private vulnerability reporting on the public repository so the instructions in [SECURITY.md](../SECURITY.md) work.
