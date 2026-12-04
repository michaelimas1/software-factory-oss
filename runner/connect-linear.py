"""Prompt locally, without echo, and store the Linear key in the login Keychain."""
import getpass
import subprocess
from getpass import getuser
token=getpass.getpass('Linear personal API key (hidden): ').strip()
if not token.startswith('lin_api_') or not token.replace('_','').isalnum():
    raise SystemExit('Expected a Linear personal API key.')
# Interactive security mode keeps the credential out of command arguments and shell history.
subprocess.run(['security','-i'],input='add-generic-password -U -a '+getuser()+' -s software-factory-linear -w '+token+'\n',text=True,check=True,stdout=subprocess.DEVNULL)
