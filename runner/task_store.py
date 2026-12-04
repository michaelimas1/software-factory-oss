"""The Mac runner's client for the hosted task store."""
import base64
import hashlib
import json
import re
from urllib.parse import quote
from urllib.request import Request, urlopen


class TaskStoreError(Exception):
    """A failed cloud operation must stop the poll before a merge or queue acknowledgement."""


class TaskStore:
    def __init__(self, endpoint, token):
        if not endpoint or not token:
            raise TaskStoreError('The PostgreSQL runner needs a hosted endpoint and ingest credential.')
        self.base = endpoint.rsplit('/', 1)[0]
        self.headers = {'Authorization': 'Bearer '+token, 'Content-Type': 'application/json'}

    def request(self, path, method='GET', body=None):
        data = json.dumps(body).encode() if body is not None else None
        request = Request(self.base+'/'+path, data=data, headers=self.headers, method=method)
        try:
            with urlopen(request, timeout=30) as response:
                return json.load(response) if response.status != 204 else None
        except (OSError, ValueError) as error:
            raise TaskStoreError(f'{method} {path} failed: {error}') from error

    def list(self):
        return self.request('task-state')

    def read(self, task_id):
        return self.request('task-state?id='+quote(task_id, safe=''))

    def save(self, record, version):
        return self.request('task-state', 'POST', {
            'id': record['issue']['id'], 'version': version, 'record': record,
        })['version']

    def upload(self, data, filename, content_type):
        suffix = filename.rsplit('.', 1)[-1].lower()
        if not re.fullmatch(r'[a-z0-9]{1,8}', suffix):
            suffix = 'bin'
        if not re.fullmatch(r'(image/(png|jpeg|webp|gif|avif)|video/(mp4|webm|quicktime)|audio/(mpeg|mp4|wav|webm|ogg))', content_type or ''):
            content_type = 'application/octet-stream'
            suffix = 'bin'
        digest = hashlib.sha256(content_type.encode()+b'\0'+data).hexdigest()
        path = f'factory-proof/{digest}.{suffix}'
        if len(data)>3*1024*1024:
            raise TaskStoreError(f'Private proof exceeds the 3 MiB file limit: {filename}')
        self.request('task-media', 'POST', {'path': path, 'type': content_type,
                                           'data': base64.b64encode(data).decode('ascii')})
        return '/api/task-media?path='+quote(path, safe='')

    def download(self, url):
        request = Request(self.base.rsplit('/',1)[0]+url, headers={'Authorization': self.headers['Authorization']})
        try:
            with urlopen(request, timeout=30) as response:
                return response.read(3*1024*1024+1)
        except OSError as error:
            raise TaskStoreError(f'Private task attachment could not be downloaded: {error}') from error
