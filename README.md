<p align="center"><img src="docs/assets/factory-logo.png" width="52" height="52" alt=""></p>

<h1 align="center">Software Factory</h1>

<p align="center">
  <strong>Get tested, reviewed pull requests from Codex and Claude Code.</strong><br>
  Queue a task, inspect the proof, and approve the exact commit that ships.
</p>

<p align="center">
  <a href="#set-up-with-your-agent">Set up with your agent</a> · <a href="docs/architecture.md">Architecture</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/control-room-still.webp">
    <source media="(min-width: 760px)" srcset="docs/assets/control-room-loop.gif">
    <img src="docs/assets/control-room-loop-mobile.gif" alt="Real Control Room recording showing before-and-after proof and the approval action">
  </picture>
</p>

<p align="center"><a href="https://cdn.jsdelivr.net/gh/michaelimas1/software-factory-oss@main/docs/assets/control-room-walkthrough.mp4">Watch fullscreen</a></p>

**Save quota for your own work.** Optional triage estimates effort, recommends a model class, and can wait for more capacity. [Triage settings](docs/architecture.md#task-triage-and-subscription-capacity)

- **Needs** · Your Mac or a Linux server over SSH, T3, an agent sign-in, and a GitHub repo with CI and squash merges.
- **Cost** · Factory is free and MIT-licensed. Agent usage, hosting, and optional triage have separate costs.
- **Control** · One trusted operator. Agents use the runner’s access. [Security](SECURITY.md)

## Set up with your agent

> Set up Software Factory for `OWNER/REPO` on my Mac or Linux server. Follow `docs/setup.md`. Pause for my sign-in, then queue one task for me to review.

[Setup guide](docs/setup.md) · [ChatGPT and hosted setup](docs/architecture.md#hosted-control-room)

### Supported agents

| Codex | Claude Code | Cursor |
| :---: | :---: | :---: |
| Supported | Supported | Coming soon |

## How it works

```mermaid
flowchart LR
    A["You<br/>Queue"] --> B["Factory + T3<br/>Build, test, review"]
    B --> C["You<br/>Approve"]
    C --> D["GitHub<br/>Merge after CI"]
```
