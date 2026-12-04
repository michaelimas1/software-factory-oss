"""Advance persisted, revision-bound factory runs."""
import base64
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid
import re
import sqlite3
import time
from limits import sample, next_retry
from routing import DESIGN_QUESTIONS, triaged_model
from triage import assess, plan_capacity, reservations, revision_for
from task_store import TaskStore, TaskStoreError
from settings import ROOT, HOME, LOCAL, LOCAL_PORT, T3, T3_PORT, CONFIG_PATH, read_config, validate_config
from urllib.request import Request, urlopen

CONF = read_config()
ATTENTION = ['Needs Input','Awaiting Approval','Blocked']
WAITING_CI = 'In Review'
STAGES = ['Ready for AI','In Progress',*ATTENTION,WAITING_CI,'Done']
MAX_MERGE_REPAIRS = 3


class VerificationError(RuntimeError):
    pass


class GitHubUnavailable(RuntimeError):
    """A temporary failure reaching GitHub."""


def github_transport_failed(output):
    return bool(re.search(
        r'read: operation timed out|i/o timeout|context deadline exceeded|tls handshake timeout|'
        r'connection (?:reset by peer|refused)|temporary failure in name resolution|'
        r'lookup [^\s]+.*(?:no such host|server misbehaving)|'
        r'http (?:502|503|504)\b',
        output, re.IGNORECASE,
    ))


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def cmd(*args, cwd=None, retry_vitest_worker=False):
    command = list(map(str,args))
    try:
        result = subprocess.run(command,cwd=cwd,capture_output=True,text=True,timeout=180)
    except subprocess.TimeoutExpired as error:
        if command[0]=='gh':
            raise GitHubUnavailable('GitHub CLI command timed out.') from error
        raise
    if result.returncode and retry_vitest_worker:
        output = re.sub(r'\x1b\[[0-9;]*m','',result.stdout+'\n'+result.stderr)
        worker_failed_to_start = ('[vitest-pool]: Worker forks emitted error' in output and
                                  re.search(r'Worker exited unexpectedly with exit code \d+ during starting state', output))
        # An assertion failure must still block, even if another worker also crashed.
        if worker_failed_to_start and not re.search(r'\bFAIL\s|\b[1-9]\d* failed\b', output):
            print(f'{now()} · Retrying the verification command after a Vitest worker failed to start.',file=sys.stderr,flush=True)
            result = subprocess.run(command,cwd=cwd,capture_output=True,text=True,timeout=180)
    if result.returncode:
        output=result.stderr or result.stdout or 'command failed'
        if command[0]=='gh' and github_transport_failed(output):
            raise GitHubUnavailable(output[-1200:])
        raise RuntimeError(output[-1200:])
    return result.stdout.strip()


def write(path,value):
    temp=path.with_suffix('.tmp')
    temp.write_text(json.dumps(value,indent=2))
    temp.replace(path)


def load(path, fallback):
    return json.loads(path.read_text()) if path.exists() else fallback


def gql(query, *, file_urls_expire_in=None, **variables):
    if (HOME/'linear-app.json').exists():
        from linear_app import token
        key='Bearer '+token(HOME)
    else:key=os.environ.get('LINEAR_API_KEY') or cmd('security','find-generic-password','-s','software-factory-linear','-w')
    headers={'Authorization':key,'Content-Type':'application/json'}
    if file_urls_expire_in:
        headers['public-file-urls-expire-in']=str(file_urls_expire_in)
    req=Request('https://api.linear.app/graphql',data=json.dumps(dict(query=query,variables=variables)).encode(),
                headers=headers)
    with urlopen(req,timeout=25) as res:
        body=json.load(res)
    if body.get('errors'):
        raise RuntimeError(str(body['errors']))
    return body['data']


def bootstrap():
    team=CONF['team']
    data=gql('query($id:String!){team(id:$id){states{nodes{id name}}} customViews(first:250){nodes{id name}}}',id=team)
    states={s['name']:s['id'] for s in data['team']['states']['nodes']}
    for name in STAGES:
        if name not in states:
            row=gql('mutation($input:WorkflowStateCreateInput!){workflowStateCreate(input:$input){workflowState{id}}}',
                    input=dict(name=name,teamId=team,type='unstarted' if name=='Ready for AI' else 'started',color='#3A8471'))
            states[name]=row['workflowStateCreate']['workflowState']['id']
    view=CONF.get('attentionView')
    if view and not any(v['name']==view for v in data['customViews']['nodes']):
        gql('mutation($input:CustomViewCreateInput!){customViewCreate(input:$input){success}}',
            input=dict(name=view,filterData={'project':{'id':{'in':list(CONF['projects'])}},'state':{'id':{'in':[states[s] for s in ATTENTION]}}}))
    write(HOME/'states.json',states)
    return states


def set_status(issue,status,states):
    if issue['state']['name']!=status:
        if issue.get('native'):
            issue['state']['name']=status
            issue['updatedAt']=now()
            return
        gql('mutation($id:String!,$s:String!){issueUpdate(id:$id,input:{stateId:$s}){success}}',id=issue['id'],s=states[status])
        issue['state']['name']=status


def comment_id(run,kind):
    return str(uuid.UUID(bytes=uuid.uuid5(uuid.NAMESPACE_URL,f"{run['key']}/{run['round']}/{kind}").bytes,version=4))
def comment(issue,run,kind,message):
    marker=comment_id(run,kind)
    found=next((c for c in issue['comments']['nodes'] if c['id']==marker),None)
    if found:return found['createdAt']
    if issue.get('native'):
        stamp=now()
        issue['comments']['nodes'].append(dict(id=marker,createdAt=stamp,body=message,user={'name':'Factory'}))
        issue['updatedAt']=stamp
        return stamp
    row=gql('mutation($input:CommentCreateInput!){commentCreate(input:$input){comment{createdAt}}}',
            input=dict(id=marker,issueId=issue['id'],body='**Factory** · '+message))
    return row['commentCreate']['comment']['createdAt']


def issue_list(project):
    comment_fields='nodes{id body createdAt user{id name} botActor{__typename}} pageInfo{endCursor hasNextPage}'
    fields='id identifier title description url createdAt updatedAt creator{name} state{name} labels{nodes{id name}} comments(first:100,orderBy:createdAt){'+comment_fields+'} relations(first:100){nodes{type relatedIssue{state{type}}}} inverseRelations(first:100){nodes{type issue{id state{type}}}}'
    cursor=None
    while True:
        data=gql('query($project:ID!,$cursor:String){issues(first:50,after:$cursor,filter:{project:{id:{eq:$project}}}){pageInfo{endCursor hasNextPage} nodes{'+fields+'}}}',project=project,cursor=cursor)['issues']
        for issue in data['nodes']:
            comments=issue['comments']
            page=comments['pageInfo']
            while page['hasNextPage']:
                more=gql('query($id:String!,$after:String!){issue(id:$id){comments(first:100,orderBy:createdAt,after:$after){'+comment_fields+'}}}',
                         id=issue['id'],after=page['endCursor'])['issue']['comments']
                comments['nodes'].extend(more['nodes'])
                page=more['pageInfo']
            yield issue
        if not data['pageInfo']['hasNextPage']:return
        cursor=data['pageInfo']['endCursor']


def t3(*args):
    return json.loads(cmd('t3','workflow',*args,'--base-dir',T3,'--json'))


def usage(thread,provider,project,run,at,*,active=False):
    db=T3/'userdata/statev2.sqlite'
    try:
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as conn:
            rows=conn.execute('select provider_turn_id,payload_json from orchestration_v2_projection_provider_turns where thread_id=?',(thread,)).fetchall()
    except sqlite3.Error:
        rows=[]
    readings=[]
    for turn,raw in rows:
        p=json.loads(raw)
        u=p.get('turnTokenUsage',{})
        tokens=None
        if u.get('usageStatus')=='complete' and 'inputTokens' in u and 'outputTokens' in u:
            tokens=u['inputTokens']+u['outputTokens']
        readings.append(dict(id=turn,at=p.get('completedAt') or at,tokens=tokens,breakdown=u,model=p.get('model')))
    if active:
        readings=[event for event in readings if event['tokens'] is not None]
    elif not readings:
        readings=[dict(id=thread,at=at,tokens=None)]
    for event in readings:
        yield dict(event,provider='claude' if provider=='claudeAgent' else 'codex',project=project['name'],type=project['type'],run=run)


