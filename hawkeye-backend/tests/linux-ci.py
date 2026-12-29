"""GitHub-hosted runners only. No production inputs or exported credentials."""
import base64
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zlib

SCRIPT = Path(__file__).resolve().parents[1] / "deploy/linux/hawkeye.py"
sys.path.insert(0, str(SCRIPT.parent))
from hawkeye import Instance, DOCKER, run, inventory

URL = "http://127.0.0.1:18082"
LIVE = "ab" * 16
DELETED = "cd" * 16
CAPTURED_MS = 1700000000000  # Stable across both runners.


def png(offset=0):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind+data))
    rows = b"".join(b"\0"+bytes((x*y+offset) % 251 for x in range(64)) for y in range(64))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64,64,8,0,0,0,0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def cli(*args, reject=False):
    p = subprocess.run([sys.executable, "-B", SCRIPT, state, *args], check=not reject)
    if reject:
        assert p.returncode != 0, "unsafe operation was accepted"


def credentials():
    return dict(line.split("=", 1) for line in (state/"app.env").read_text().splitlines())


def session():
    cookies = http.cookiejar.CookieJar()
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(cookies))
    body = json.dumps({"username": "operator", "password": credentials()["ADMIN_PASS"]}).encode()
    with client.open(URL+"/login", body, timeout=5) as r:
        assert r.read() == b"OK"
    return client, next(c.value for c in cookies if c.name == "csrf")


def upload(key=None, people=1):
    boundary = "fixture-hawkeye-10"
    data = b""
    fields = [("device_id","CI10"), ("capture_source","detector"), ("person_count",people)]
    if key:
        fields.extend([("request_id",key), ("captured_ms",CAPTURED_MS)])
    for k, v in fields:
        data += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    data += f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="test.png"\r\n\r\n'.encode()
    data += png(1 if key else 0)+f'\r\n--{boundary}--\r\n'.encode()
    headers = {"Content-Type": "multipart/form-data; boundary="+boundary,
               "X-Device-Key": credentials()["DEVICE_KEY"], "Accept": "application/json"}
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with client.open(urllib.request.Request(URL+"/upload", data=data, headers=headers), timeout=10) as r:
        result = json.load(r)
    assert result["rule"]["status"] == "alert"
    if key:
        assert result["request_id"] == key and result["rule"]["captured_ms"] == CAPTURED_MS
    return result


def verify_receipts():
    ack = upload(LIVE)
    assert ack["id"] == 2 and ack["duplicate"] is True
    for key, people, status in [(LIVE, 2, 409), (DELETED, 1, 410)]:
        try:
            upload(key, people)
        except urllib.error.HTTPError as err:
            assert err.code == status
        else:
            raise AssertionError("Conflicting or deleted capture accepted")


def verify(count=1, version="v1.1.0"):
    client, _ = session()
    def read(path):
        with client.open(URL+path, timeout=10) as r:
            return r.read()
    health = json.loads(read("/health"))
    assert health["status"] == "ok" and health["ai"] == "disabled" and health["version"] == version, health
    stats = json.loads(read("/api/queue"))
    assert stats["total"] == stats["alerts"] == count and stats["pending"] == count-1
    rows = json.loads(read("/api/events"))["events"]
    assert len(rows) == count and rows[-1]["Status"] == "closed"
    for e in rows:
        assert read("/uploads/"+e["Filename"]) == png(1 if e["ID"] == 2 else 0)
    log = json.loads(read("/api/events/history?id=1"))["steps"]
    assert [s["State"] for s in log if s["Kind"]=="admin"] == ["closed"]


def inspect(app):
    ident = app.compose("ps", "-q", "app",capture_output=True,text=True).stdout.strip()
    return json.loads(run([*DOCKER, "inspect", ident], capture_output=True).stdout)[0]


