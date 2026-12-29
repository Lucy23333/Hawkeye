"""Run only inside mobile-ci.sh's disposable working directory after mobile.cjs."""
import http.cookiejar
import http.server
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import threading
import time
import urllib.request

root = Path.cwd()
addr = "http://127.0.0.1:18081"
assert os.environ["HAWKEYE_ADDR"] == addr[7:]
dsn = os.environ["HAWKEYE_DSN"]
mac = dsn == f"root@unix({root}/sql.sock)/stage_ci?parseTime=true&loc=UTC"
assert (mac and (root / "sql.sock").is_socket()) or ("@tcp(127.0.0.1:" in dsn and "/stage_ci?" in dsn)
folder = root / "recovery"
folder.mkdir()
(folder / "uploads").mkdir()
sample = next((root / "uploads").glob("*.jpg"))
for number in range(1, 151):
    shutil.copyfile(sample, folder / "uploads" / f"task-{number}.jpg")

blocked = threading.Event()
release = threading.Event()
receipts = []
body_bytes = {"notice": 0, "describe": 0}
byte_lock = threading.Lock()


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        with byte_lock:
            body_bytes[self.path.lstrip("/")] += len(body)
        data = json.loads(body)
        code = 200
        if self.path == "/notice":
            message = data["markdown"]["text"]
            receipts.append(message)
            if len(receipts) == 1:
                code = 503
            result = {"errcode": 1 if "REJECT" in message else 0}
        else:
            if not blocked.is_set():
                blocked.set()
                release.wait(20)
                return
            result = {"choices": [{"message": {"content": "synthetic"}}]}
        self.send_response(code)
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


mock = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("cert.pem", "key.pem")
mock.socket = tls.wrap_socket(mock.socket, server_side=True)
threading.Thread(target=mock.serve_forever, daemon=True).start()
local = f"https://127.0.0.1:{mock.server_port}"
env = dict(os.environ, SSL_CERT_FILE=str(root / "cert.pem"), HAWKEYE_AI_MODE="cloud",
           HAWKEYE_MOBILE_ADDR="", HAWKEYE_MOBILE_CERT="", HAWKEYE_MOBILE_KEY="",
           AI_ENDPOINT=local+"/describe", AI_MODEL="fixture", AI_KEY="test-only",
           DING_WEBHOOK=local+"/notice", UPLOAD_RETENTION_DAYS="0", NO_PROXY="127.0.0.1")
cookies = http.cookiejar.CookieJar()
client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(cookies))


def get(path):
    with client.open(addr+path, timeout=5) as response:
        return json.load(response)


def post(path, data):
    headers = {"Content-Type": "application/json"}
    for cookie in cookies:
        if cookie.name == "csrf":
            headers["X-CSRF-Token"] = cookie.value
    req = urllib.request.Request(addr+path, data=json.dumps(data).encode(), headers=headers)
    with client.open(req, timeout=5) as response:
        return response.read()


def upload(device):
    boundary = "hawkeye-test-upload"
    data = b""
    for key, val in [("device_id", device), ("capture_source", "detector"), ("person_count", "1")]:
        data += f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{val}\r\n'.encode()
    data += f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="test.jpg"\r\n\r\n'.encode()
    data += sample.read_bytes() + f'\r\n--{boundary}--\r\n'.encode()
    headers = {"Content-Type": "multipart/form-data; boundary="+boundary,
               "X-Device-Key": env["DEVICE_KEY"], "Accept": "application/json"}
    with client.open(urllib.request.Request(addr+"/upload", data=data, headers=headers), timeout=5) as res:
        return json.load(res)


def start():
    # On macOS a test-only entry point trusts just the local mock certificate.
    args = [root/"recovery.test", "-test.run=^TestLoopbackRecovery$"] if mac else [root/"hawkeye"]
    return subprocess.Popen(args, cwd=folder, env=env, stdout=subprocess.DEVNULL)


def until(check, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        assert server.poll() is None, "service exited"
        try:
            if check():
                return
        except ConnectionError:
            pass
        except urllib.error.URLError as err:
            if not isinstance(err.reason, ConnectionRefusedError):
                raise
        time.sleep(.4)
    raise AssertionError("recovery timed out")


server = start()
try:
    assert blocked.wait(15), "first task never reached the local model"
    server.kill()
    server.wait()
    release.set()
    restarted = time.monotonic()
    server = start()
    until(lambda: get("/health")["status"] == "ok", 15)
    healthy = time.monotonic()
    assert post("/login", {"username": "testadmin", "password": env["ADMIN_PASS"]}) == b"OK"
    until(lambda: get("/api/queue")["processed"] == 150, 100)
    print("Restart to observed health %.3fs, to 150 processed %.3fs (400ms poll)" %
          (healthy-restarted, time.monotonic()-restarted))
    incomplete = get("/api/events/history?id="+env["INCOMPLETE_ID"])["steps"]
    assert incomplete[0]["Time"] == "时间不详"
    assert incomplete[-1]["State"] == "failed" and incomplete[-1]["Reason"] == "image_unavailable"
    print("Incomplete legacy row isolated PASS")
    assert not receipts, "old captures must not emit alerts at startup"
    print("150 legacy tasks recovered after forced process death during analysis")
    first = upload("RECOVER")
    until(lambda: get("/api/queue")["sent"] == 1, 25)
    assert len(receipts) == 2 and receipts[0] == receipts[1]
    upload("REJECT")
    until(lambda: get("/api/queue")["undelivered"] == 1, 15)
    for _ in range(2):
        post("/api/events/update", {"filename": first["filename"], "status": "closed"})
    until(lambda: get("/health")["queue"] == 0, 20)
    steps = get("/api/events/history?id="+str(first["id"]))["steps"]
    assert [s["State"] for s in steps if s["Kind"] == "notice"] == ["queued","processing","queued","processing","done"]
    assert sum(s["State"] == "closed" for s in steps) == 1
    assert len(receipts) == 3
    assert len(get("/api/events")["events"]) == 100
    stats = get("/api/queue")
    assert stats["total"] == 175 and stats["processed"] == 152 and stats["failed"] == 1
    assert stats["alerts"] == 4 and stats["pending"] == 3 and sum(stats["counts"]) == 4
    assert len(get("/api/events?alerts=open")["events"]) == 3
    print("Loopback mock request body bytes", body_bytes)
    print("503 retry, rejected receipt, idempotent close, history, 175 rows and seven-day totals PASS")
finally:
    release.set()
    server.terminate()
    server.wait(timeout=10)
    mock.shutdown()