def prepare(run,project):
    repo=HOME/'repos'/project['repo'].replace('/','__')
    repo.parent.mkdir(exist_ok=True)
    if not (repo/'.git').exists():cmd('gh','repo','clone',project['repo'],repo)
    path=HOME/'trees'/run['key']
    path.parent.mkdir(exist_ok=True)
    if not path.exists():
        cmd('git','fetch','origin',project['branch'],cwd=repo)
        cmd('git','worktree','add','-b',run['branch'],path,'origin/'+project['branch'],cwd=repo)
    if not run.get('registered'):
        cmd('t3','project','add',path,'--base-dir',T3)
        run['registered']=True
    return path


def ghpr(project,branch,url=None):
    fields=('url,number,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt,mergeCommit,'
            'state,isDraft,mergeable,statusCheckRollup')
    repo=project['repo']
    if url:
        match=re.fullmatch(r'https://github\.com/'+re.escape(repo)+r'/pull/([1-9][0-9]*)',url,re.I)
        if not match:return None
        rows=[json.loads(cmd('gh','pr','view',match[1],'--repo',repo,'--json',fields))]
    else:
        raw=cmd('gh','pr','list','--repo',repo,'--head',branch,'--base',project['branch'],'--state','all','--json',fields)
        rows=json.loads(raw)
    matches=[pr for pr in rows if pr['isCrossRepository'] is False and
             pr['baseRefName']==project['branch'] and pr['headRefName']==branch]
    return next((pr for pr in matches if pr['state']=='OPEN'),next(iter(matches),None))


def checks_pass(pr, required=('test',)):
    checks=pr.get('statusCheckRollup') or []
    passing=set()
    for check in checks:
        name=check.get('name') or check.get('context')
        if check.get('conclusion')=='SUCCESS' or check.get('state')=='SUCCESS':
            passing.add(name)
        elif name in required or check.get('conclusion') not in ('NEUTRAL','SKIPPED'):
            return False
    return bool(required) and set(required)<=passing


def approve(body,sha):
    return body.strip().lower()=='approve '+sha.lower()


def wait_for(issue,r,states,status,reason):
    kind=status if status!='Awaiting Approval' else status+'/'+r['sha']
    if not issue.get('native') and status=='Awaiting Approval' and any(x.get('id')==CONF['approvalLabel'] for x in issue['labels']['nodes']):
        gql('mutation($issue:String!,$label:String!){issueRemoveLabel(id:$issue,labelId:$label){success}}',issue=issue['id'],label=CONF['approvalLabel'])
    r['after']=comment(issue,r,kind,reason)
    if status=='Awaiting Approval':r['proof_id']=comment_id(r,kind)
    elif issue.get('native'):r['prompt_id']=comment_id(r,kind)
    set_status(issue,status,states)
    r['stage']=status


def review_id(r):
    return f"{r['key']}/{r['round']}/{r['sha']}"

def owner_labeled(issue,r):
    label=CONF['approvalLabel']
    if not any(x.get('id')==label for x in issue['labels']['nodes']):return False
    app=load(HOME/'linear-app.json',{})
    if not app.get('actor') or app['actor']==CONF['approver']:return False
    if r.get('proof_id')!=comment_id(r,'Awaiting Approval/'+r['sha']):return False
    cursor=None
    events=[]
    while True:
        history=gql('query($id:String!,$cursor:String){issue(id:$id){history(first:100,after:$cursor){nodes{createdAt actorId botActor{__typename} addedLabelIds removedLabelIds} pageInfo{endCursor hasNextPage}}}}',id=issue['id'],cursor=cursor)['issue']['history']
        for event in history['nodes']:
            if event['createdAt']>r['after'] and (label in (event['addedLabelIds'] or []) or label in (event['removedLabelIds'] or [])):
                events.append(event)
        if not history['pageInfo']['hasNextPage']:break
        cursor=history['pageInfo']['endCursor']
    if not events:return False
    latest=max(e['createdAt'] for e in events)
    last=[e for e in events if e['createdAt']==latest]
    return len(last)==1 and last[0]['actorId']==CONF['approver'] and not last[0]['botActor'] and label in (last[0]['addedLabelIds'] or []) and label not in (last[0]['removedLabelIds'] or [])

def record_worker(run,detail,provider,stage):
    thread=next((step['threadId'] for step in reversed(detail['steps']) if step.get('threadId')),None)
    if thread and detail['run']['status'] in ('running','waiting','paused'):
        run['active_worker']=dict(provider=provider,threadId=thread,stage=stage,round=run['round'])
    else:
        run.pop('active_worker',None)


def valid_pr_head(pr,sha):
    return pr and pr['state']=='OPEN' and pr['headRefOid']==sha and not pr.get('isDraft')


def is_merge_conflict(message):
    return 'merge commit cannot be cleanly created' in message.lower()


def queue_merge_repair(issue,run,pr,states,checkpoint):
    attempts=run.get('merge_repairs',0)
    if attempts>=MAX_MERGE_REPAIRS:
        return wait_for(issue,run,states,'Blocked',
                        'The PR still conflicts after three automatic repair attempts. Reply in the task conversation to retry.')
    comment(issue,run,'merge-conflict',
            'The PR conflicts with the target branch. Factory is repairing it and will request approval for the new commit.')
    run.update(stage='build',round=run['round']+1,merge_repairs=attempts+1,
               merge_repair=dict(head=pr['headRefOid']))
    for field in ('dashboard_approval','retry_stage','active_worker','merge_wait'):
        run.pop(field,None)
    set_status(issue,'In Progress',states)
    checkpoint()


def fetch_merge_target(path,project):
    cmd('git','fetch','origin',project['branch'],cwd=path)
    return cmd('git','rev-parse','FETCH_HEAD',cwd=path)


def proof_gap(run, project, path, evidence, *, native=False):
    from proof import missing_visual_proof
    changes=cmd('git','diff','--name-status','--no-renames',
                'origin/'+project['branch']+'...'+run['sha'],cwd=path)
    return missing_visual_proof(evidence,run.get('proof') or '',run.get('files',[]),changes,max_bytes=3*1024*1024 if native else None)


def repair_proof(issue, run, states, reason):
    if run.get('proof_retried'):
        run['retry_stage']='build'
        wait_for(issue,run,states,'Blocked','Review evidence is incomplete. '+reason)
        return
    comment(issue,run,'proof-retry','Sending the task back to collect missing evidence. '+reason)
    run['proof_retry_source']=dict(sha=run['sha'],round=run.get('evidence_round',run['round']),
                                   files=run.get('files',[]),private=run.get('private_evidence',False))
    run['feedback']='\n'.join(filter(None,[run.get('feedback'),reason,
        'Keep the existing implementation unless verification finds a defect. Capture the missing view. '
        'Factory keeps existing evidence when the checked commit is unchanged.',
        f"Previous evidence is under {HOME/'evidence'/run['key']/str(run['proof_retry_source']['round'])}. "
        "Save new files in the current evidence directory."]))
    for field in ('dashboard_approval','proof_id','prompt_id'):
        run.pop(field,None)
    run.update(stage='build',round=run['round']+1,proof_retried=True)
    set_status(issue,'In Progress',states)


