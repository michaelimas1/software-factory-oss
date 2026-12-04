"""Install Software Factory for the current user on macOS or a remote Linux host."""
import argparse
import base64
import hmac
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

from preflight import problems
from settings import DEFAULT_MODELS, FACTORY_HOME, LOCAL_PORT, ROOT, validate_config

PROVIDERS={'codex':'codex','claude':'claudeAgent'}


def private_file(path, text):
    """Write a new file with permissions set before any bytes are written."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
        file.write(text)


def open_dashboard(directory, *, print_url=False):
    secret=(directory/'local-token').read_text().strip()
    origin=f'http://127.0.0.1:{LOCAL_PORT}'
    probe=Request(origin+'/api/snapshot?presence=1',headers={'Authorization':'Bearer '+secret})
    for _ in range(30):
        try:
            with urlopen(probe,timeout=1) as response:
                if json.load(response).get('taskBackend')=='local':
                    expires=int(time.time())+300
                    signature=hmac.digest(secret.encode(),f'open-dashboard:{expires}'.encode(),'sha256')
                    key=base64.urlsafe_b64encode(signature).decode().rstrip('=')
                    url=f'{origin}/#open={expires}.{key}'
                    if print_url:
                        print(url)
                    else:
                        subprocess.run(['open',url],check=True)
                        print('Software Factory is running at '+origin)
                    return
        except (URLError, ValueError):
            pass
        time.sleep(0.3)
    logs='journalctl --user -u software-factory-dashboard' if print_url else str(directory/'dashboard.err')
    raise RuntimeError('The dashboard did not start. Check '+logs)


def initial_settings(repo, checks, provider=None):
    if not re.fullmatch(r'[\w.-]+/[\w.-]+',repo,re.ASCII):
        raise ValueError('Use the GitHub owner/repo format.')
    response=subprocess.run(['gh','repo','view',repo,'--json','nameWithOwner,defaultBranchRef,viewerPermission,squashMergeAllowed'],
                            capture_output=True,text=True,check=True,timeout=20)
    info=json.loads(response.stdout)
    if info['viewerPermission'] not in ('ADMIN','MAINTAIN','WRITE'):
        raise ValueError('The authenticated GitHub account needs write access to the repository.')
    if not info['squashMergeAllowed']:
        raise ValueError('Enable squash merging for the repository.')
    if not info['defaultBranchRef']:
        raise ValueError('Create the first commit in the repository before installing.')
    repo=info['nameWithOwner']
    provider=PROVIDERS[provider or ('codex' if shutil.which('codex') else 'claude')]
    return dict(projects={repo.lower():dict(name=repo,type='Project',repo=repo,branch=info['defaultBranchRef']['name'],
                  check=['git','diff','--check','HEAD'],requiredChecks=checks or ['test'])},
                providers={provider:DEFAULT_MODELS[provider]},readClaudeUsage=False)


def launch_agent(directory, runtime, label, args, env):
    domain='gui/'+str(os.getuid())
    agents=Path.home()/'Library/LaunchAgents'
    agents.mkdir(exist_ok=True)
    path=agents/(label+'.plist')
    name=label.rsplit('.',1)[-1].removeprefix('local-')
    configuration=dict(Label=label,ProgramArguments=[str(arg) for arg in args],RunAtLoad=True,KeepAlive=True,
                       WorkingDirectory=str(runtime),EnvironmentVariables=env,
                       StandardErrorPath=str(directory/(name+'.err')),StandardOutPath=str(directory/(name+'.log')))
    target=domain+'/'+label
    loaded=subprocess.run(['launchctl','print',target],capture_output=True).returncode==0
    encoded=plistlib.dumps(configuration)
    if path.exists() and path.read_bytes()==encoded and loaded:
        subprocess.run(['launchctl','kickstart','-k',target],check=True)
        return
    if loaded:
        subprocess.run(['launchctl','bootout',target],check=True)
    path.write_bytes(encoded)
    subprocess.run(['launchctl','bootstrap',domain,str(path)],check=True)


def systemd_user_preflight():
    if os.getuid()==0:
        raise ValueError('Install the remote runner as a regular SSH login user.')
    user_manager=subprocess.run(['systemctl','--user','show-environment'],stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,timeout=10)
    if user_manager.returncode:
        raise ValueError('Log in directly over SSH as the runner user so its systemd user manager is available.')
    linger=subprocess.run(['loginctl','show-user',str(os.getuid()),'--property=Linger','--value'],
                          capture_output=True,text=True,check=True,timeout=10)
    if linger.stdout.strip()!='yes':
        raise ValueError('Enable lingering with loginctl enable-linger for this user so Factory stays up after SSH disconnects.')


def systemd_argument(value):
    value=str(value)
    if any(character in value for character in '\r\n\0'):
        raise ValueError('Service paths and settings must fit on one line.')
    return '"'+value.replace('\\','\\\\').replace('"','\\"').replace('%','%%')+'"'


def systemd_services(services, env):
    config=Path(os.environ.get('XDG_CONFIG_HOME') or Path.home()/'.config')
    units=config/'systemd'/'user'
    units.mkdir(mode=0o700,parents=True,exist_ok=True)
    names=[]
    for name, args in services.items():
        filename=f'software-factory-{name}.service'
        names.append(filename)
        after='After=software-factory-dashboard.service software-factory-t3.service\n' if name=='runner' else ''
        environment=''.join(f'Environment={systemd_argument(f"{key}={value}")}\n' for key,value in env.items())
        # The colon on ExecStart disables systemd's dollar expansion within arguments.
        command=' '.join(map(systemd_argument,args))
        (units/filename).write_text(
            f'[Unit]\nDescription=Software Factory {name}\n{after}\n'
            f'[Service]\n{environment}ExecStart=:{command}\nRestart=always\nRestartSec=5\nUMask=0077\n\n'
            '[Install]\nWantedBy=default.target\n')
    subprocess.run(['systemctl','--user','daemon-reload'],check=True)
    subprocess.run(['systemctl','--user','enable',*names],check=True)
    subprocess.run(['systemctl','--user','restart',*names],check=True)


def install(args):
    if args.open:
        open_dashboard(FACTORY_HOME/'local',print_url=sys.platform=='linux')
        return
    if args.remote:
        if sys.platform!='linux':
            raise ValueError('--remote requires a Linux host with systemd (run over SSH).')
        systemd_user_preflight()
    elif sys.platform!='darwin':
        raise ValueError('On a Linux host, use --remote.')
    legacy_installed=(FACTORY_HOME/'app/runner/config.json').is_file() or (FACTORY_HOME/'config.json').is_file()
    local=args.remote or args.local or bool(args.repo) or not legacy_installed
    directory=FACTORY_HOME/'local' if local else FACTORY_HOME
    if (found:=problems(local=local)):
        raise ValueError('\n'.join(found))
    if args.provider and not shutil.which(args.provider):
        raise ValueError(f'Install and sign in to {args.provider} before continuing.')
    default_config=(directory/'config.json').resolve()
    config_path=Path(os.environ.get('FACTORY_CONFIG_PATH') or default_config).resolve()
    migrate=False
    if config_path.is_file():
        config=json.loads(config_path.read_text())
        if args.provider and PROVIDERS[args.provider] not in config.get('providers',{}):
            raise ValueError(f'Add {args.provider} under providers in {config_path} before refreshing.')
        if args.repo and not any(project['repo'].lower()==args.repo.lower() for project in config['projects'].values()):
            raise ValueError(f'Add {args.repo} to {config_path} and rerun with --local.')
    elif local and args.repo and config_path==default_config:
        config=initial_settings(args.repo,args.required_check,args.provider)
        migrate=True
    elif not local and config_path==default_config and (directory/'app/runner/config.json').is_file():
        config=json.loads((directory/'app/runner/config.json').read_text())
        config.setdefault('readClaudeUsage',True)
        migrate=True
    else:
        raise ValueError('Run python3 runner/install.py --repo OWNER/REPO or provide '+str(config_path))
    cloud_json=directory/'cloud.json'
    backend=os.environ.get('FACTORY_TASK_BACKEND') or (json.loads(cloud_json.read_text()).get('taskBackend') if cloud_json.exists() else None)
    legacy=not local and backend!='postgres'
    validate_config(config,legacy=legacy)

    directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    if migrate:
        private_file(config_path,json.dumps(config,indent=2)+'\n')
    token=directory/'local-token'
    if local and not token.exists():
        private_file(token,secrets.token_urlsafe(32)+'\n')
    runtime=directory/'app'
    t3=directory/'t3'
    (t3/'workflows').mkdir(mode=0o700,parents=True,exist_ok=True)
    if local:
        settings=t3/'userdata'/'settings.json'
        settings.parent.mkdir(mode=0o700,exist_ok=True)
        if not settings.exists():
            private_file(settings,'{"workflowsEnabled": true}\n')
        elif json.loads(settings.read_text()).get('workflowsEnabled') is not True:
            raise ValueError(f'Enable workflows in {settings}, then rerun the installer.')
    shutil.copy2(ROOT/'workflows/factory-stage.ts',t3/'workflows/factory-stage.ts')
    for name in ('runner','public','workflows','lib'):
        shutil.copytree(ROOT/name,runtime/name,dirs_exist_ok=True,ignore=shutil.ignore_patterns('__pycache__','config.json'))
    shutil.copy2(ROOT/'local.mjs',runtime/'local.mjs')
    env={'PATH':os.environ['PATH'],'FACTORY_HOME':str(FACTORY_HOME),'FACTORY_CONFIG_PATH':str(config_path)}
    if local:
        env.update(FACTORY_LOCAL='1', FACTORY_LOCAL_PORT=str(LOCAL_PORT))
    elif os.environ.get('FACTORY_TASK_BACKEND'):
        env['FACTORY_TASK_BACKEND']=backend
    services={}
    if local or args.t3:
        services['t3']=[shutil.which('t3'),'--base-dir',t3,'--no-browser','--host','127.0.0.1',
                        '--port',4388 if local else 4387]
    services['dashboard']=[shutil.which('node'),runtime/'local.mjs']
    services['runner']=[sys.executable,runtime/'runner/factory.py','--watch']
    if args.remote:
        systemd_services(services,env)
        print('Factory services are installed. Forward the dashboard over SSH and run the installer with --open in your terminal.')
    else:
        prefix='local.software-factory.'+('local-' if local else '')
        for name,command in services.items():
            launch_agent(directory,runtime,prefix+name,command,env)
    if local and not args.remote:
        open_dashboard(directory)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo',metavar='OWNER/REPO',help='Configure your first project')
    parser.add_argument('--required-check',action='append',metavar='NAME',help='Required GitHub job, repeat for multiple jobs (default: test)')
    parser.add_argument('--provider',choices=PROVIDERS,help='Provider CLI to configure for the first project')
    parser.add_argument('--local',action='store_true',help='Refresh the local installation')
    parser.add_argument('--remote',action='store_true',help='Install or refresh user services on a Linux host')
    parser.add_argument('--open',action='store_true',help='Open the dashboard on macOS or print its private sign-in URL on Linux')
    parser.add_argument('--t3',action='store_true',help='Refresh T3 on an existing hosted runner')
    try:
        install(parser.parse_args())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1,f'Factory setup: {error}\n')
