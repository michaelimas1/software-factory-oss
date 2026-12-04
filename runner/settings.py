"""Read operator settings outside the installed application."""
import json
import os
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
FACTORY_HOME = Path(os.environ.get('FACTORY_HOME') or Path.home()/'.software-factory').expanduser().resolve()
LOCAL = os.environ.get('FACTORY_LOCAL') == '1'
HOME = FACTORY_HOME/'local' if LOCAL else FACTORY_HOME
T3 = HOME/'t3'
LOCAL_PORT = int(os.environ.get('FACTORY_LOCAL_PORT', '4180'))
T3_PORT = 4388 if LOCAL else 4387
CONFIG_PATH = Path(os.environ.get('FACTORY_CONFIG_PATH') or HOME/'config.json')
EXAMPLE_PATH = ROOT/'runner/config.example.json'
DEFAULT_MODELS = {'codex': 'gpt-6.1-sol', 'claudeAgent': 'claude-sonnet-5-5'}


def read_config():
    if CONFIG_PATH.is_file():
        return json.loads(CONFIG_PATH.read_text())
    return json.loads(EXAMPLE_PATH.read_text())


def validate_config(config, *, legacy=False):
    projects = config.get('projects')
    if not isinstance(projects, dict) or not projects:
        raise ValueError('Configure at least one project.')
    names = set()
    for key, project in projects.items():
        if not isinstance(project, dict):
            raise ValueError(f'Invalid project {key}.')
        name, repo, branch, check = (project.get(field) for field in ('name', 'repo', 'branch', 'check'))
        checks = project.get('requiredChecks', ['test'])
        if not isinstance(name, str) or not name.strip() or name in names:
            raise ValueError(f'Project {key} needs a unique name.')
        names.add(name)
        if not isinstance(repo, str) or not re.fullmatch(r'[\w.-]+/[\w.-]+', repo, re.ASCII):
            raise ValueError(f'Project {key} needs a GitHub owner/repo.')
        if not all(isinstance(text, str) and text.strip() for text in (branch, project.get('type'))):
            raise ValueError(f'Project {key} needs a branch and type.')
        if not isinstance(check, list) or not check or not all(isinstance(arg, str) for arg in check) or not check[0]:
            raise ValueError(f'Project {key} needs a local check command as an argument list.')
        if not isinstance(checks, list) or not checks or not all(isinstance(label, str) and label.strip() for label in checks):
            raise ValueError(f'Project {key} needs at least one required GitHub CI check.')
    providers = config.get('providers')
    if not isinstance(providers, dict) or not providers or not all(
        key in DEFAULT_MODELS and isinstance(model, str) and model.strip() for key, model in providers.items()
    ):
        raise ValueError('Configure a Codex or Claude Code model under providers.')
    if config.get('triageMode', 'off') not in ('off', 'shadow', 'enforce'):
        raise ValueError('triageMode must be off, shadow, or enforce.')
    reserve = config.get('interactiveReservePercent', 15)
    if type(reserve) is not int or not 0 <= reserve <= 60:
        raise ValueError('interactiveReservePercent must be a whole number from 0 to 60.')
    skills=config.get('skills',[])
    if not isinstance(skills,list) or not all(isinstance(skill,str) and re.fullmatch(r'[A-Za-z0-9_-]+',skill) for skill in skills):
        raise ValueError('Skills must be a list of local skill directory names.')
    if legacy and not all(config.get(key) for key in ('team', 'approver', 'approvalLabel')):
        raise ValueError('The Linear runner requires team, approver, and approvalLabel.')