def advance(issue,r,project,states,events, *, cooldowns=None, runs=(), checkpoint=lambda: None):
    if cooldowns is None:cooldowns={}
    status=issue['state']['name']
    native=issue.get('native',False)
    actual=None
    if r.get('pr') and r['stage']!='done' and status in STAGES:
        actual=ghpr(project,r['branch'],r['pr'])
        if actual and actual['mergedAt']:
            set_status(issue,'Done',states)
            r.update(merged=actual['mergedAt'],stage='done')
            merge = actual.get('mergeCommit') or {}
            if merge.get('oid'):
                r['merge_sha'] = merge['oid']
            return
    if status=='In Review' and r.get('pr') and r['stage']=='review':
        set_status(issue,'In Progress',states)
        status='In Progress'
    if status not in STAGES or status=='Done':return
    # Re-evaluate the latest human instruction on every poll until the merge succeeds.
    if r['stage']=='merge':
        r['stage']='Awaiting Approval'
    if r['stage']=='Awaiting Approval' and status in ('Awaiting Approval',WAITING_CI) and 'key' in r:
        # Inspect legacy reviews already in flight when the evidence gate is installed.
        worktree=HOME/'trees'/r['key']
        if worktree.is_dir() and r.get('proof_checked')!=review_id(r):
            evidence=HOME/'evidence'/r['key']/str(r.get('evidence_round',r['round'])) if r.get('private_evidence') else worktree
            reason=proof_gap(r,project,worktree,evidence,native=native)
            if reason:
                return repair_proof(issue,r,states,reason)
            r['proof_checked']=review_id(r)
    if r['stage'] in ATTENTION:
        replies=[] if native else sorted((c for c in issue['comments']['nodes'] if c['createdAt']>r.get('after','') and (c.get('user') or {}).get('id')==CONF['approver'] and not c.get('botActor') and not c['body'].startswith('**Factory**')),key=lambda c:c['createdAt'])
        if not replies:
            if status==r['stage']=='Blocked':
                reason=attention_reason(issue,r,status)
                legacy_github_timeout=(reason.startswith('Runner needs attention.')
                                       and 'api.github.com' in reason
                                       and any(term in reason.lower() for term in ('timed out','timeout')))
                if legacy_github_timeout and valid_pr_head(actual,r.get('sha')):
                    expected=comment_id(r,'Awaiting Approval/'+r['sha'])
                    proof=next((c for c in issue['comments']['nodes']
                                if c['id']==r.get('proof_id')==expected),None)
                    if proof:
                        approved=r.get('dashboard_approval')==review_id(r)
                        r.update(stage='Awaiting Approval',after=proof['createdAt'])
                        r.pop('prompt_id',None)
                        set_status(issue,WAITING_CI if approved else 'Awaiting Approval',states)
                        return
                legacy_evidence='Evidence is still missing. '
                if reason.startswith(legacy_evidence):
                    # Give tasks blocked by the old proof recovery one attempt with
                    # access to the evidence from their previous build.
                    r.pop('proof_retried',None)
                    return repair_proof(issue,r,states,reason.removeprefix(legacy_evidence))
            if (status==r['stage']=='Blocked' and valid_pr_head(actual,r.get('sha'))
                    and actual.get('mergeable')=='CONFLICTING'
                    and is_merge_conflict(attention_reason(issue,r,status))):
                return queue_merge_repair(issue,r,actual,states,checkpoint)
            if status not in ('Awaiting Approval',WAITING_CI) or r['stage']!='Awaiting Approval' or not r.get('pr'):return
            if not (r.get('dashboard_approval') and r['dashboard_approval']==review_id(r)) and (native or not owner_labeled(issue,r)):
                if status==WAITING_CI:set_status(issue,'Awaiting Approval',states)
                return
            if not valid_pr_head(actual,r.get('sha')):
                return wait_for(issue,r,states,'Blocked','The approved revision changed or the PR is closed or in draft. Open the PR to check its current state.')
            if actual.get('mergeable')=='CONFLICTING':
                return queue_merge_repair(issue,r,actual,states,checkpoint)
            if checks_pass(actual,project.get('requiredChecks',('test',))) and actual.get('mergeable')!='UNKNOWN':
                r['merge_wait']='merging'
                if native:
                    saved=states.read(issue['id'])['record']
                    if saved.get('run',{}).get('dashboard_approval')!=review_id(r) or saved['task']['status']!=WAITING_CI:
                        raise TaskStoreError('The stored approval no longer matches the current review.')
                try:
                    # The conditional endpoint merges directly without starting a future merge.
                    result=json.loads(cmd('gh','api','--method','PUT',
                                          f"repos/{project['repo']}/pulls/{actual['number']}/merge",
                                          '-f','merge_method=squash','-f','sha='+r['sha']))
                    if not result.get('merged'):
                        raise RuntimeError(result.get('message') or 'GitHub declined to merge the approved revision.')
                except RuntimeError as error:
                    if not is_merge_conflict(str(error)):raise
                    # GitHub may discover a changed base between the lookup and the merge.
                    r['merge_wait']='checking'
                    set_status(issue,WAITING_CI,states)
            else:
                set_status(issue,WAITING_CI,states)
                checks=actual.get('statusCheckRollup') or []
                failed={'FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED','STALE','STARTUP_FAILURE'}
                r['merge_wait']='failed' if any((c.get('conclusion') or c.get('state')) in failed for c in checks) else 'checking'
            return
        if r['stage']=='Awaiting Approval' and replies[-1]['body'].strip().lower().startswith('approve'):
            return
        r['feedback']='\n'.join(filter(None,[r.get('feedback','')]+[c['body'] for c in replies]))
        if r.get('private_evidence'):
            r.setdefault('evidence_round',r['round'])
        r['round']+=1
        for field in ('dashboard_approval','proof_retried','merge_repairs','merge_wait'):
            r.pop(field,None)
        r['stage']=r.pop('retry_stage','build')
        set_status(issue,'In Progress',states)
    if r['stage']=='done':return
    if any(x['type']=='blocks' and x['issue']['state']['type'] not in ('completed','canceled') for x in issue['inverseRelations']['nodes']):
        return wait_for(issue,r,states,'Blocked','An upstream issue is still open. Reply when the dependency is resolved.')
    stage=r['stage']
    routes=r.setdefault('routes',{})
    route_key=f"{stage}-{r['round']}"
    route=routes.get(route_key)
    mode=CONF.get('triageMode','off')
    enforce=mode=='enforce'
    assessment=None
    # A legacy pickup can already have a worker to reconnect to.
    legacy_pickup=stage=='build' and r['round']==1 and r.get('pickup_announced') and not route
    if mode!='off' and not legacy_pickup and not route and not r.get('quota_wait'):
        assessment=assess(issue,r,stage)
        recovery=r.get('merge_repair') or r.get('proof_retry_source')
        readiness=None if recovery else assessment.get('readiness')
        if enforce and readiness in DESIGN_QUESTIONS:
            r.pop('capacity_wait',None)
            r.pop('capacity_override',None)
            r['retry_stage']='build'
            return wait_for(issue,r,states,'Needs Input',DESIGN_QUESTIONS[readiness])
        if enforce and readiness=='investigate' and r.get('inspection',{}).get('round')!=r['round']:
            r['stage']=stage='inspect'
            route_key=f"{stage}-{r['round']}"
            route=routes.get(route_key)
            assessment=assess(issue,r,stage)
    capacity_wait=None
    readings=None

    def admission(readings,scores):
        if mode=='off' or not assessment:
            return scores,None
        return plan_capacity(r,assessment,CONF.get('interactiveReservePercent',15),readings,scores,
                             reservations(runs,r),CONF['providers'],cooldowns,time.time())
    attempt=1+sum(k.startswith(route_key+'-attempt-') for k in routes)
    waiting=r.get('quota_wait')
    if waiting:
        previous=waiting['provider']
        cooldowns[previous]=max(cooldowns.get(previous,0),waiting['retryAt'])
        readings=sample(HOME)
        scores=available_providers(readings,cooldowns)
        detail=t3('show',waiting['id'])
        status=detail['run']['status']
        if status=='paused' and previous in scores:
            t3('resume',waiting['id'])
        elif status=='paused' or (status=='cancelled' and waiting.get('replacing')):
            if mode!='off':
                assessment=assess(issue,r,stage)
            replacement, capacity_wait=admission(readings,scores)
            if not (replacement if enforce else scores):
                if enforce and capacity_wait:
                    r['capacity_wait']=capacity_wait
                record_worker(r,detail,previous,stage)
                return
            # Record the handoff before retiring the old worker so a restart can finish it.
            waiting['replacing']=True
            checkpoint()
            if status=='paused':
                t3('cancel',waiting['id'],'--reason','Reassigned after provider quota pause')
                if t3('show',waiting['id'])['run']['status']!='cancelled':return
            retired=routes.pop(route_key,None) or dict(
                ticket=issue['identifier'],url=issue['url'],round=r['round'],stage=stage,
                model=CONF['providers'][previous],at=now(),reason='Previous workflow paused for capacity')
            retired.update(runId=waiting['id'],provider=previous)
            routes[f'{route_key}-attempt-{attempt}']=retired
            attempt+=1
            r.pop('active_worker',None)
            route=None
        if route:
            route['runId']=waiting['id']
        r.pop('quota_wait')
        checkpoint()
    if route:
        # Legacy routes used the builder/opposite-provider convention.
        provider=route.get('provider') or (r['builder'] if stage=='build' else other_provider(r['builder']))
    else:
        # Refresh the first admission check. Waiting tasks share the polling cache.
        if readings is None:
            readings=sample(HOME,refresh=not r.get('capacity_wait'))
        scores=available_providers(readings,cooldowns)
        budget, capacity_wait=admission(readings,scores)
        eligible=budget if enforce else scores
        if not eligible:
            r['capacity_wait']=capacity_wait if enforce and capacity_wait else True
            return
        labels={x['name'] for x in issue['labels']['nodes']}
        provider=choose_provider(stage,r,labels,eligible)
        if stage=='build':r['builder']=provider
    r.pop('capacity_wait',None)
    path=prepare(r,project)
    set_status(issue,'In Progress',states)
    evidence=HOME/'evidence'/r['key']/str(r['round'])
    if stage=='build':
        brief='Implement the request in this worktree. If ambiguous return question. Run checks. Provide observed proof: for UI changes save a screenshot of the result and, when changing existing UI, a screenshot of the original with a before- prefix. For backend changes record the observed inputs and outputs. Write the human-facing technical executive summary in message: lead with what changed and its user impact, then give one to three concrete observed outcomes including any important protection or limitation. For backend work include real fixture input, response and state change directly in the summary. Keep under 120 words. Omit process chatter, logs, paths and publication instructions. Return the most useful screenshot or recording paths first in evidence, in reading order. Leave git commits, publishing and merging to the runner.'
        repair=r.get('merge_repair')
        if repair:
            if not repair.get('base'):
                repair['base']=fetch_merge_target(path,project)
                checkpoint()
            brief+=(f"\nResolve the merge conflict by running git merge --no-commit --no-ff {repair['base']}. "
                    "Resolve and stage conflicts and leave the merge open for Factory. If the target commit is already "
                    "incorporated, continue from the current tree. Verify the resolved changes.")
        evidence.mkdir(mode=0o700,parents=True,exist_ok=True)
        brief+=f' Save all evidence files in {evidence} outside the repo and return their paths relative to that directory.'
        if r.get('inspection'):
            brief+='\n\nRead-only investigation findings:\n'+r['inspection']['summary']
    elif stage=='inspect':
        brief=('Investigate the request using read-only repository inspection. Identify the relevant code and facts '
               'needed to decide how to implement it. Do not change files, run write-producing commands, install '
               'dependencies, access external services, or publish anything. Return ready with concise findings or '
               'question with the specific product decision needed from the requester. Return an empty evidence list.')
    else:
        brief='Independently review the diff from origin/'+project['branch']+' to '+r['sha']+' and inspect its proof. Focus on changed behavior and its dependencies. Factory runs the full project checks separately; run targeted checks only if needed to resolve a concrete finding. Return changes for a blocking finding, otherwise ready. Leave files unchanged.'
        if r.get('private_evidence'):
            brief+=f' Read the private proof files from {evidence}.'
    if route is None:
        if stage=='build' and r['round']==1 and r.get('pickup_announced') and attempt==1:
            model,reason=CONF['providers'][provider],'Existing build · retained original model'
        elif enforce and assessment:
            model,reason=triaged_model(assessment,provider,CONF['providers'][provider],stage=='build' and r.get('repairs'))
        else:
            from routing import select
            model,reason=select(issue,stage,provider,CONF['providers'][provider],r.get('repairs'),use_jev=not LOCAL)
        if stage=='review' and provider==r['builder']:
            reason+=' · fresh review session on the available provider'
        routes[route_key]=dict(provider=provider,ticket=issue['identifier'],url=issue['url'],stage=stage,round=r['round'],model=model,reason=reason,at=now())
        if assessment:
            routes[route_key]['triage']=dict(
                {k:v for k,v in assessment.items() if k not in ('revision','round','stage')},
                mode=mode, capacity='would_wait' if capacity_wait else
                'overridden' if r.get('capacity_override') else 'admitted')
        if stage=='inspect':
            if cmd('git','status','--porcelain',cwd=path):
                r['retry_stage']='inspect'
                routes.pop(route_key)
                return wait_for(issue,r,states,'Blocked','The investigation needs a clean worktree. Restore the worktree before retrying.')
            routes[route_key]['inspect_head']=cmd('git','rev-parse','HEAD',cwd=path)
        elif LOCAL:
            routes[route_key]['skills']=CONF.get('skills',[])
        elif not reason.startswith('Existing build'):
            skills=['principle-prove-it-works'] if stage=='build' else []
            labels={x['name'].lower() for x in issue['labels']['nodes']}
            if stage=='build' and ('bug' in labels or re.search(r'\b(bug|fix|regression|broken|crash)\b',issue['title'],re.I)):
                skills.insert(0,'tdd')
            if stage=='build' and ('complexity' in reason or 'sensitive' in reason):
                skills.insert(0,'architect')
            routes[route_key]['skills']=skills
    route=routes[route_key]
    route['skills']=[s for s in route.get('skills',[]) if (Path.home()/'.agents/skills'/s/'SKILL.md').is_file()]
    for skill in route['skills']:
        brief+='\n\n'+(Path.home()/'.agents/skills'/skill/'SKILL.md').read_text()
    if route.get('skills'):
        brief+='\nApply these practices within this single stage. Leave commits, delegation, approval and merge to the factory. For fixes report observed before/after behavior.'
    description=issue['description'] or ''
    if native and stage=='build':
        brief+=' Keep proof screenshots and recordings under 3 MiB each.'
        attachments=re.findall(r'/api/task-media\?path=factory-proof%2F([a-f0-9]{64}\.[a-z0-9]{1,8})',description)
        if attachments:
            directory=HOME/'inputs'/r['key']
            directory.mkdir(mode=0o700,parents=True,exist_ok=True)
            for name in set(attachments):
                file=directory/name
                if not file.exists():
                    temp=file.with_suffix('.tmp')
                    temp.write_bytes(states.download('/api/task-media?path=factory-proof%2F'+name))
                    temp.replace(file)
                description=description.replace('/api/task-media?path=factory-proof%2F'+name,str(file))
    payload=dict(name=issue['identifier']+' '+stage,project=str(path),provider=provider,model=route['model'],brief=brief+'\n\n'+issue['title']+'\n'+description+'\nHuman feedback and earlier findings:\n'+r.get('feedback',''))
    key=f"{r['key']}-{stage}-{r['round']}"
    if attempt>1:key+=f'-attempt-{attempt}'
    if stage=='inspect':payload['inspection']=True
    if not route.get('runId'):
        checkpoint()
        start=t3('start','factory-stage','--key',key,'--input',json.dumps(payload))
        route['runId']=start['run']['runId']
        r.pop('capacity_override',None)
        checkpoint()
    detail=t3('show',route['runId'])
    result=detail['run']
    record_worker(r,detail,provider,stage)
    if not route.get('announced'):
        skill_note=' Skills supplied: '+', '.join(route['skills']) if route.get('skills') else ''
        kind='route/'+stage+(f'/attempt-{attempt}' if attempt>1 else '')
        comment(issue,r,kind,f"{stage.capitalize()} · selected {route['model']} · {route['reason']}.{skill_note}")
        route['announced']=True
    active=result['status'] in ('running','waiting')
    measured={}
    for thread in {step['threadId'] for step in detail['steps'] if step.get('threadId')}:
        for event in usage(thread,provider,project,key,result.get('updatedAt') or now(),active=active):
            if event['id']!=thread:
                events.pop(thread,None)
            events[event['id']]=event
            measured[event['id']]=event['tokens']
    if active:return
    if 'triage' in route:
        route['triage'].update(outcome=result['status'], observedTokens=(
            sum(measured.values()) if measured and all(v is not None for v in measured.values()) else None))
    if result['status']!='completed':
        if result['status']=='paused':
            threads=[s['threadId'] for s in detail['steps'] if s.get('threadId')]
            if threads:
                thread=json.loads(cmd('t3','thread','show',threads[-1],'--base-dir',T3,'--messages','1','--json'))
                error=str(thread.get('error') or '').lower()
                if any(term in error for term in ('rate limit','rate_limit','usage limit','usage_limit','quota exceeded')):
                    attempts=r.get('quota_attempts',0)
                    deadline=next_retry(sample(HOME),provider,attempts,time.time())
                    cooldowns[provider]=deadline
                    r.update(quota_wait=dict(id=result['runId'],retryAt=deadline,provider=provider),quota_attempts=attempts+1)
                    if not attempts:comment(issue,r,'quota-'+stage,'Waiting for '+provider+' capacity. The runner will check for an available provider.')
                    return
        print(f"{now()} · {issue['identifier']} {stage} workflow {result['runId']} ended: {result.get('detail') or result['status']}",file=sys.stderr,flush=True)
        if result['status'] in ('failed','paused') and not r.get('worker_retried'):
            if stage=='review' and r.get('private_evidence'):
                r.setdefault('evidence_round',r['round'])
            r.update(round=r['round']+1,worker_retried=True)
            return
        r['retry_stage']=stage
        return wait_for(issue,r,states,'Blocked',f"The {stage} session stopped before returning a result.")
    r.pop('quota_attempts',None)
    r.pop('worker_retried',None)
    answer=result['result']['answer']
    if stage=='inspect':
        if cmd('git','status','--porcelain',cwd=path) or cmd('git','rev-parse','HEAD',cwd=path)!=route['inspect_head']:
            r['retry_stage']='inspect'
            return wait_for(issue,r,states,'Blocked','The worktree changed during read-only investigation. Restore it before retrying.')
        if answer['verdict']!='ready':
            return wait_for(issue,r,states,'Needs Input',answer['message'])
        r['inspection']=dict(round=r['round'],summary=answer['message'])
        r['stage']='build'
        return
    if answer['verdict']=='question':
        if native:r['retry_stage']=stage
        return wait_for(issue,r,states,'Needs Input',answer['message'])
    if answer['verdict']=='changes':
        r['repairs']=r.get('repairs',0)+1
        if r['repairs']>3:return wait_for(issue,r,states,'Blocked',answer['message'])
        r.update(stage='build',round=r['round']+1,feedback=answer['message']);return
    if stage=='build':
        from proof import collect_evidence, retain_evidence
        files=collect_evidence(path,evidence,answer['evidence'],cmd)
        if repair and cmd('git','diff','--name-only','--diff-filter=U',cwd=path):
            return wait_for(issue,r,states,'Blocked','Merge conflict markers are still unresolved.')
        try:
            check=cmd(*project['check'],cwd=path,retry_vitest_worker=project.get('retryVitestWorkerStart',False))
        except (RuntimeError,subprocess.TimeoutExpired) as error:
            raise VerificationError(str(error)) from error
        r.pop('verification_retried',None)
        cmd('git','add','-A',cwd=path)
        merge_head=cmd('git','rev-parse','--git-path','MERGE_HEAD',cwd=path)
        if cmd('git','diff','--cached','--name-only',cwd=path) or (path/merge_head).is_file():
            cmd('git','commit','-m',publication_title(issue,project),cwd=path)
        sha=cmd('git','rev-parse','HEAD',cwd=path)
        if repair and any(cmd('git','merge-base',sha,parent,cwd=path)!=parent for parent in repair.values()):
            return wait_for(issue,r,states,'Blocked','The conflict repair did not include both the target branch and the PR.')
        summary=answer['message']
        proof_source=r.get('proof_retry_source')
        if not proof_source and r.get('proof_retried'):
            # Recover evidence for capture retries dispatched before their source was persisted.
            proof_source=dict(sha=r.get('sha'),round=r.get('evidence_round',r['round']-1),
                              files=r.get('files',[]),private=r.get('private_evidence',False))
        if proof_source and proof_source['sha']==sha:
            previous=HOME/'evidence'/r['key']/str(proof_source['round']) if proof_source['private'] else path
            files=retain_evidence(previous,evidence,proof_source['files'],files)
            summary=r.get('proof') or summary
        r.update(sha=sha,stage='review',proof=summary,files=files,private_evidence=True,evidence_round=r['round'],check=check[-1000:])
        if not cmd('git','diff','--name-only','origin/'+project['branch']+'...HEAD',cwd=path) and not repair:
            return wait_for(issue,r,states,'Blocked','The build finished without a code change. Check the task scope before retrying.')
        reason=proof_gap(r,project,path,evidence,native=native)
        if reason:
            return repair_proof(issue,r,states,reason)
        return
    if cmd('git','status','--porcelain',cwd=path) or cmd('git','rev-parse','HEAD',cwd=path)!=r['sha']:
        return wait_for(issue,r,states,'Blocked','Worktree changed during review.')
    if r.get('private_evidence'):
        evidence=HOME/'evidence'/r['key']/str(r.get('evidence_round',r['round']))
    reason=proof_gap(r,project,path,evidence if r.get('private_evidence') else path,native=native)
    if reason:
        return repair_proof(issue,r,states,reason)
    from proof import contains_private_history, packet
    if contains_private_history(path,project['branch'],r,cmd):
        r['retry_stage']='build'
        return wait_for(issue,r,states,'Blocked','Remove private proof media from every unpublished commit, then review the cleaned branch.')
    if repair:
        if not (valid_pr_head(actual,repair['head']) or valid_pr_head(actual,r['sha'])):
            return wait_for(issue,r,states,'Blocked','The PR changed during conflict repair. Open the PR to check its current state.')
        latest=fetch_merge_target(path,project)
        if cmd('git','merge-base',r['sha'],latest,cwd=path)!=latest:
            return queue_merge_repair(issue,r,actual,states,checkpoint)
    if r.get('pr') and not actual:
        return wait_for(issue,r,states,'Blocked','Restore the pull request’s configured base and head branches, then retry.')
    cmd('git','push','origin',r['sha']+':refs/heads/'+r['branch'],cwd=path)
    pr=ghpr(project,r['branch'],r.get('pr'))
    if not pr:
        if r.get('pr'):
            return wait_for(issue,r,states,'Blocked','Restore the pull request’s configured base and head branches, then retry.')
        cmd('gh','pr','create','--repo',project['repo'],'--base',project['branch'],'--head',r['branch'],
            '--title',publication_title(issue,project),
            '--body','Prepared by Software Factory. Review the diff and check results on this pull request.')
        pr=ghpr(project,r['branch'])
    if not pr:
        raise RuntimeError('GitHub has not returned the new pull request yet.')
    if pr['state']!='OPEN' or pr['headRefOid']!=r['sha']:
        return wait_for(issue,r,states,'Blocked','The reviewed revision is no longer the open pull request head. Retry after checking the branch.')
    if pr.get('isDraft'):
        cmd('gh','pr','ready',str(pr['number']),'--repo',project['repo'])
    r['pr']=pr['url']
    msg=packet(gql,evidence if r.get('private_evidence') else path,r,upload_media=states.upload if native else None)
    wait_for(issue,r,states,'Awaiting Approval',msg)
    r['proof_checked']=review_id(r)
    r.pop('proof_retried',None)
    r.pop('proof_retry_source',None)
    r.pop('merge_repair',None)


