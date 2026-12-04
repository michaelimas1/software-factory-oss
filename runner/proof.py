"""Publish a concise review packet with workspace-hosted media."""
import mimetypes
import re
from shutil import copyfile
from pathlib import Path

MEDIA_SUFFIXES={'.png','.jpg','.jpeg','.webp','.gif','.mp4','.webm','.mov'}
from urllib.request import Request,urlopen

def upload(gql,file):
    mime=mimetypes.guess_type(file.name)[0]
    data=gql('mutation($type:String!,$name:String!,$size:Int!){fileUpload(contentType:$type,filename:$name,size:$size){uploadFile{uploadUrl assetUrl headers{key value}}}}',type=mime,name=file.name,size=file.stat().st_size)['fileUpload']['uploadFile']
    headers={h['key']:h['value'] for h in data['headers']}
    headers['Content-Type']=mime
    with urlopen(Request(data['uploadUrl'],data=file.read_bytes(),method='PUT',headers=headers),timeout=90):pass
    return data['assetUrl']


def collect_evidence(worktree, directory, names, git):
    # Older builds may still return paths in the worktree. Move their untracked
    # media before staging the code, including screenshots omitted from the report.
    worktree=Path(worktree).resolve()
    directory=Path(directory).resolve()
    # The evidence directory belongs to this build. Include captures the worker saved
    # there but left out of its result, after the explicitly ordered files.
    discovered=sorted(str(file.relative_to(directory)) for file in directory.rglob('*')
                      if file.suffix.lower() in MEDIA_SUFFIXES and not file.is_symlink())
    reported=[name for name in names if not Path(name).is_absolute() and '..' not in Path(name).parts
              and Path(name).suffix.lower() in MEDIA_SUFFIXES]
    paths=('proof/',*reported)
    untracked=git('git','--literal-pathspecs','ls-files','--others','-z','--',*paths,cwd=worktree)
    staged=git('git','--literal-pathspecs','diff','--cached','--diff-filter=A','--name-only','-z','--',*paths,cwd=worktree)
    legacy={name for name in (untracked+staged).split('\0') if Path(name).suffix.lower() in MEDIA_SUFFIXES}
    for name in sorted(legacy):
        source=worktree/name
        if source.is_symlink() or worktree not in source.resolve().parents or not source.is_file():
            continue
        target=directory/name
        if directory not in target.resolve().parents:
            continue
        target.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        source.replace(target)
    files=[]
    for name in [*names,*discovered]:
        source=(directory/name).resolve()
        if directory in source.parents and source.is_file() and source.suffix.lower() in MEDIA_SUFFIXES:
            relative=str(source.relative_to(directory))
            if relative not in files:
                files.append(relative)
    return files

def contains_private_history(worktree,base,run,git):
    # A proof image deleted in a later commit is still uploaded with the branch.
    reported=[] if run.get('private_evidence') else [
        name for name in run.get('files',[]) if not Path(name).is_absolute() and '..' not in Path(name).parts
        and Path(name).suffix.lower() in MEDIA_SUFFIXES]
    revisions='origin/'+base+'..'+run['sha']
    files=git('git','--literal-pathspecs','log','--full-history','-m','--no-renames','--format=','--name-only','-z',
              '--diff-filter=ACMR',revisions,'--','proof/',*reported,cwd=worktree)
    return any(Path(name).suffix.lower() in MEDIA_SUFFIXES for name in files.split('\0'))


def proof_media(path, names):
    root=path.resolve()
    media=[]
    for item in names:
        file=(root/item).resolve()
        if (root in file.parents and file not in media and file.suffix.lower() in MEDIA_SUFFIXES
                and file.is_file() and file.stat().st_size > 0):
            media.append(file)
    before=[file for file in media if re.match(r'^before(?:[-_\s]|$)',file.stem,re.I)]
    after=[file for file in media if file not in before]
    return before, after


def retain_evidence(previous, directory, previous_names, names):
    directory=directory.resolve()
    previous=previous.resolve()
    before, after=proof_media(previous,previous_names)
    for source in [*before,*after]:
        name=source.relative_to(previous)
        target=(directory/name).resolve()
        if directory not in target.parents:
            continue
        if not target.exists():
            target.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            copyfile(source,target)
        if str(name) not in names:
            names.append(str(name))
    return names


def missing_visual_proof(path, summary, names, changes, *, max_bytes=None):
    if not summary.strip():
        return 'Record the observed results in the proof summary.'
    updated_ui=[]
    for change in changes.splitlines():
        status, _, name=change.partition('\t')
        file=Path(name.lower())
        if {'test','tests','__tests__','proof','api'}.intersection(file.parts):
            continue
        if any(marker in file.stem for marker in ('.test','.spec','.stories')):
            continue
        if file.suffix in {'.css','.scss','.sass','.less','.html','.jsx','.tsx','.vue','.svelte','.astro','.swiftui'} or (
                file.suffix in {'.js','.mjs','.ts'} and file.parts and file.parts[0] in {'public','components','pages'}):
            updated_ui.append(status)
    before,after=proof_media(path,names)
    if max_bytes and any(file.stat().st_size>max_bytes for file in before+after):
        return 'Replace proof files over 3 MiB with smaller captures.'
    if not updated_ui:
        return
    if not after:
        return 'Capture a screenshot or recording of the changed UI.'
    if not before and any(status != 'A' for status in updated_ui):
        return 'Capture the original UI and name that evidence with a before- prefix.'


def packet(gql,path,run, *, upload_media=None):
    before,after=proof_media(path,run['files'])
    parts=[run['proof'].strip()]
    # Keep both sides visible even when the builder returned many files of one side.
    if before and after:
        before=before[:2]
    after=after[:4-len(before)] if len(before)<4 else []
    before=before[:4]
    media=before+after
    sections=[('## Before',before),('## After',[file for file in media if file not in before])] if before else [(None,media)]
    for heading,files in sections:
        if heading and files:parts.append(heading)
        for file in files:
            caption=re.sub(r'^before\W*','',file.stem,flags=re.I).replace('-',' ').replace('_',' ').capitalize() or 'Before'
            if upload_media and file.stat().st_size>3*1024*1024:
                run['retry_stage']='build'
                raise RuntimeError(f'Proof file exceeds 3 MiB: {file.name}. Reply to retry with a smaller recording or screenshot.')
            url=upload_media(file.read_bytes(),file.name,mimetypes.guess_type(file.name)[0]) if upload_media else upload(gql,file)
            parts.append(f'![{caption}]({url})' if file.suffix.lower() not in ('.mp4','.webm','.mov') else f'[Watch {caption}]({url})')
    instruction='Approve or reply with changes in the Control Center.' if upload_media else 'Add **approved** to merge, or reply with changes.'
    parts.append(f"[PR · {run['sha'][:7]}]({run['pr']}) · {instruction}")
    return '\n\n'.join(parts)
