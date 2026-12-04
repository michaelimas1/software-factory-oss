"""Verify the binaries used by the Factory services."""
import shutil
import subprocess

AGENTS = {'codex': 'Codex CLI', 'claude': 'Claude Code'}
REQUIRED = {'node': 'Node.js 22.13 or newer', 'gh': 'GitHub CLI', 'git': 'Git', 't3': 'T3 CLI'}


def problems(*, local):
    found = [f'Install {hint} and put {name} on PATH.' for name, hint in REQUIRED.items() if not shutil.which(name)]
    if shutil.which('node') and local:
        sqlite = subprocess.run(['node', '-e', 'require("node:sqlite")'], capture_output=True, timeout=10)
        if sqlite.returncode:
            found.append('Local storage needs Node.js 22.13 or newer with SQLite enabled.')
    if not any(shutil.which(name) for name in AGENTS):
        found.append('Install and sign in to Codex CLI or Claude Code.')
    if shutil.which('gh') and subprocess.run(['gh', 'auth', 'status'], capture_output=True, timeout=15).returncode:
        found.append('Sign in to GitHub with gh auth login.')
    if shutil.which('t3') and subprocess.run(['t3', 'workflow', '--help'], capture_output=True, timeout=15).returncode:
        found.append('Update T3 to a version with the workflow CLI.')
    return found