def publication_title(issue,project):
    if project.get('publishTaskTitle') is True:
        return issue['identifier']+' '+issue['title']
    return 'Factory change · '+issue['identifier']


def other_provider(provider):
    return 'claudeAgent' if provider=='codex' else 'codex'


UNMEASURED_SCORE=50  # Treat a provider without usage readings as half used.

def available_providers(snapshot,cooldowns):
    scores={}
    for provider in CONF['providers']:
        record=snapshot.get('claude' if provider=='claudeAgent' else provider,{})
        windows=record.get('windows') or []
        if cooldowns.get(provider,0)>time.time():continue
        if record.get('unmeasured') or (LOCAL and not windows):
            scores[provider]=UNMEASURED_SCORE
            continue
        if record.get('stale') or not windows:
            continue
        if all(isinstance(w.get('used'),(int,float)) and 0<=w['used']<100 for w in windows):
            scores[provider]=max(w['used'] for w in windows)
    return scores


def choose_provider(stage,run,labels,scores):
    if stage=='review':
        reviewer=other_provider(run['builder'])
        return reviewer if reviewer in scores else min(scores,key=scores.get)
    for label,provider in [('claude','claudeAgent'),('codex','codex')]:
        if label in labels and provider in scores:return provider
    preferred=run.get('builder') or run.get('tie_breaker','codex')
    return min(scores,key=lambda provider:(scores[provider],provider!=preferred))