def crash(app):
    c = inspect(app)
    cfg = c["HostConfig"]
    assert cfg["RestartPolicy"]["Name"] == "unless-stopped"
    assert cfg["LogConfig"]["Config"] == {"max-size":"8m","max-file":"3"}
    assert cfg["PortBindings"]["8080/tcp"][0]["HostIp"] == "127.0.0.1"
    assert c["Config"]["User"].split(":")[0] == str(os.getuid())
    assert cfg["ReadonlyRootfs"] and cfg["Init"]
    # Only signal the Go child inside this disposable container's PID namespace.
    try:
        app.compose("exec","-T","app","sh","-ec",
                'for p in /proc/[0-9]*; do if [ "$(readlink "$p/exe")" = /usr/local/bin/hawkeye ]; then '
                'kill -9 "${p##*/}"; exit 0; fi; done; exit 1')
    except subprocess.CalledProcessError:
        pass  # PID namespace may exit before the exec stream closes.
    for _ in range(70):
        time.sleep(1)
        result = run([*DOCKER,"inspect",c["Id"]], capture_output=True)
        obj = json.loads(result.stdout)[0]
        if obj["RestartCount"] > c["RestartCount"] and obj["State"]["Health"]["Status"] == "healthy":
            verify()
            print("PASS crash recovery, loopback port, log rotation policy and evidence")
            return
    raise RuntimeError("No automatic recovery")


def export(snapshot):
    # Carry only this exact synthetic fixture to the second runner via a job
    # output. No state, credentials, runner paths, or uploaded artifacts.
    files = inventory(snapshot)
    pictures = [name for name in files if name.startswith("uploads/")]
    assert sorted(files[p] for p in pictures) == sorted(hashlib.sha256(png(i)).hexdigest() for i in (0, 1))
    assert set(files) == {"database.sql","manifest.json",*pictures}
    # The rule JSON legitimately contains the schedule ("always"). Check
    # actual secrets, including individual DB passwords, across all files.
    app_env = credentials()
    db_env = dict(line.split("=",1) for line in (state/"db.env").read_text().splitlines())
    private = (app_env["ADMIN_PASS"], app_env["DEVICE_KEY"], app_env["HAWKEYE_DSN"],
               db_env["MYSQL_PASSWORD"], db_env["MYSQL_ROOT_PASSWORD"])
    assert all(private)
    for name in files:
        payload = (snapshot/name).read_bytes()
        assert not any(value.encode() in payload for value in private), "Credential in output"
    data = {name:base64.b64encode((snapshot/name).read_bytes()).decode() for name in files}
    encoded = base64.b64encode(zlib.compress(json.dumps(data).encode())).decode()
    assert len(encoded) < 50000
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print("synthetic="+encoded, file=out)


def origin(tmp, app):
    previous = Path(os.environ["GITHUB_WORKSPACE"])/"prior/hawkeye-backend"
    cli("build","before","--source",previous)
    cli("build","current")
    cli("start","before")
    first = upload()
    assert first["id"] == 1
    client, csrf = session()
    body = json.dumps({"filename":first["filename"], "status":"closed"}).encode()
    req = urllib.request.Request(URL+"/api/events/update",data=body,headers={"X-CSRF-Token":csrf})
    assert json.load(client.open(req, timeout=5))["status"] == "ok"
    verify(version="v1.0")
    cli("upgrade","current",tmp/"before-upgrade")
    assert inspect(app)["Config"]["Image"] == app.image("current")
    verify()
    cli("rollback")
    assert inspect(app)["Config"]["Image"] == app.image("before")
    verify(version="v1.0")
    cli("rollback")
    assert inspect(app)["Config"]["Image"] == app.image("current")
    verify()
    print("PASS compatible upgrade, rollback and reactivation")
    broken = tmp/"broken"
    broken.mkdir()
    (broken/"Dockerfile").write_text('FROM scratch\nENTRYPOINT ["/intentionally-missing"]\n')
    run([*DOCKER,"build","-t",app.image("broken"),broken])
    cli("upgrade","broken",tmp/"before-bad",reject=True)
    assert inspect(app)["Config"]["Image"] == app.image("current")
    verify()
    print("PASS failed release reverted")
    crash(app)
    cli("status")
    cli("logs")
    live = upload(LIVE)
    assert live["id"] == 2 and live["duplicate"] is False
    gone = upload(DELETED)
    assert gone["id"] == 3
    client, csrf = session()
    req = urllib.request.Request(URL+"/delete?id=3&filename="+gone["filename"], data=b"",
                                 headers={"X-CSRF-Token":csrf})
    assert json.load(client.open(req, timeout=5))["deleted"] == 3
    verify_receipts()
    # The old server must still read both generations of evidence. Keep it
    # read-only until the new server can enforce request IDs again.
    cli("rollback")
    verify(2, version="v1.0")
    cli("rollback")
    verify(2)
    verify_receipts()
    print("PASS evidence, live receipt and deletion marker across a second rollback")
    cli("backup",tmp/"snapshot")
    cli("backup",tmp/"snapshot",reject=True)
    verify(2)
    meta = json.loads((tmp/"snapshot"/"manifest.json").read_text())
    assert meta["counts"]["capture_receipts"] == 2
    export(tmp/"snapshot")


