#!/bin/zsh
cd "${0:A:h}"
PYTHONPATH=runner python3 - <<'PY'
from factory import *
from linear_app import store,token
import getpass
with open('/dev/tty') as tty:
 print('Linear app client ID:',flush=True)
 client=tty.readline().strip()
store('client',client)
store('secret',getpass.getpass('Linear app client secret (hidden): '))
(HOME/'app-token-expiry').unlink(missing_ok=True)
auth='Bearer '+token(HOME)
query='query($team:String!){viewer{id name} team(id:$team){id}}'
req=Request('https://api.linear.app/graphql',data=json.dumps(dict(query=query,variables={'team':CONF['team']})).encode(),headers={'Authorization':auth,'Content-Type':'application/json'})
with urlopen(req,timeout=25) as res:data=json.load(res)['data']
assert data['viewer']['id']!=CONF['approver'] and data['team']['id']==CONF['team']
write(HOME/'linear-app.json',dict(actor=data['viewer']['id'],activated=now()))
print('Connected as',data['viewer']['name'])
PY