def update_release(run, project):
    """Read the optional release result for the merge commit from GitHub."""
    if not run.get('merge_sha') or run.get('release', {}).get('state') == 'success':
        return
    age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(run['merged'].replace('Z', '+00:00'))
    if age.days >= 7 or time.time() - run.get('release_checked', 0) < 180:
        return
    run['release_checked'] = time.time()
    sha = run['merge_sha']
    try:
        result = json.loads(cmd('gh', 'api', f"repos/{project['repo']}/commits/{sha}/status"))
    except (RuntimeError, subprocess.TimeoutExpired, ValueError):
        return
    for status in result.get('statuses', []):
        if status.get('context') == 'production/release' and status.get('creator', {}).get('login') == 'github-actions[bot]':
            run['release'] = dict(state=status['state'], label=status.get('description'), url=status.get('target_url'))
            return


proof_cache={}


def signed_proof(entry):
    body=entry['body']
    if 'https://uploads.linear.app/' not in body:return body
    current=time.monotonic()
    for key,value in list(proof_cache.items()):
        if value[0]<=current:del proof_cache[key]
    ident=entry['id']
    if ident in proof_cache:return proof_cache[ident][1]
    try:
        comment=gql('query($id:String!){comment(id:$id){body}}',
                    id=ident,file_urls_expire_in=900).get('comment')
    except (OSError,RuntimeError,ValueError):
        return body
    if not comment:return body
    result=comment['body']
    proof_cache[ident]=(current+300,result)
    return result


