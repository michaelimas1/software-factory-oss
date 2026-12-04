"""Rehearse or import Linear tasks into the inactive PostgreSQL backend."""
import argparse
import base64
from collections import Counter
from copy import deepcopy
import json
import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit
from urllib.request import urlopen

from factory import (CONF, HOME, WAITING_CI, cloud_connection, comment_id, dashboard_presence,
                     dashboard_task, gql, issue_list, load, review_id,
                     task_conversation)
from task_store import TaskStore, TaskStoreError

LINEAR_MEDIA = re.compile(r'https://(?:uploads|assets)\.linear\.app/[^\s<>)"]+')


def migrate_body(body, store, copies):
    def replace(match):
        url = match.group()
        if url not in copies:
            with urlopen(url, timeout=90) as response:
                data = response.read(100_000_001)
                content_type = response.headers.get_content_type()
            if not data or len(data) > 100_000_000:
                raise TaskStoreError('A Linear attachment is empty or exceeds the private proof upload limit.')
            filename = Path(unquote(urlsplit(url).path)).name
            copies[url] = store.upload(data, filename, content_type)
        return copies[url]
    return LINEAR_MEDIA.sub(replace, body or '')


def signed_description(issue):
    description = issue.get('description') or ''
    if LINEAR_MEDIA.search(description):
        result = gql('query($id:String!){issue(id:$id){description}}',
                     id=issue['id'], file_urls_expire_in=900)
        description = result['issue']['description'] or ''
    return description


def convert(source, project, run, store=None, copies=None):
    issue = deepcopy(source)
    issue.pop('relations', None)
    issue['native'] = True
    issue['sourceUrl'], issue['url'] = issue['url'], ''
    if run:
        run = deepcopy(run)
        status = issue['state']['name']
        if status in ('Canceled', 'Done'):
            run['stage'] = 'done'
        if status in ('Awaiting Approval', WAITING_CI):
            if not run.get('sha') or run.get('proof_id') != comment_id(run,'Awaiting Approval/'+run['sha']):
                raise TaskStoreError(f"{issue['identifier']} has no matching reviewed commit and proof.")
            if not any(row['id']==run['proof_id'] for row in issue['comments']['nodes']):
                raise TaskStoreError(f"{issue['identifier']} has no matching proof comment.")
            # A verified dashboard approval can carry across. A Linear label needs a fresh approval.
            if run.get('dashboard_approval') != review_id(run):
                run.pop('dashboard_approval', None)
                issue['state']['name'] = 'Awaiting Approval'
    if store:
        source = dict(source,description=signed_description(source))
    conversation = task_conversation(source)
    issue['comments'] = {'nodes': [
        dict(id=entry['id'],createdAt=entry['createdAt'],body=entry['body'],user={'name':entry['author']})
        for entry in conversation if entry['id'] != issue['id']
    ]}
    if store:
        issue['description'] = migrate_body(source['description'],store,copies)
        for entry in issue['comments']['nodes']:
            entry['body'] = migrate_body(entry['body'],store,copies)
    task = dashboard_task(issue,run,CONF['projects'][project],{})
    return dict(issue=issue,project=project,run=run,task=task,commands={})


def collect(store=None):
    runs = load(HOME/'runs.json',{'runs':{}})['runs']
    records, seen, copies = [], set(), {}
    for project in CONF['projects']:
        for issue in issue_list(project):
            ident = issue['id']
            seen.add(ident)
            records.append(convert(issue,project,runs.get(ident),store,copies))
    missing = set(runs)-seen
    if missing:
        raise TaskStoreError(f'{len(missing)} persisted runs are absent from the configured projects.')
    return records, copies


def archive(path, records):
    with open(path,'x',opener=lambda name,flags:os.open(name,flags,0o600)) as output:
        json.dump(records,output,indent=2)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--import-into-inactive-backend',action='store_true')
    parser.add_argument('--backup',type=Path)
    parser.add_argument('--export-postgres',type=Path,metavar='PRIVATE_BACKUP')
    args=parser.parse_args()
    if args.export_postgres:
        store=TaskStore(*cloud_connection())
        records=[row['record'] for row in store.list()]
        urls=set(re.findall(r'/api/task-media\?path=factory-proof%2F[a-f0-9]{64}\.[a-z0-9]{1,8}',
                            json.dumps(records)))
        media={url:base64.b64encode(store.download(url)).decode('ascii') for url in sorted(urls)}
        archive(args.export_postgres,{'tasks':records,'media':media})
        print(json.dumps({'tasks':len(records),'privateMediaBackedUp':len(media)}))
        return
    store=TaskStore(*cloud_connection()) if args.import_into_inactive_backend else None
    if store:
        if dashboard_presence(*cloud_connection()).get('taskBackend') == 'postgres':
            raise SystemExit('Stop intake and switch the hosted backend out of PostgreSQL mode before importing.')
        store.request('task-state','PUT')
    records,copies=collect(store)
    if args.backup:
        archive(args.backup,records)
    if store:
        current={row['record']['issue']['id']:row for row in store.list()}
        extra=set(current)-{record['issue']['id'] for record in records}
        if extra:
            raise TaskStoreError(f'The database contains {len(extra)} tasks outside this import.')
        for record in records:
            previous=current.get(record['issue']['id'])
            if previous and previous['record']['commands']:
                raise TaskStoreError('An existing task has processed commands. Import would overwrite its decisions.')
        for record in records:
            previous=current.get(record['issue']['id'])
            store.save(record,previous['version'] if previous else 0)
        saved={row['record']['issue']['id']:row['record'] for row in store.list()}
        if saved!={record['issue']['id']:record for record in records}:
            raise TaskStoreError('Import verification failed.')
    print(json.dumps({'tasks':len(records),'withRuns':sum(bool(r['run']) for r in records),
                      'statuses':dict(Counter(r['task']['status'] for r in records)),
                      'privateMediaCopied':len(copies),'imported':bool(store)}))


if __name__=='__main__':
    main()
