# Security policy

Software Factory can push code and merge pull requests. Treat a security bug in it as serious.

## Report a vulnerability

Do not open a public issue. Use GitHub's private vulnerability reporting on this repository (Security tab, then "Report a vulnerability").

Include the affected version or commit, the steps to reproduce, and the impact. You will get a reply within 7 days.

## In scope

- Approving or merging without the owner's verified approval
- Merging a commit other than the approved one, or before CI passes
- Reading proof files, tasks, or credentials without signing in
- Accessing the runner from outside its configured trust boundary

## Trust boundary

Each installation serves one trusted operator. T3 sessions and repository check commands run as the runner user, which can access that user's files, CLI credentials, and worktrees. Anyone allowed to create tasks through a hosted MCP credential can supply work for that account. Issue text, downloaded dependencies, and repository code can all influence execution.

Use a dedicated, unprivileged account with credentials scoped to the intended repositories. Keep production secrets off that account. Require trusted CI checks on the GitHub base branch, prohibit direct pushes, and exclude the runner from bypass lists. Factory's approval binds its merge to the reviewed SHA. GitHub branch rules also constrain actions made with the runner’s credentials.

Keep the standard dashboard and T3 on loopback. Access a Linux runner through an authenticated SSH tunnel and protect its sign-in URL and state directory. The optional hosted Control Room uses an owner allowlist and dedicated secrets. Task context goes to the selected agent provider. Opt-in Jev triage also sends bounded task excerpts to Vercel AI Gateway. Keep exports, proof, and credentials private.