def dashboard_worker(run):
    worker=run.get('active_worker')
    if not worker or worker['stage']!=run['stage'] or worker['round']!=run['round']:
        return None
    try:
        environment=(T3/'userdata'/'environment-id').read_text().strip()
    except OSError:
        return None
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}',environment) or not re.fullmatch(r'[A-Za-z0-9_:-]{1,150}',worker['threadId']):
        return None
    return dict(provider=worker['provider'],stage=worker['stage'],
                sessionUrl=f"http://127.0.0.1:{T3_PORT}/{environment}/{worker['threadId']}")


def dashboard_comment_path(issue_id):
    return HOME/'dashboard-comments'/(issue_id+'.json')


def record_dashboard_comment(issue_id,command):
    path=dashboard_comment_path(issue_id)
    entries=load(path,{})
    if command['id'] in entries:return
    entries[command['id']]=dict(id=command['id'],createdAt=command['createdAt'],author='You',body=command['note'])
    path.parent.mkdir(mode=0o700,exist_ok=True)
    write(path,entries)


def task_conversation(issue):
    entries=[] if issue.get('native') else list(load(dashboard_comment_path(issue['id']),{}).values())
    for c in issue['comments']['nodes']:
        author=(c.get('user') or {}).get('name') or 'Linear'
        entries.append(dict(id=c['id'],createdAt=c['createdAt'],author=author,body=c['body'] if issue.get('native') else signed_proof(c)))
    entries.sort(key=lambda entry:(dt.datetime.fromisoformat(entry['createdAt'].replace('Z','+00:00')),entry['id']))
    if issue.get('description'):
        entries.insert(0,dict(id=issue['id'],createdAt=issue['createdAt'],
                              author=(issue.get('creator') or {}).get('name') or 'Original request',
                              body=issue['description']))
    return entries


def attention_reason(issue,run,status):
    if status not in ('Blocked','Needs Input') or run.get('stage')!=status:
        return ''
    marker=run.get('prompt_id') or comment_id(run,status)
    return next((c['body'].removeprefix('**Factory** · ') for c in issue['comments']['nodes']
                 if c['id']==marker), '')


def advance_with_recovery(issue,run,project,states,events,*,cooldowns,checkpoint,runs=()):
    retry=run.get('runner_retry') or {}
    key=f"{run['stage']}/{run['round']}"
    if retry.get('key')==key and retry['at']>time.time():
        return
    try:
        advance(issue,run,project,states,events,cooldowns=cooldowns,runs=runs,checkpoint=checkpoint)
    except (RuntimeError,subprocess.TimeoutExpired,OSError) as error:
        stage=run['stage']
        print(f"{now()} · {issue['identifier']} {stage}: {error}",file=sys.stderr,flush=True)
        attempt=retry.get('attempt',0)+1 if retry.get('key')==key else 1
        observing=issue['state']['name'] in ATTENTION and not run.get('dashboard_approval')
        if attempt<=2 or observing or isinstance(error,GitHubUnavailable):
            run['runner_retry']=dict(key=key,attempt=min(attempt,3),at=time.time()+15*2**(min(attempt,3)-1))
            return
        if isinstance(error,VerificationError) and not run.get('verification_retried'):
            run.update(round=run['round']+1,verification_retried=True)
            run['feedback']='\n'.join(filter(None,[run.get('feedback'),
                'The configured project verification failed. Diagnose and fix the failure without weakening the checks.',
                str(error)[-1200:]]))
            run.pop('runner_retry',None)
            return
        run['retry_stage']=stage if stage in ('build','inspect','review') else 'build'
        reason=('Project verification still fails after a repair attempt.' if isinstance(error,VerificationError)
                else {'Awaiting Approval':'Factory could not check or merge the pull request after retrying.',
                      'build':'Factory could not finish the build after retrying.',
                      'review':'Factory could not finish publishing the review after retrying.'}.get(stage,
                          'Factory could not finish this step after retrying.'))
        wait_for(issue,run,states,'Blocked',reason)
    run.pop('runner_retry',None)


def dashboard_task(issue, run, project, usage_totals):
    """Publish only the task fields used by the signed-in dashboard."""
    status = issue['state']['name']
    task = dict(id=issue['id'], identifier=issue['identifier'], title=issue['title'],
                project=project['name'], status=status, updatedAt=issue['updatedAt'],
                url=issue['url'],conversation=task_conversation(issue))
    if 'shortIdentifier' in issue:
        task['shortIdentifier']=issue['shortIdentifier']
    if not run:
        return task
    if issue.get('native') and status in ('Needs Input','Blocked'):
        task['replyId']=reply_id(run,status)
    reason=attention_reason(issue,run,status)
    if reason:
        task['attentionReason']=reason
    if run.get('runner_retry') and status in ('Ready for AI','In Progress',WAITING_CI):
        task['runnerRetrying']=True
    if status==WAITING_CI and run.get('merge_wait'):
        task['mergeWait']=run['merge_wait']
    task['runKey'] = run['key']
    task['tokens'] = usage_totals.get(run['key'])
    if CONF.get('triageMode','off')!='off' and run.get('assessment'):
        task['triage']={key:value for key,value in run['assessment'].items() if key!='revision'}
        task['triage']['mode']=CONF['triageMode']
    if (run.get('quota_wait') or run.get('capacity_wait')) and status in ('In Progress','Ready for AI'):
        task['waitingForCapacity']=True
        wait=run.get('capacity_wait')
        if isinstance(wait,dict):
            task['capacityWait']={**wait,'overrideQueued': run.get('capacity_override')==wait['id']}
        elif run.get('quota_wait'):
            wait=run['quota_wait']
            task['capacityWait']=dict(reason='limit',provider=wait['provider'],retryAt=wait['retryAt'])
    if status=='In Progress':
        worker=dashboard_worker(run)
        if worker:task['worker']=worker
    if run.get('pr'):
        task['pr'] = run['pr']
    if run.get('merged'):
        task['completedAt'] = run['merged']
        if run.get('release'):
            task['release'] = run['release']
        builder = run.get('builder')
        if builder in ('codex', 'claudeAgent'):
            task['platform'] = 'Codex' if builder == 'codex' else 'Claude Code'
    if status in ('Awaiting Approval',WAITING_CI) and run.get('pr') and run.get('sha') and run.get('proof_id'):
        proof = next((entry for entry in issue['comments']['nodes']
                      if entry['id'] == run['proof_id']), None)
        if proof:
            task['review'] = dict(id=review_id(run), sha=run['sha'],
                                  requirement=issue.get('description') or '',
                                  summary=run.get('proof') or '', proof=proof['body'] if issue.get('native') else signed_proof(proof))
            task['reviewQueued'] = run.get('dashboard_approval') == review_id(run)
    return task


def cloud_connection():
    if LOCAL:
        return f'http://127.0.0.1:{LOCAL_PORT}/api/snapshot',(HOME/'local-token').read_text().strip()
    endpoint=os.environ.get('FACTORY_ENDPOINT') or load(HOME/'cloud.json',{}).get('endpoint')
    if not endpoint:return None,None
    token=os.environ.get('INGEST_TOKEN') or cmd('security','find-generic-password','-s','software-factory-ingest','-w')
    return endpoint,token


def dashboard_presence(endpoint,token):
    request=Request(endpoint+'?presence=1',headers={'Authorization':'Bearer '+token})
    with urlopen(request,timeout=8) as response:
        return json.load(response)


def dashboard_request(endpoint,token,method,body=None, *, native=False):
    url=endpoint.rsplit('/',1)[0]+'/tasks'
    headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'}
    if native:headers['X-Factory-Task-Backend']='postgres'
    request=Request(url,method=method,data=json.dumps(body).encode() if body is not None else None,headers=headers)
    with urlopen(request,timeout=15) as response:
        return json.load(response) if method=='GET' else None


def acknowledge_dashboard_command(endpoint,token,command, *, native=False):
    body={'id':command['id']}
    if command.get('receiptHandle'):
        body['receiptHandle']=command['receiptHandle']
    dashboard_request(endpoint,token,'PATCH',body,native=native)


