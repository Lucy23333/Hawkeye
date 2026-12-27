"""Disposable CI server only, after browser-queue.cjs. No external endpoints."""
import http.client
import http.cookies
import json
import os
from pathlib import Path
import secrets
import time

assert os.environ["HAWKEYE_ADDR"] == "127.0.0.1:18081"
assert os.environ["HAWKEYE_ACCESS_CONTROL"] == "1"
schema = os.environ["HAWKEYE_DSN"].split("?")[0].rsplit("/", 1)[1]
assert schema == "stage_ci" or schema.startswith("hk_test_")


def call(who, path, data=None, status=200, key="", csrf=True, stream=False):
    c = http.client.HTTPConnection("127.0.0.1", 18081, timeout=18)
    headers = {"Content-Type": "application/json"}
    if who:
        headers["Cookie"] = who.output(header="", sep=";").strip()
        if csrf:
            headers["X-CSRF-Token"] = who["csrf"].value
    if key:
        headers["X-Device-Key"] = key
    body = json.dumps(data) if data is not None else None
    c.request("POST" if body else "GET", path, body, headers)
    r = c.getresponse()
    assert r.status == status, (path, r.status, status)
    if stream:
        return r
    for name, value in r.getheaders():
        if name.lower() == "set-cookie":
            who.load(value)
    b = r.read()
    c.close()
    if b.startswith((b"{", b"[")):
        return json.loads(b)
    return b


def login(username, password):
    jar = http.cookies.SimpleCookie()
    call(jar, "/login", dict(username=username, password=password))
    return jar


admin = login(os.environ["ADMIN_USER"], os.environ["ADMIN_PASS"])
device = "ACCESS-CI"
devices = "/api/access/devices"
users = "/api/access/users"
issue = dict(action="issue", id=device, ttl_seconds=300)
call(admin, devices, issue, 403, csrf=False)
first = call(admin, devices, issue)["key"]


def beat(token, expected, name=device):
    call(None, "/api/heartbeat", dict(device_id=name, state="active"), expected, token)


beat(first, 204)
for state in ("starting", "inference_stale", "stalled", "paused", "degraded", "active"):
    pending = state != "active"
    payload = dict(device_id=device, state=state, queue_length=int(pending), oldest_ms=40 if pending else 0,
                   last_frame_ms=100, last_inference_ms=50)
    call(None, "/api/heartbeat", payload, 204, first)
    health = next(d["health"] for d in call(admin, "/api/devices") if d["id"] == device)
    assert all(health[k] == v for k, v in payload.items() if k != "device_id")
call(None, "/api/heartbeat", dict(payload, state="offline"), 400, first)
print("Device heartbeat, frame and inference states, pause and queue drain PASS")
beat(first, 403, "OTHER-CI")
beat(os.environ["DEVICE_KEY"], 403)
call(None, "/api/events/subscribe", status=401, key=first)
second = call(admin, devices, issue)["key"]
beat(first, 401)
beat(second, 204)
call(admin, devices, dict(action="revoke", id=device), 204)
beat(second, 401)
short = call(admin, devices, dict(issue, ttl_seconds=1))["key"]
time.sleep(1.1)
beat(short, 401)
print("Device binding, credential rotation, expiry, revocation and CSRF PASS")

name, password = "scoped-ci", secrets.token_hex(20)
scope = "WEB-QUEUE-CI"
account = dict(action="set", username=name, password=password, role="operator", devices=[scope])
call(admin, users, account, 204)
op = login(name, password)
other = next(e for e in call(admin, "/api/events")["events"] if e["DeviceID"] != scope)
rows = call(op, "/api/events")["events"]
assert rows and all(e["DeviceID"] == scope for e in rows)
assert call(op, "/api/queue")["total"] == len(rows)
allowed = rows[0]["Filename"]
call(op, "/uploads/"+allowed)
call(op, "/uploads/"+other["Filename"], status=404)
call(op, "/api/events/history?id="+str(other["ID"]), status=404)
call(op, "/api/events/update", dict(filename=other["Filename"], status="closed"), 404)
call(op, "/api/events/update", dict(filename=allowed, status="closed"))
call(op, "/delete", {}, 403)
call(op, devices, issue, 403)
sse = call(op, "/api/events/subscribe", stream=True)
assert sse.readline() == b": ready\n"
call(admin, users, dict(account, role="viewer"), 204)
call(op, "/api/session", status=401)
assert not sse.read().strip(), "stream continued after role change"
viewer = login(name, password)
assert all("health" not in d for d in call(viewer, "/api/devices"))
for e in call(viewer, "/api/events")["events"]:
    assert e["DeviceID"] == scope and not any(e[k] for k in ("Filename", "Tags", "AIAnalysis"))
call(viewer, "/uploads/"+allowed, status=403)
call(viewer, "/api/events/update", dict(filename=allowed, status="open"), 403)
call(viewer, "/api/events/subscribe", status=403)
call(admin, users, dict(action="revoke", username=name), 204)
call(viewer, "/api/session", status=401)
audit = Path("server.log").read_text()
assert "actor=operator:" in audit and "actor=viewer:" in audit and "status=403" in audit
assert not any(value in audit for value in (first, second, short, password, allowed, name))
print("Role change ends SSE, scoped evidence and updates, redaction and revocation PASS")
