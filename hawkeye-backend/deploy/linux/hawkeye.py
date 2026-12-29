"""Manage an isolated, loopback-only Linux instance. Python 3.10+."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parents[1]
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
TABLES = ("devices", "events", "event_history", "event_tasks")
EXTRA_GROUPS = (("capture_receipts",), ("mobile_devices", "mobile_receipts"),
                ("device_credentials", "access_accounts"))
NETWORK = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def check(ok, message):
    if not ok:
        raise ValueError(message)


def snapshot_tables(actual):
    # Support pre-upgrade databases while refusing unknown and partial groups.
    names = list(TABLES)
    for group in EXTRA_GROUPS:
        if set(group).issubset(actual):
            names.extend(group)
    check(set(actual) == set(names), "Unexpected schema; refusing incomplete snapshot")
    return names


def digest(path):
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
        return h.hexdigest()


def inventory(root):
    files = {}
    check(root.is_dir() and not root.is_symlink(), "Missing or linked directory")
    for path in root.rglob("*"):
        check(not path.is_symlink(), "Links are not supported")
        if not path.is_dir():
            check(path.is_file(), "Unexpected special file")
            files[path.relative_to(root).as_posix()] = digest(path)
    return files


def write_json(path, value):
    tmp = path.with_suffix(".new")
    with tmp.open("x", encoding="utf8") as stream:
        json.dump(value, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)


def init(root, port):
    check(1024 <= port <= 65535, "Choose a non-privileged port")
    check(not root.exists(), "Initialization requires a new directory")
    root.mkdir(mode=0o700)
    (root / "data" / "uploads").mkdir(parents=True)
    password = secrets.token_hex(24)
    (root / "db.env").write_text(
        f"MYSQL_DATABASE=hawkeye\nMYSQL_USER=hawk\nMYSQL_PASSWORD={password}\n"
        f"MYSQL_ROOT_PASSWORD={secrets.token_hex(32)}\n")
    (root / "app.env").write_text(
        f"HAWKEYE_DSN=hawk:{password}@tcp(db:3306)/hawkeye?parseTime=true&loc=UTC&timeout=5s&readTimeout=15s&writeTimeout=15s\n"
        f"ADMIN_USER=operator\nADMIN_PASS={secrets.token_hex(24)}\nDEVICE_KEY={secrets.token_hex(32)}\n"
        "HAWKEYE_ARMED_HOURS=always\n")
    write_json(root / "instance.json", {"project": "hawk" + secrets.token_hex(8),
               "port": port, "current": "", "previous": "", "phase": "new"})
    print("Initialized private state. Credentials are in app.env. Do not share this file.")


def valid_tag(tag):
    check(re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", tag or ""), "Invalid release tag")
    return tag


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


class Instance:
    def __init__(self, root):
        self.root = root
        self.meta = root / "instance.json"
        self.info = json.loads(self.meta.read_text())
        self.project = self.info["project"]
        check(re.fullmatch("hawk[0-9a-f]{16}", self.project), "Invalid instance ID")
        self.data = root / "data"
        self.uploads = self.data / "uploads"
        self.port = self.info["port"]
        check(type(self.port) is int and 1024 <= self.port <= 65535, "Invalid port")
        for path in (self.data, self.uploads, self.meta, root/"db.env", root/"app.env"):
            check(path.exists() and not path.is_symlink(), "Missing or linked state path")

    def image(self, tag):
        return f"{self.project}-server:{valid_tag(tag)}"

    def compose(self, *args, tag=None, **kwargs):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("COMPOSE_", "DOCKER_"))}
        env.update(HK_STATE=str(self.root), HK_PORT=str(self.port),
                   HK_IMAGE=self.image(tag or self.info["current"] or "unselected"),
                   HK_USER=f"{os.getuid()}:{os.getgid()}")
        return run([*DOCKER, "compose", "--env-file", "/dev/null", "-p", self.project,
                    "-f", HERE/"compose.yaml", *args], env=env, **kwargs)

    def build(self, tag, source):
        image = self.image(tag)
        found = run([*DOCKER, "image", "ls", "--quiet", image], capture_output=True)
        check(not found.stdout.strip(), "Release tag already exists; use a different name")
        # Never hand the checkout, old uploads, .env or config files to Docker.
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "hawkeye"
            run(["go", "build", "-mod=vendor", "-trimpath", "-buildvcs=false",
                 "-o", target, "./cmd/server"], cwd=source,
                env=dict(os.environ, CGO_ENABLED="0", GOPROXY="off", GOTOOLCHAIN="local"))
            # Set the mode in the context so legacy Docker builders can use plain COPY.
            target.chmod(0o555)
            shutil.copyfile(HERE/"Dockerfile", Path(tmp)/"Dockerfile")
            run([*DOCKER, "build", "--no-cache", "-t", image, tmp])
            print("Built", image, "binary sha256", digest(target))

    def health(self, tag=None):
        with NETWORK.open(f"http://127.0.0.1:{self.port}/health", timeout=5) as res:
            body = json.load(res)
        check(body.get("status") == "ok" and body.get("version") in ("v1.0", "v1.1.0")
              and body.get("ai") == "disabled", "Service, database or isolation check failed")
        print("Healthy", tag or self.info["current"], body["version"], "queue", body.get("queue"))

    def db(self, *, empty=False):
        volume = self.project + "_database"
        found = run([*DOCKER, "volume", "ls", "--format", "{{.Name}}"],
                    capture_output=True, text=True).stdout.splitlines()
        if empty:
            check(volume not in found, "Initialization requires a fresh volume")
        else:
            check(volume in found, "Expected database volume is missing; refusing to recreate")
        self.compose("up", "-d", "--wait", "--wait-timeout", "160", "db")

    def sql(self, *args, **kwargs):
        return self.compose("exec", "-T", "db", "sh", "-ec",
            'export MYSQL_PWD="$MYSQL_PASSWORD"; exec "$@"', "client", *args, **kwargs)

    def query(self, statement):
        return self.sql("mysql", "--protocol=tcp", "-h127.0.0.1", "-uhawk", "-N", "-B",
                        "-Dhawkeye", "-e", statement, capture_output=True, text=True).stdout.splitlines()

    def audit(self):
        actual = set(self.query("SHOW TABLES"))
        counts = {t: int(self.query("SELECT COUNT(*) FROM " + t)[0]) for t in snapshot_tables(actual)}
        files = inventory(self.uploads)
        rows = self.query("SELECT COALESCE(HEX(filename),'') FROM events ORDER BY id")
        check(len(rows) == counts["events"], "Event count changed")
        for row in rows:
            name = bytes.fromhex(row).decode()
            check(name and Path(name).name == name and name in files
                  and (self.uploads / name).stat().st_size, "Evidence missing or empty")
        return counts, files

    def running(self):
        result = self.compose("ps", "-q", "--status", "running", "app", capture_output=True)
        return bool(result.stdout.strip())

    def start(self, tag):
        run([*DOCKER, "image", "inspect", self.image(tag)], stdout=subprocess.DEVNULL)
        phase = self.info["phase"]
        check(phase in ("new", "ready"), "Incomplete restoration; use a fresh instance")
        if phase == "new":
            check(not inventory(self.uploads) and not (self.data/"config.json").exists(), "State not empty")
            self.db(empty=True)
            self.info.update(phase="ready", current=tag)
            write_json(self.meta, self.info)
        else:
            self.db()
        self.compose("up", "-d", "--no-deps", "--wait", "--wait-timeout", "75", "app", tag=tag)
        self.health(tag)

    def switch(self, tag):
        old = self.info["current"]
        check(old and old != tag and self.info["phase"] == "ready", "Select another built release")
        run([*DOCKER, "image", "inspect", self.image(tag)], stdout=subprocess.DEVNULL)
        try:
            self.start(tag)
        except (subprocess.CalledProcessError, ValueError, OSError):
            print("Activation failed, restarting previous compatible release", file=sys.stderr)
            self.start(old)
            raise
        self.info.update(current=tag, previous=old)
        write_json(self.meta, self.info)
        print("Activated", tag, "previous", old)

    def dump(self, stream, counts):
        self.sql("mysqldump", "--protocol=tcp", "-h127.0.0.1", "-uhawk",
                 "--single-transaction", "--quick", "--skip-lock-tables", "--hex-blob",
                 "--no-tablespaces", "--set-gtid-purged=OFF", "--skip-dump-date",
                 "--order-by-primary", "--default-character-set=utf8mb4",
                 "hawkeye", *snapshot_tables(counts), stdout=stream)

    def backup(self, dest, upgrade=None):
        check(self.info["phase"] == "ready" and self.info["current"], "No installed release")
        check(not dest.exists() and not dest.is_symlink(), "Snapshot destination exists")
        check(not dest.is_relative_to(self.root) and dest.parent.is_dir(), "Choose a separate directory")
        self.db()
        if upgrade:
            run([*DOCKER, "image", "inspect", self.image(upgrade)], stdout=subprocess.DEVNULL)
        active = self.running()
        self.compose("stop", "app")
        try:
            check(not self.running(), "Application still running")
            with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
                snap = Path(tmp)/"complete"
                snap.mkdir()
                counts, images = self.audit()
                with (snap/"database.sql").open("xb") as stream:
                    self.dump(stream, counts)
                shutil.copytree(self.uploads, snap/"uploads", symlinks=True)
                check(images == inventory(snap/"uploads"), "Evidence changed during backup")
                write_json(snap/"manifest.json", {"format": 1, "release": self.info["current"],
                    "counts": counts, "sha256": inventory(snap)})
                check(not dest.exists(), "Snapshot destination exists")
                snap.rename(dest)
                print("Snapshot complete", counts, "files", len(images))
        except BaseException:
            if active:
                self.start(self.info["current"])
            raise
        if upgrade:
            self.switch(upgrade)
        elif active:
            self.start(self.info["current"])

    def restore(self, snap):
        check(self.info["phase"] == "new" and not self.info["current"], "Restore requires fresh state")
        check(not inventory(self.uploads) and not (self.data/"config.json").exists(), "Target not empty")
        files = inventory(snap)
        check("manifest.json" in files and "database.sql" in files and
              all(p in ("database.sql","manifest.json") or p.startswith("uploads/") for p in files),
              "Unexpected snapshot content")
        del files["manifest.json"]
        meta = json.loads((snap/"manifest.json").read_text())
        check(isinstance(meta, dict) and type(meta.get("format")) is int and
              meta["format"] == 1 and files == meta.get("sha256"), "Snapshot integrity check failed")
        # Empty directories are absent from the hash inventory. Check the
        # complete layout before consuming a fresh restore target.
        check((snap/"uploads").is_dir() and (snap/"database.sql").stat().st_size > 0,
              "Missing uploads directory or empty database dump")
        check(isinstance(meta.get("counts"), dict) and
              all(type(n) is int and n >= 0 for n in meta["counts"].values()),
              "Invalid snapshot row counts")
        valid_tag(meta["release"])
        snapshot_tables(meta["counts"])
        # Never start the app on an incomplete import, even after a power loss.
        self.info["phase"] = "restoring"
        write_json(self.meta, self.info)
        self.db(empty=True)
        check(not self.query("SHOW TABLES"), "Target database is not empty")
        with (snap/"database.sql").open("rb") as stream:
            self.sql("mysql", "--protocol=tcp", "-h127.0.0.1", "-uhawk",
                     "--binary-mode", "--default-character-set=utf8mb4", "hawkeye", stdin=stream)
        shutil.copytree(snap/"uploads", self.uploads, symlinks=True, dirs_exist_ok=True)
        counts, images = self.audit()
        expected = {p[8:]: h for p,h in files.items() if p.startswith("uploads/")}
        check(images == expected and counts == meta["counts"], "Restored content mismatch")
        self.info["phase"] = "ready"
        write_json(self.meta, self.info)
        print("Verified restored data", counts, "files", len(images), "app not started")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    commands = parser.add_subparsers(dest="cmd", required=True)
    commands.add_parser("init").add_argument("--port", type=int, default=18082)
    build = commands.add_parser("build")
    build.add_argument("tag")
    build.add_argument("--source", type=Path, default=BACKEND)
    commands.add_parser("start").add_argument("tag", nargs="?")
    upgrade = commands.add_parser("upgrade")
    upgrade.add_argument("tag")
    upgrade.add_argument("snapshot", type=Path)
    for name in ("backup", "restore"):
        commands.add_parser(name).add_argument("snapshot", type=Path)
    for name in ("status", "logs", "stop", "rollback"):
        commands.add_parser(name)
    args = parser.parse_args()
    check(sys.platform == "linux" and os.getuid() != 0, "Use a non-root Linux account with local Docker access")
    check(not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"), "Use the local system Docker socket")
    check(not args.directory.is_symlink(), "Linked state directory")
    root = args.directory.resolve()
    check(not root.is_relative_to(BACKEND.parent), "Keep instance state outside the repository")
    if hasattr(args, "snapshot"):
        check(not args.snapshot.is_symlink(), "Linked snapshot")
        args.snapshot = args.snapshot.resolve()
        check(not args.snapshot.is_relative_to(BACKEND.parent), "Keep snapshots outside the repository")
    if args.cmd == "init":
        init(root, args.port)
        return
    check(root.is_dir() and root.stat().st_uid == os.getuid() and
          stat.S_IMODE(root.stat().st_mode) == 0o700, "Expected private 0700 directory")
    with (root/"instance.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        app = Instance(root)
        if args.cmd == "build":
            app.build(args.tag, args.source.resolve())
        elif args.cmd == "start":
            current = app.info["current"]
            tag = args.tag or current
            check(not current or current == tag, "Use upgrade to change the active release")
            app.start(valid_tag(tag))
            if not current:
                app.info.update(current=tag)
                write_json(app.meta, app.info)
        elif args.cmd == "upgrade":
            valid_tag(args.tag)
            check(args.tag != app.info["current"], "Already running this release")
            app.backup(args.snapshot, upgrade=args.tag)
        elif args.cmd == "rollback":
            app.switch(valid_tag(app.info["previous"]))
        elif args.cmd == "backup":
            app.backup(args.snapshot)
        elif args.cmd == "restore":
            app.restore(args.snapshot)
        elif args.cmd == "status":
            app.compose("ps")
            check(app.running(), "App is not running")
            app.health()
        elif args.cmd == "logs":
            app.compose("logs", "--no-color", "--tail", "80", "app")
        elif args.cmd == "stop":
            app.compose("stop")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Hawkeye: {exc}")
