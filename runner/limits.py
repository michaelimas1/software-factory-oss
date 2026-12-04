"""Read subscription windows through the locally authenticated provider accounts."""
import datetime as dt
import json
import subprocess
import sys
import time
from settings import read_config
from urllib.request import Request,urlopen

def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat()

def as_epoch(value):
    if isinstance(value,(float,int)):return value
    return dt.datetime.fromisoformat(value.replace('Z','+00:00')).timestamp() if value else None

def codex():
    p=subprocess.Popen(['codex','app-server'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    try:
        for i,(method,params) in enumerate([('initialize',{'clientInfo':{'name':'factory','version':'1'}}),('account/rateLimits/read',None)],1):
            p.stdin.write(json.dumps(dict(id=i,method=method,params=params))+'\n');p.stdin.flush()
            for line in p.stdout:
                msg=json.loads(line)
                if msg.get('id')==i:break
            if 'result' not in msg:raise ValueError('Provider response unavailable')
        limit=msg['result']['rateLimits']
        return [dict(name=str(w['windowDurationMins'])+' min',used=w['usedPercent'],reset=as_epoch(w.get('resetsAt'))) for w in (limit.get('primary'),limit.get('secondary')) if w]
    finally:
        p.terminate();p.wait(timeout=4)

def claude():
    raw=subprocess.check_output(['security','find-generic-password','-s','Claude Code-credentials','-w'],text=True,stderr=subprocess.DEVNULL)
    token=json.loads(raw)['claudeAiOauth']['accessToken']
    req=Request('https://api.anthropic.com/api/oauth/usage',headers={'Authorization':'Bearer '+token,'anthropic-beta':'oauth-2025-04-20'})
    with urlopen(req,timeout=8) as res:data=json.load(res)
    return [dict(name=name.replace('_',' '),used=w['utilization'],reset=as_epoch(w.get('resets_at'))) for name in ('five_hour','seven_day') if (w:=data.get(name)) and w.get('utilization') is not None]

def claude_usage_enabled():
    """Claude has no public usage API, so reading it is opt-in through readClaudeUsage."""
    if sys.platform!='darwin':return False
    try:return read_config().get('readClaudeUsage') is True
    except (OSError,ValueError):return False

def sample(home, *, refresh=False):
    cache=home/'provider-windows.json'
    old=json.loads(cache.read_text()) if cache.exists() else {}
    config=read_config()
    enabled=config['providers']
    providers=['codex'] if 'codex' in enabled else []
    if 'claudeAgent' in enabled and claude_usage_enabled():providers.append('claude')
    else:old['claude']=dict(windows=[],at=None,stale=False,unmeasured=True)
    if 'codex' not in enabled:old.pop('codex',None)
    if not refresh and cache.exists() and time.time()-cache.stat().st_mtime<300:return old
    for provider in providers:
        try:
            raw=subprocess.check_output([sys.executable,__file__,provider],timeout=15,text=True,stderr=subprocess.DEVNULL)
            windows=json.loads(raw)
            if not windows:raise ValueError('No windows')
            old[provider]=dict(windows=windows,at=stamp(),stale=False)
            old[provider].pop('unmeasured',None)
        except (ValueError,subprocess.SubprocessError,OSError):
            failed=old.setdefault(provider,dict(windows=[],at=None))
            failed.pop('unmeasured',None)
            failed['stale']=True
    tmp=cache.with_suffix('.tmp');tmp.write_text(json.dumps(old));tmp.replace(cache)
    return old

def next_retry(snapshot,provider,attempt,now):
    record=snapshot.get('claude' if provider=='claudeAgent' else provider,{})
    resets=[w['reset'] for w in record.get('windows',[]) if w.get('used',0)>=100 and (w.get('reset') or 0)>now]
    return max(resets)+60 if resets and not record.get('stale') else now+min(3600,900*2**min(attempt,2))

if __name__=='__main__':
    print(json.dumps({'claude':claude,'codex':codex}[sys.argv[1]]()))


# Percentage points reserved at admission. These are planning allowances.
EFFORT_HEADROOM = {'small': 5, 'medium': 15, 'large': 30, 'unknown': 15}


def capacity_budget(effort, reserve, readings, scores, reservations):
    """Return providers with room in every measured window for a new stage."""
    headroom = EFFORT_HEADROOM[effort]
    eligible = {}
    for provider, used in scores.items():
        booked = reservations.get(provider, 0)
        windows = readings.get('claude' if provider == 'claudeAgent' else provider, {}).get('windows')
        if not windows:
            if effort == 'small' and not booked:
                eligible[provider] = used
        elif used + booked + headroom + reserve <= 100:
            eligible[provider] = used + booked
    return eligible


def capacity_check(readings, providers, cooldowns, threshold, now):
    """Estimate when to recheck the soonest provider and name its limiting windows."""
    candidates = []
    retry = (int(now) // 300 + 1) * 300
    for provider in providers:
        record = readings.get('claude' if provider == 'claudeAgent' else provider, {})
        windows = record.get('windows') or []
        limiting = [window for window in windows
                    if not record.get('stale') and isinstance(window.get('used'), (int, float))
                    and (window['used'] >= 100 or window['used'] > threshold)]
        if not limiting and cooldowns.get(provider, 0) <= now:
            continue
        resets = [window.get('reset') for window in limiting]
        if any(not isinstance(reset, (int, float)) or reset <= now for reset in resets):
            deadline = retry
        else:
            deadline = max([cooldowns.get(provider, 0), *(reset + 60 for reset in resets)])
        candidates.append((max(deadline, cooldowns.get(provider, 0)), provider,
                           [window.get('name') for window in limiting if window.get('name')]))
    if not candidates or len(candidates) < len(providers):
        candidates.append((retry, None, []))
    return min(candidates, key=lambda value: value[0])
