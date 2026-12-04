<p><img src="docs/assets/factory-logo.png" width="64" height="64" alt=""></p>

# Software Factory

**Turn your backlog into reviewed pull requests while you work on something else.**

Software Factory gives solo builders and small teams a review queue for Codex and Claude Code. Hand off a task and get back a GitHub PR, a fresh review, and screenshots or test results. The runner merges the exact revision you approved once GitHub CI passes.

**Keep quota for your own sessions.** Factory routes work using available subscription capacity. Optional Jev triage asks for missing decisions, recommends a model class, and defers heavy jobs until there’s room. [Triage settings](docs/architecture.md#task-triage-and-subscription-capacity)

[Install with your agent](#install-with-your-agent) · [How it works](#how-it-works) · [Security](SECURITY.md)

## Before you install

| | |
| --- | --- |
| **What you need** | One GitHub repo with PR checks and squash merges, one Codex or Claude Code sign-in, and T3 on a Mac or a Linux server with systemd. [Full prerequisites](docs/setup.md#prerequisites) |
| **Cost** | Factory is MIT-licensed and free to run. Agent usage counts toward your plan or API bill. A rented host and optional cloud services have their own costs. |
| **Trust** | One trusted operator per install. Agents and project checks run with the runner account’s access. The standard Control Room stores task history and proof in SQLite. Task context goes to the selected provider and code goes to GitHub. [Trust boundary](SECURITY.md#trust-boundary) |

## Demo

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/control-room.png">
  <source media="(min-width: 760px)" srcset="docs/assets/control-room-demo-desktop.gif">
  <img src="docs/assets/control-room-demo-mobile.gif" alt="Control Room walkthrough showing a task queued, reviewed with proof, approved, and merged">
</picture>

*Sample project shown. Build and CI waits are shortened.* [Fullscreen video (1080p)](https://cdn.jsdelivr.net/gh/michaelimas1/software-factory-oss@v0.1.0/docs/assets/control-room-demo.mp4)

## Install with your agent

Open this repo in your coding agent and paste this prompt.

> Set up Software Factory for `OWNER/REPO`. Follow `docs/setup.md`. Use my Mac or my existing Linux SSH host, whichever I specify. Detect the repo’s required CI checks and use the coding agent account I choose. Let me handle sign-in. Verify the Control Room and queue a small test task for my review.

[Agent setup guide](docs/setup.md) · [Optional hosted Control Room and ChatGPT setup](docs/architecture.md#hosted-control-room)

## How it works

```mermaid
---
config:
  sequence:
    mirrorActors: false
---
sequenceDiagram
    actor H as You
    participant C as Control Room
    participant R as Runner + T3
    participant G as GitHub
    H->>C: Queue a task
    C->>R: Deliver saved request
    Note over R: Mac or Linux. Separate Git worktree per task.
    R->>R: Route, build, test, review in a fresh session
    opt Needs a decision
        R-->>C: Ask a question
        H->>C: Reply
        C->>R: Resume with your answer
    end
    R->>G: Open PR for reviewed commit
    R-->>C: Show proof and reviewed revision
    alt Request changes
        H->>C: Send feedback
        C->>R: Start a new round
    else Approve
        H->>C: Approve this revision
        C->>R: Record decision
        R->>G: Verify CI and merge the approved commit
        G-->>R: Confirm merge
        R-->>C: Mark done
    end
```

[Architecture and operations](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