def reject_incomplete(tmp):
    # Invalid inputs must not allocate the target volume or consume fresh state.
    bad = tmp/"invalid"
    bad.mkdir()
    sql = bad/"database.sql"
    sql.write_bytes(b"-- fixture\n")
    counts = dict.fromkeys(("devices", "events", "event_history", "event_tasks"), 0)
    def reject(value):
        meta = {"format":1, "release":"current", "counts":value,
                "sha256":{"database.sql":hashlib.sha256(sql.read_bytes()).hexdigest()}}
        (bad/"manifest.json").write_text(json.dumps(meta))
        cli("restore",bad,reject=True)
        assert Instance(state).info["phase"] == "new"
    reject(counts)  # Missing empty uploads directory.
    (bad/"uploads").mkdir()
    for value in (list(counts), dict(counts, events=False), dict(counts, events=-1),
                  dict(counts, mobile_devices=0), dict(counts, access_accounts=0), dict(counts, unknown=0)):
        reject(value)
    sql.write_bytes(b"")
    reject(counts)
    print("PASS incomplete snapshots rejected before import")


def destination(tmp, app):
    import re
    package = tmp/"transferred"
    (package/"uploads").mkdir(parents=True)
    data = json.loads(zlib.decompress(base64.b64decode(os.environ.pop("FIXTURE"),validate=True)))
    for name, value in data.items():
        assert name in ("database.sql","manifest.json") or re.fullmatch(r"uploads/[0-9.-]+_[0-9a-f]+_evidence\.jpg",name)
        (package/name).write_bytes(base64.b64decode(value,validate=True))
    cli("build","current")
    reject_incomplete(tmp)
    sql = package/"database.sql"
    original = sql.read_bytes()
    sql.write_bytes(original+b"\n")
    cli("restore",package,reject=True)
    assert Instance(state).info["phase"] == "new"
    sql.write_bytes(original)
    cli("restore",package)
    cli("start","current")
    verify_receipts()
    verify(2)
    cli("restore",package,reject=True)
    uploaded = upload()
    assert uploaded["id"] > 3
    cli("stop")
    cli("start")
    verify_receipts()
    verify(3)
    print("PASS restored receipt, conflict and deletion marker survived restart")
    cli("status")
    print("PASS separate runner restore, tamper rejection, nonempty refusal, new alert and restart")


if __name__ == "__main__":
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert not sys.flags.optimize
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as folder:
        tmp = Path(folder)
        state = tmp/"private"
        cli("init")
        app = Instance(state)
        try:
            if sys.argv[1] == "origin":
                origin(tmp,app)
            else:
                destination(tmp,app)
        finally:
            # Only this randomly named, CI-created project is disposable.
            app.compose("down","--volumes","--timeout","10")