def create_dashboard_task(command,states):
    project=next((key for key,value in CONF['projects'].items() if value['name']==command['project']),None)
    target=states.get('Ready for AI')
    if not project or not target:
        raise RuntimeError('Dashboard task project or intake state is unavailable.')
    ident=command['id']
    lookup='query($id:String!){issue(id:$id){id}}'
    try:
        existing=gql(lookup,id=ident)['issue']
    except RuntimeError as error:
        if 'ENTITY_NOT_FOUND' not in str(error) and 'Entity not found' not in str(error):raise
        existing=None
    if existing:return
    description=command['description']
    for attachment in command.get('attachments',[]):
        import base64
        raw=base64.b64decode(attachment['data'],validate=True)
        media=gql('mutation($type:String!,$name:String!,$size:Int!){fileUpload(contentType:$type,filename:$name,size:$size){uploadFile{uploadUrl assetUrl headers{key value}}}}',type=attachment['type'],name=attachment['name'],size=len(raw))['fileUpload']['uploadFile']
        headers={item['key']:item['value'] for item in media['headers']}
        headers['Content-Type']=attachment['type']
        with urlopen(Request(media['uploadUrl'],data=raw,method='PUT',headers=headers),timeout=90):pass
        description+='\n\n[Task attachment]('+media['assetUrl']+')'
    result=gql('mutation($input:IssueCreateInput!){issueCreate(input:$input){success}}',
               input=dict(id=ident,teamId=CONF['team'],projectId=project,stateId=target,
                          title=command['title'],description=description))
    if not result['issueCreate']['success']:
        raise RuntimeError('Linear declined to create the dashboard task.')


def apply_review_command(command,issue,run,states):
    if not run or not run.get('sha') or run['stage']!='Awaiting Approval' or review_id(run)!=command['reviewId']:
        return
    if run.get('proof_id')!=comment_id(run,'Awaiting Approval/'+run['sha']):return
    if issue['state']['name'] not in ('Awaiting Approval',WAITING_CI):return
    if command['id']==run.get('dashboard_command'):return
    action=command['action']
    if action=='approve':
        set_status(issue,WAITING_CI,states)
        run['dashboard_approval']=command['reviewId']
    elif action=='comment':
        record_dashboard_comment(issue['id'],command)
        run.pop('dashboard_approval',None)
        run['feedback']='\n'.join(filter(None,[run.get('feedback'),command['note']]))
        set_status(issue,'In Progress',states)
        if run.get('private_evidence'):
            run.setdefault('evidence_round',run['round'])
        run['round']+=1
        run['stage']=run.pop('retry_stage','build')
    elif action=='cancel':
        set_status(issue,'Canceled',states)
        run.pop('dashboard_approval',None)
        run['stage']='done'
    run['dashboard_command']=command['id']


def reply_id(run,status):
    return f"{run['key']}/{run['round']}/{run.get('prompt_id') or status}"


def apply_capacity_override(command,issue,run):
    wait=run.get('capacity_wait') if run else None
    if (issue['state']['name'] not in ('In Progress','Ready for AI') or not isinstance(wait,dict)
            or not wait['canOverride'] or wait['id']!=command.get('capacityId')):
        return False
    # A queued action for a changed Linear requirement must never override the new plan.
    if run.get('assessment',{}).get('revision')!=revision_for(issue,run['stage'],run):
        return False
    run['capacity_override']=wait['id']
    return True


def apply_task_command(command,entry,store):
    issue,run=entry['issue'],entry['run']
    status=issue['state']['name']
    if not run:return False
    if command['action']=='run-now':
        return apply_capacity_override(command,issue,run)
    action,revision=command['action'],command['reviewId']
    if status in ('Needs Input','Blocked'):
        if action!='comment' or revision!=reply_id(run,status):return False
    elif status in ('Awaiting Approval',WAITING_CI):
        if (run['stage']!='Awaiting Approval' or not run.get('sha') or revision!=review_id(run)
                or run.get('proof_id')!=comment_id(run,'Awaiting Approval/'+run['sha'])
                or not any(c['id']==run['proof_id'] for c in issue['comments']['nodes'])):
            return False
    else:return False
    if action=='approve':
        run['dashboard_approval']=revision
        set_status(issue,WAITING_CI,store)
    elif action=='cancel':
        run.pop('dashboard_approval',None)
        run['stage']='done'
        set_status(issue,'Canceled',store)
    elif action=='comment':
        note=command['note']
        issue['comments']['nodes'].append(dict(id=command['id'],createdAt=command['createdAt'],
                                                body=note,user={'name':'You'}))
        run['feedback']='\n'.join(filter(None,[run.get('feedback'),note]))
        if run.get('private_evidence'):
            run.setdefault('evidence_round',run['round'])
        run['round']+=1
        run['stage']=run.pop('retry_stage','build')
        for field in ('dashboard_approval','merge_repairs','prompt_id','blocker','proof_retried','proof_retry_source','runner_retry','worker_retried','verification_retried','merge_wait'):
            run.pop(field,None)
        set_status(issue,'In Progress',store)
    else:return False
    return True


class NativeTasks(TaskStore):
    def __init__(self, endpoint, token):
        super().__init__(endpoint,token)
        self.entries={}
        for row in self.list():
            record=row['record']
            self.entries[record['issue']['id']]=dict(
                record=record,version=row['version'],saved=json.dumps(record,sort_keys=True))

        # The runner owns intake under its process lock. Resume after the last durable number.
        issues=[entry['record']['issue'] for entry in self.entries.values()]
        numbers=[int(issue['shortIdentifier'][2:]) for issue in issues if 'shortIdentifier' in issue]
        self.next_number=max(numbers,default=0)+1
        ordered=sorted(self.entries.values(),
                       key=lambda entry:(entry['record']['issue']['createdAt'],entry['record']['issue']['id']))
        for entry in ordered:
            record=entry['record']
            if not self.assign_short_identifier(record['issue']):
                continue
            record['task']['shortIdentifier']=record['issue']['shortIdentifier']
            entry['version']=self.save(record,entry['version'])
            entry['saved']=json.dumps(record,sort_keys=True)

    def assign_short_identifier(self, issue):
        if 'shortIdentifier' in issue or not re.fullmatch(r'FACTORY-[0-9A-F]{8}',issue['identifier']):
            return False
        issue['shortIdentifier']=f'F-{self.next_number}'
        self.next_number+=1
        return True

    def checkpoint(self, entry, usage_totals):
        record=entry['record']
        issue,run=record['issue'],record['run']
        record['task']=dashboard_task(issue,run,CONF['projects'][record['project']],usage_totals)
        durable=record
        if run and 'release_checked' in run:
            durable={**record,'run':{key:value for key,value in run.items() if key!='release_checked'}}
        saved=json.dumps(durable,sort_keys=True)
        if saved!=entry['saved']:
            entry['version']=self.save(durable,entry['version'])
            entry['saved']=saved

    def create(self, command, usage_totals):
        ident=command['id']
        entry=self.entries.get(ident)
        if not entry:
            project=next((key for key,p in CONF['projects'].items() if p['name']==command['project']),None)
            if not project:raise TaskStoreError('The queued project is unavailable.')
            description=command['description']
            for attachment in command.get('attachments',[]):
                data=base64.b64decode(attachment['data'],validate=True)
                url=self.upload(data,attachment['name'],attachment['type'])
                caption='Watch attachment' if attachment['type'].startswith('video/') else 'Task attachment'
                prefix='!' if attachment['type'].startswith('image/') else ''
                description+=f"\n\n{prefix}[{caption}]({url})"
            stamp=command['createdAt']
            issue=dict(id=ident,identifier='FACTORY-'+ident[:8].upper(),title=command['title'],
                       description=description,url='',createdAt=stamp,updatedAt=stamp,native=True,
                       creator={'name':'You'},state={'name':'Ready for AI'},labels={'nodes':[]},
                       comments={'nodes':[]},inverseRelations={'nodes':[]})
            self.assign_short_identifier(issue)
            record=dict(issue=issue,run=None,project=project,commands={})
            entry=self.entries[ident]=dict(record=record,version=0,saved=None)
        self.record_command(entry,command,usage_totals,create=True)

    def record_command(self, entry, command, usage_totals, *, create=False):
        record=entry['record']
        receipts=record['commands']
        if command['id'] in receipts:return
        applied=create or apply_task_command(command,record,self)
        receipts[command['id']]={key:command[key] for key in ('action','createdAt','reviewId','capacityId') if key in command}
        receipts[command['id']].update(applied=applied,actor=command.get('actor','Factory operator'))
        self.checkpoint(entry,usage_totals)

    def issues(self, project):
        for entry in self.entries.values():
            record=entry['record']
            if record['project']!=project:continue
            issue=record['issue']
            for relation in issue['inverseRelations']['nodes']:
                dependency=self.entries.get(relation['issue'].get('id'))
                if dependency:
                    status=dependency['record']['issue']['state']['name']
                    relation['issue']['state']['type']={'Done':'completed','Canceled':'canceled'}.get(status,'started')
            yield issue


