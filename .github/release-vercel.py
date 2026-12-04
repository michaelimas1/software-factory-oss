"""Stage, verify, and promote the current production revision."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


def run(*args, capture=False, env=None):
    return subprocess.run(
        args, cwd=ROOT, check=True, text=True,
        stdout=subprocess.PIPE if capture else None, env=env,
    ).stdout


def vercel_api(path):
    return json.loads(run("vercel", "api", path, capture=True))


def production(host):
    alias = vercel_api(f"/v4/aliases/{host}")
    return vercel_api(f"/v13/deployments/{alias['deploymentId']}")


def summary(message):
    print(message, flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as output:
            output.write(message + "\n\n")


def current_head(repo, branch):
    return run("gh", "api", f"repos/{repo}/git/ref/heads/{branch}", "--jq",
               ".object.sha", capture=True).strip()


def smoke(target, url=None, env=None):
    if url:
        body = run("vercel", "curl", url + target["path"], "--",
                   "--fail", "--silent", "--show-error", "--max-time", "25", capture=True, env=env)
    else:
        body = run("curl", "--fail", "--silent", "--show-error", "--max-time", "25",
                   "--retry", "4", "--retry-all-errors", f"https://{target['host']}{target['path']}", capture=True)
    if target.get("health"):
        result = json.loads(body)
        if result.get("ok") is not True or result.get("db") != "up":
            raise RuntimeError(f"{target['host']} database health check failed")
    elif target["marker"].lower() not in body.lower():
        raise RuntimeError(f"{target['host']} smoke check did not find {target['marker']!r}")


def changes_since(deployment, sha):
    source = deployment.get("gitSource") or {}
    deployed_sha = deployment.get("meta", {}).get("releaseCommit") or source.get("sha")
    if not deployed_sha:
        return None
    if not re.fullmatch(r"[a-f0-9]{40}", deployed_sha):
        raise RuntimeError("Invalid production commit in Vercel deployment metadata")
    run("git", "cat-file", "-e", deployed_sha + "^{commit}")
    return run("git", "diff", "--name-only", "-z", deployed_sha, sha, "--", capture=True).split("\0")[:-1]


def affects(path, prefixes):
    return any(path.startswith(prefix) if prefix.endswith("/") else path == prefix for prefix in prefixes)


def report(repo, sha, state, description):
    url = f"https://github.com/{repo}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
    run("gh", "api", f"repos/{repo}/statuses/{sha}", "--method", "POST",
        "-f", f"state={state}", "-f", "context=production/release",
        "-f", f"description={description}", "-f", f"target_url={url}", capture=True)


def staged_deployment(output):
    """Read the deployment id and url from `vercel deploy --json`.

    CLI releases differ: some wrap the deployment in a "deployment" key, others
    print it at the top level, and some print progress lines before the JSON.
    """
    candidates = [output.strip()] + [line.strip() for line in reversed(output.splitlines()) if line.strip().startswith("{")]
    for text in candidates:
        try:
            data = json.loads(text)
        except ValueError:
            continue
        for item in (data.get("deployment"), data) if isinstance(data, dict) else ():
            if isinstance(item, dict) and item.get("id") and item.get("url"):
                return item
    print("Unexpected `vercel deploy --json` output:", output[:2000], file=sys.stderr)
    raise RuntimeError("Vercel did not return a deployment id and url")


def release(target, team, sha, allow_promotion):
    env = {**os.environ, "VERCEL_ORG_ID": team, "VERCEL_PROJECT_ID": target["project"]}
    run("vercel", "pull", "--yes", "--environment=production", env=env)
    build_env = {k: v for k, v in env.items() if k not in {"VERCEL_TOKEN", "GH_TOKEN"}}
    run("vercel", "build", "--prod", env=build_env)
    output = run("vercel", "deploy", "--prebuilt", "--prod", "--skip-domain",
                 "--yes", "--json", "--meta", f"releaseCommit={sha}",
                 env=env, capture=True)
    staged = staged_deployment(output)
    url = staged["url"]
    if not url.startswith("https://"):
        url = "https://" + url
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not re.fullmatch(r"[\w-]+\.vercel\.app", parsed.netloc)
            or parsed.path or parsed.query or parsed.fragment):
        raise RuntimeError("Vercel did not return a deployment URL")
    deployment = vercel_api(f"/v13/deployments/{staged['id']}")
    if (deployment["projectId"] != target["project"] or deployment["readyState"] != "READY"
            or deployment.get("readySubstate") != "STAGED" or deployment["target"] != "production"
            or deployment.get("meta", {}).get("releaseCommit") != sha):
        raise RuntimeError(f"Staged deployment identity or state did not match for {target['host']}")
    for attempt in range(3):
        try:
            smoke(target, url, env)
            break
        except (RuntimeError, subprocess.CalledProcessError, ValueError):
            if attempt == 2:
                raise
            time.sleep(4)
    summary(f"- {target['host']} staged and verified at [{sha[:7]}]({url}).")
    if not allow_promotion():
        return
    run("vercel", "promote", url, "--yes", env=env)
    for _ in range(15):
        live = production(target["host"])
        if live["id"] == deployment["id"] and live.get("readySubstate") == "PROMOTED":
            smoke(target)
            summary(f"- [{target['host']}](https://{target['host']}) live and verified at `{sha}`.")
            return
        time.sleep(4)
    raise RuntimeError(f"{target['host']} did not switch to {deployment['id']}")


def main():
    configured = os.environ.get("FACTORY_VERCEL_RELEASE_CONFIG")
    if not configured:
        raise RuntimeError("Set FACTORY_VERCEL_RELEASE_CONFIG from the deployment's release manifest.")
    config = json.loads(configured)
    repo = os.environ["GITHUB_REPOSITORY"]
    branch = config["branch"]
    sha = run("git", "rev-parse", "HEAD", capture=True).strip()
    if current_head(repo, branch) != sha:
        summary(f"Skipped `{sha}` because a newer commit is on {branch}.")
        return

    if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch":
        runs = json.loads(run("gh", "api",
            f"repos/{repo}/actions/workflows/{config['checks']}/runs?head_sha={sha}&event=push&branch={branch}&per_page=20",
            capture=True))["workflow_runs"]
        if not runs or runs[0]["conclusion"] != "success":
            raise RuntimeError(f"Wait for successful {branch} checks on {sha} and try again")

    stage_only = os.environ.get("STAGE_ONLY") == "true"
    if not stage_only:
        report(repo, sha, "pending", "Deploying")
    try:
        has_live_target = release_targets(config, repo, branch, sha, stage_only)
    except (RuntimeError, subprocess.CalledProcessError, ValueError):
        if not stage_only:
            report(repo, sha, "failure", "Release needs attention")
        raise
    if not stage_only:
        report(repo, sha, "success", "Live" if has_live_target else "Merge only")


def release_targets(config, repo, branch, sha, stage_only):
    migration_path = config.get("migrationPath")
    targets = []
    has_live_target = False
    for target in config["targets"]:
        live = production(target["host"])
        if live["projectId"] != target["project"]:
            raise RuntimeError(f"{target['host']} is attached to a different Vercel project")
        changed = changes_since(live, sha)
        if migration_path and (changed is None or any(p.startswith(migration_path) for p in changed)):
            if os.environ.get("MIGRATION_COMMIT") != sha:
                raise RuntimeError(f"{target['host']} requires the migration review in the release runbook for {sha}")
        if stage_only or changed is None or any(affects(p, target["paths"]) for p in changed):
            targets.append(target)
        elif changed == []:
            smoke(target)
            has_live_target = True
            summary(f"- {target['host']} already serves `{sha}` and passed its live check.")
        else:
            summary(f"- {target['host']} has no release changes.")

    def allow_promotion():
        if stage_only:
            return False
        if current_head(repo, branch) != sha:
            raise RuntimeError(f"{branch} advanced during staging. The newer revision will release separately.")
        return True

    for target in targets:
        try:
            release(target, config["team"], sha, allow_promotion)
            has_live_target = True
        except (RuntimeError, subprocess.CalledProcessError, ValueError) as error:
            summary(f"- {target['host']} release failed for `{sha}`.")
            raise RuntimeError(f"Release failed for {target['host']}: {error}") from error
    return has_live_target


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.CalledProcessError, ValueError) as exc:
        sys.exit(str(exc))
