# Contributing

Thanks for helping. Small, focused pull requests are the easiest to review.

## Set up

1. Install Node.js 22.13+, Python 3.9+, and the GitHub CLI.
2. Run `npm ci`.
3. Run the checks:

   ```sh
   npm test
   python3 -m unittest discover -s runner
   ```

You do not need T3, Codex, or Claude Code to run the tests.

## Pull requests

- Keep one change per pull request.
- Add or update a test for each behavior change.
- Describe what changed and how you checked it.
- Do not commit credentials, `.env` files, or personal configuration.

## Rules the code must keep

- The runner merges only the commit that the owner approved, and only after CI passes.
- Only the authenticated operator can approve.
- Proof files stay private.

If a change touches one of these rules, say so in the pull request.
