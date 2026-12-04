# Set up Software Factory with an agent

Use this guide from a clone of Software Factory. Keep the setup on the machine that will run the jobs. A Mac uses LaunchAgents. A Linux server uses systemd user services and gives you the same Control Room over SSH.

## Prerequisites

- A Mac or an existing Linux host with systemd and SSH. Use a dedicated, unprivileged login for a remote runner.
- Python 3.9+, Node.js 22.13+, Git, the GitHub CLI, and the T3 CLI with workflows (tested with T3 v0.1.13). Install tools from their official sources. [T3 CLI releases](https://github.com/pingdotgg/t3code/releases)
- At least one installed and signed-in agent CLI, `codex` or `claude`. Sign into GitHub as an account with write access to the target repo. Use `gh auth setup-git` and verify the Git author identity on the runner host.
- An initialized GitHub repository with a pull-request workflow and a base branch that allows direct squash merges after required checks. Identify the exact check names from its branch rules and a recent PR. Start with a disposable repo so your first task can exercise the whole path.

## Instructions for the setup agent

1. Confirm the operator’s target repo, runner host, and provider. Inspect the default branch, squash merge setting, CI job names, and available CLIs. Follow the repository’s branch rules and credential scope. Have the operator complete GitHub and provider sign-in on the host. Keep credentials out of chat and task descriptions.
2. Run the command for the chosen host, replacing the placeholders. Repeat `--required-check` for each required job. The installer starts with `git diff --check HEAD` as a lightweight local check. Update the project's `check` argument list in `~/.software-factory/local/config.json` to run the repo's real tests, and rerun the platform’s installer command to load the updated registry.
3. Confirm the board loads, the project is present, and the runner is syncing. Queue a small task agreed with the operator. When it reaches **Needs you**, show the proof to the operator and let them approve it. Verify the resulting GitHub check and merge after they approve.

### Mac

```sh
python3 runner/install.py --repo OWNER/REPO --provider codex --required-check 'CI job name'
```

Use `--provider claude` for Claude Code. The installer opens the authenticated Control Room. Run `python3 runner/install.py --open` to reopen it or `python3 runner/install.py --local` after changes to the checkout or registry.

### Linux over SSH

Run inside an SSH session as the runner user. Enable lingering with `loginctl enable-linger RUNNER_USER` so the user services run after logout and start at boot. An administrator may need to enable it on your host.

```sh
python3 runner/install.py --remote --repo OWNER/REPO --provider codex --required-check 'CI job name'
systemctl --user status software-factory-{dashboard,runner,t3}
```

Connect from your workstation with loopback-only port forwarding. Port 4180 is the Control Room. Port 4388 is optional and opens T3 sessions from the board on desktop. Keep the same local port numbers.

```sh
ssh -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:4180:127.0.0.1:4180 \
  -L 127.0.0.1:4388:127.0.0.1:4388 RUNNER_USER@SERVER
```

In that SSH session, the operator runs `python3 runner/install.py --open` from the clone. Open the printed URL in the local browser within five minutes. Keep it out of chat and logs. To open the T3 viewer, forward port 4388 and pair the browser using `t3 pair --base-dir ~/.software-factory/local/t3` on the runner host.

The runner continues working when you close the tunnel. To upgrade, update the clone and run `python3 runner/install.py --remote` again. Inspect service logs with `journalctl --user -u software-factory-runner`.

## Manage your installation

- Add projects and providers in `~/.software-factory/local/config.json`. Each project needs a unique name, a GitHub repository, its base branch, a local check command, and the required GitHub check names. [Example registry](../runner/config.example.json)
- Protect the base branch in GitHub. Require the expected CI checks from trusted apps, prevent direct pushes, and keep the runner account out of bypass lists. The runner can publish the reviewed branch before you approve its merge.
- Export task history, decisions, and proof with `python3 runner/export.py ./factory-backup.sqlite` on the runner host. Keep the database, backup, worktrees, and T3 state private. [Storage and recovery](architecture.md#runner-installation)
