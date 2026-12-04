"""Renew an installed Linear application token without using the operator's API key."""
import json
import subprocess
import time
from urllib.parse import urlencode
from urllib.request import Request,urlopen

def key(name):
    return subprocess.check_output(['security','find-generic-password','-a','factory','-s','software-factory-linear-'+name,'-w'],text=True).strip()

def store(name,value):
    if any(c in value for c in '"\\\r\n'):raise ValueError('Unexpected credential format')
    subprocess.run(['security','-i'],input=f'add-generic-password -U -a factory -s software-factory-linear-{name} -w "{value}"\n',text=True,check=True,stdout=subprocess.DEVNULL)

def token(home):
    from pathlib import Path
    expiry=Path(home)/'app-token-expiry'
    if expiry.exists() and float(expiry.read_text())>time.time()+600:return key('token')
    body=urlencode(dict(grant_type='client_credentials',client_id=key('client'),client_secret=key('secret'),scope='read,write')).encode()
    with urlopen(Request('https://api.linear.app/oauth/token',data=body),timeout=25) as response:d=json.load(response)
    store('token',d['access_token'])
    expiry.write_text(str(time.time()+d['expires_in']))
    return d['access_token']