native_tasks=None


last_command_check=0


def tick():
    global last_command_check,native_tasks
    endpoint,token=cloud_connection()
    backend='local' if LOCAL else os.environ.get('FACTORY_TASK_BACKEND') or load(HOME/'cloud.json',{}).get('taskBackend') or 'linear'
    native=backend in ('local','postgres')
    try:
        presence=dashboard_presence(endpoint,token) if endpoint else {}
    except (OSError,ValueError):
        if native:raise
        presence={}
    if (presence.get('taskBackend') or 'linear')!=backend:
        raise TaskStoreError('The dashboard and runner task backends do not match.')
    if native and native_tasks is None:
        native_tasks=NativeTasks(endpoint,token)
    states=native_tasks if native else load(HOME/'states.json',{}) or bootstrap()
    legacy_path=HOME/'runs.json'
    data_path=HOME/'native-runner.json' if native else legacy_path
    if native and not data_path.exists():
        data={'usage':load(legacy_path,{'usage':{}})['usage']}
    else:
        data=load(data_path,{'runs':{},'usage':{}})
    if native:
        data['runs']={ident:entry['record']['run'] for ident,entry in states.entries.items() if entry['record']['run']}
    cooldowns=data.setdefault('provider_cooldowns',{})
    for run in data['runs'].values():
        wait=run.get('quota_wait')
        if wait:cooldowns[wait['provider']]=max(cooldowns.get(wait['provider'],0),wait['retryAt'])
    pending={}
    viewing=presence.get('viewing',False)
    attention=[]
    tasks=[]
    usage_totals={}
    for event in data['usage'].values():
        run_key=event.get('run','').split('-',1)[0]
        tokens=event.get('tokens')
        if tokens is None:
            usage_totals[run_key]=None
        elif run_key not in usage_totals or usage_totals[run_key] is not None:
            usage_totals[run_key]=usage_totals.get(run_key,0)+tokens
    merging=native and any(e['record']['issue']['state']['name']==WAITING_CI for e in states.entries.values())
    if endpoint and (viewing or merging or presence.get('commands') or not last_command_check or time.time()-last_command_check>=(300 if native else 21600)):
        try:
            commands=dashboard_request(endpoint,token,'GET',native=native)
            last_command_check=time.time()
            for command in commands:
                if native:
                    if command['action']=='create':
                        states.create(command,usage_totals)
                    else:
                        entry=states.entries.get(command['taskId'])
                        if not entry:
                            print(f"Unknown task for command {command['id']}; queue receipt retained.",file=sys.stderr,flush=True)
                            continue
                        states.record_command(entry,command,usage_totals)
                    acknowledge_dashboard_command(endpoint,token,command,native=True)
                elif command['action']=='create':
                    try:
                        create_dashboard_task(command,states)
                        acknowledge_dashboard_command(endpoint,token,command)
                    except Exception as error:
                        print(f"Task intake failed for {command['id']}: {type(error).__name__}",file=sys.stderr,flush=True)
                else:
                    pending.setdefault(command['taskId'],[]).append(command)
            if native and len(commands)>=10:return True
        except (OSError,ValueError) as error:
            if native:raise
            print(f'Dashboard actions unavailable: {error}',file=sys.stderr,flush=True)
    pipeline=dict(ready=0,running=0,needsYou=0,blocked=0)
    pipeline_status={'Ready for AI':'ready','In Progress':'running',WAITING_CI:'running',
                     'Needs Input':'needsYou','Awaiting Approval':'needsYou','Blocked':'blocked'}
    for project_id,project in CONF['projects'].items():
        for issue in (states.issues(project_id) if native else issue_list(project_id)):
            ident=issue['id'];status=issue['state']['name']
            entry=states.entries[ident] if native else None
            r=entry['record']['run'] if native else data['runs'].get(ident)
            def checkpoint():
                if native:states.checkpoint(entry,usage_totals)
                write(data_path,data)

            for command in pending.pop(ident,[]):
                if command['action']=='run-now':
                    apply_capacity_override(command,issue,r)
                else:
                    apply_review_command(command,issue,r,states)
                if r:write(HOME/'runs.json',data)
                try:
                    acknowledge_dashboard_command(endpoint,token,command)
                except OSError as error:
                    print(f'Dashboard acknowledgement failed: {error}',file=sys.stderr,flush=True)
            status=issue['state']['name']
            if status=='Ready for AI' and (not r or r['stage']=='done'):
                key=uuid.uuid4().hex
                labels={x['name'] for x in issue['labels']['nodes']}
                preferred='claudeAgent' if len(data['runs'])%2 else 'codex'
                r=dict(key=key,branch='factory/'+issue['identifier'].lower()+'-'+key[:6],tie_breaker=preferred,stage='build',round=1,project=project_id,auto='auto-merge' in labels)
                data['runs'][ident]=r
                if native:entry['record']['run']=r
                checkpoint()
            if r:
                advance_with_recovery(issue,r,project,states,data['usage'],cooldowns=cooldowns,
                                      runs=data['runs'].values(),checkpoint=checkpoint)
                if r.get('merged'):
                    update_release(r,project)
                checkpoint()
            current_status=issue['state']['name']
            if current_status in STAGES or current_status in ('New','Todo','Backlog','Canceled') or (r and r.get('merged')):
                tasks.append(dashboard_task(issue,r,project,usage_totals))
            bucket=pipeline_status.get(current_status)
            if bucket:
                pipeline[bucket]+=1
            if current_status in ATTENTION:
                attention.append(dict(title=issue['identifier']+' '+issue['title'],status=current_status,url=issue['url'],project=project['name']))
                if r and r['stage']==issue['state']['name']=='Awaiting Approval' and r.get('pr'):
                    attention[-1].update(reviewId=review_id(r),pr=r['pr'],sha=r['sha'])
    prs=[dict(url=r['pr'],merged=r.get('merged'),title=r['branch'],project=CONF['projects'][r['project']]['name'],type=CONF['projects'][r['project']]['type']) for r in data['runs'].values() if r.get('pr')]
    projects=[{k:p[k] for k in ('name','type','repo')} for p in CONF['projects'].values()]
    waiting=[dict(branch=r['branch'],**r.get('quota_wait',{})) for r in data['runs'].values() if r.get('quota_wait') or r.get('capacity_wait')]
    snapshot=dict(tasks=tasks,routes=sorted((route for r in data['runs'].values() for route in r.get('routes',{}).values()),key=lambda x:x['at'],reverse=True)[:100],limits=sample(HOME),quotaWaits=waiting,projects=projects,synced=now(),usage=list(data['usage'].values()),attention=attention,prs=prs,pipeline=pipeline)
    write(HOME/'snapshot.json',snapshot)
    if endpoint and viewing and not LOCAL:
        req=Request(endpoint,data=json.dumps(snapshot).encode(),headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'})
        try:
            with urlopen(req,timeout=15):pass
        except OSError as error:
            print(f'Dashboard sync unavailable: {error}',file=sys.stderr,flush=True)
    return bool(viewing or pipeline['running'] or pipeline['ready'])


if __name__=='__main__':
    if not CONFIG_PATH.is_file():raise SystemExit(f'Missing {CONFIG_PATH}. Run the Factory installer first.')
    validate_config(CONF,legacy=not LOCAL and (os.environ.get('FACTORY_TASK_BACKEND') or
                    load(HOME/'cloud.json',{}).get('taskBackend'))!='postgres')
    HOME.mkdir(mode=0o700,parents=True,exist_ok=True)
    with (HOME/'runner.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:sys.exit(0)
        watching='--watch' in sys.argv
        while True:
            started=time.monotonic()
            active=False
            try:
                active=tick()
            except Exception as error:
                if native_tasks is not None:
                    native_tasks=None
                    last_command_check=0
                if not watching:raise
                print(f'{now()} · Runner poll failed: {error}',file=sys.stderr,flush=True)
            if not watching:break
            interval=15 if active else 60
            time.sleep(max(5,interval-(time.monotonic()-started)))
