"""Read every restored event and compare authenticated evidence to the original snapshot."""
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import urllib.request

root = Path.cwd().parent
assert Path.cwd().name == 'restored' and (root / 'sql.sock').is_socket()
assert os.environ['HAWKEYE_DSN'] == f'root@unix({root}/sql.sock)/stage_ci?parseTime=true&loc=UTC'
base = 'http://127.0.0.1:18081'
client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def read(path, data=None):
    with client.open(base + path, data, timeout=5) as r:
        assert r.geturl() == base + path and r.status == 200
        return r.read()


assert read('/login', json.dumps(dict(username='testadmin', password=os.environ['ADMIN_PASS'])).encode()) == b'OK'
events = json.loads(read('/api/events'))['events']
names = {e['Filename'] for e in events}
assert len(names) == len(events) == len({e['ID'] for e in events}) == 22
for folder in [root / 'uploads', Path('uploads')]:
    assert {f.name for f in folder.rglob('*.jpg')} == names
    assert not list(folder.rglob('*.pending'))
for name in names:
    assert Path(name).name == name
    expected = hashlib.sha256((root / 'uploads' / name).read_bytes()).digest()
    assert hashlib.sha256(read('/uploads/' + name)).digest() == expected
print('Restored 22 events and verified all 22 JPEG digests via authenticated API')
