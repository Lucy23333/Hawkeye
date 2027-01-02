#!/usr/bin/env bash
# Run from hawkeye-backend. Only preinstalled dependencies, no service manager.
set -euo pipefail
umask 077
test "$(uname -s)" = Darwin
demo=0
studio=0
timing=0
traffic=0
health=0
soak=0
interrupt=0
recovery=0
queue=0
clock=0
scale=0
if [[ $# == 1 && $1 == --demo ]]; then
  demo=1
elif [[ $# == 2 && $1 == --scale && $2 =~ ^(10000|100000|1000000)$ ]]; then
  scale=$2
elif [[ $# == 1 && $1 == --clock ]]; then
  clock=1
elif [[ $# == 1 && $1 == --queue ]]; then
  queue=1
elif [[ $# == 1 && $1 == --recovery ]]; then
  recovery=1
elif [[ $# == 2 && $1 == --soak ]]; then
  if [[ ! $2 =~ ^[1-9][0-9]{1,4}$ ]] || (( $2 < 60 || $2 > 93600 || $2 % 10 != 0 )); then
    echo 'Use 60..93600 seconds in multiples of 10' >&2
    exit 2
  fi
  health=1
  soak=$2
elif [[ $# == 1 && $1 == --soak-stop ]]; then
  health=1
  soak=60
  interrupt=1
elif [[ $# == 1 && $1 == --monitor ]]; then
  health=1
elif [[ $# == 1 && $1 == --traffic ]]; then
  traffic=1
elif [[ $# == 1 && $1 == --timing ]]; then
  timing=1
elif [[ $# == 1 && $1 == --rules ]]; then
  if [[ ! -t 0 || ! -t 1 ]]; then echo 'Run --rules in an interactive terminal' >&2; exit 2; fi
  studio=1
elif [[ $# != 0 ]]; then
  echo 'Usage: bash tests/mac-acceptance.sh [--demo|--rules|--timing|--traffic|--monitor|--soak SECONDS|--soak-stop|--recovery|--queue|--clock|--scale ROWS]' >&2
  exit 2
fi
src="$(pwd -P)"
test -f "$src/tests/service-suite.sh"
base=${MYSQL_HOME_TEST:-/opt/homebrew/opt/mysql@8.4}
export CHROME_BIN="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
test -x "$base/bin/mysqld" && test -x "$base/bin/mysql" || exit 1
if ((!clock && !scale)); then
  test -x "$CHROME_BIN" && test -x "$base/bin/mysqldump" || exit 1
  if ((!studio)); then node -e 'require("playwright-core")'; fi
  if lsof -nP -iTCP:18081 -iTCP:18443 -sTCP:LISTEN; then echo "Test ports in use"; exit 1; fi
fi
work=$(mktemp -d /private/tmp/hk-suite.XXXXXXXX)
server="" db="" monitor=""
cleanup() {
  for pid in "$monitor" "$server" "$db"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  done
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'echo "Acceptance command failed at ${BASH_SOURCE[0]}:$LINENO" >&2' ERR
trap 'exit 130' INT TERM
unset HAWKEYE_SCALE_ROWS AI_ENDPOINT AI_MODEL AI_KEY HAWKEYE_TEST_DSN HAWKEYE_RULES_JSON HAWKEYE_ACCESS_CONTROL HAWKEYE_BENCH_FPS
unset HAWKEYE_DSN HAWKEYE_MOBILE_ADDR HAWKEYE_MOBILE_CERT HAWKEYE_MOBILE_KEY
unset HAWKEYE_MAC_FIXTURE PYTHONOPTIMIZE HAWKEYE_CAPTURE_MODE HAWKEYE_DISABLE_SHARED_KEY HAWKEYE_VERIFY_SIM HAWKEYE_CLIP_SIM HAWKEYE_RULE_SIM TEST_SCREENSHOT
export TMPDIR="$work" GOTMPDIR="$work" GOCACHE="$work/go" GOPROXY=off NO_PROXY=127.0.0.1,localhost
export UPLOAD_RETENTION_DAYS=30
export HAWKEYE_ADDR=127.0.0.1:18081 HAWKEYE_AI_MODE=off HAWKEYE_ARMED_HOURS=always DING_WEBHOOK=""
if ((demo)); then
  echo 'Mac 模拟验收 · 预检与固定样本对照'
  node -e 'if (Number(process.versions.node.split(".")[0]) < 22) throw Error("Require Node.js 22+")'
  go test -mod=vendor -count=1 ./...
  go vet -mod=vendor ./...
  node --test tests/performance/baseline.test.mjs tests/performance/health.test.mjs tests/performance/scale.test.mjs tests/performance/regression.test.mjs
  node --test tests/chrome.test.mjs tests/rule-preview.test.mjs
  node --test tests/offline/lab.test.mjs tests/offline/materials.test.mjs tests/offline/video-import.test.mjs tests/offline/annotations.test.mjs
  node --test tests/offline/detections.test.mjs tests/offline/freeze.test.mjs tests/offline/replay.test.mjs tests/offline/sampling-boundaries.test.mjs
  node --test tests/offline/multi-person.test.mjs tests/offline/reset-comparison.test.mjs tests/offline/traffic.test.mjs
  node tests/offline/browser.cjs
  node tests/offline/annotation-browser.cjs
  node --test tests/vision.test.mjs tests/outbox-browser.mjs tests/health-browser.mjs tests/model-browser.mjs
  for batch in comparison gaps weak-association crossing formation; do
    node "tests/$batch.mjs"
  done
fi
build=(-mod=vendor)
if ((recovery)); then
  # Shorten only the disposable server session. Keep cookie lifetime and the checkout intact.
  python3 -B - "$work" <<'PYCODE'
import json, sys
from pathlib import Path
work = Path(sys.argv[1])
src = Path("internal/handlers/handlers.go").resolve()
code = src.read_text()
line = "s.Expires = now.Add(sessionTTL)"
assert code.count(line) == 1
dst = work / "handlers.go"
dst.write_text(code.replace(line, "s.Expires = now.Add(15 * time.Second)"))
(work / "overlay.json").write_text(json.dumps({"Replace": {str(src): str(dst)}}))
PYCODE
  build+=(-overlay="$work/overlay.json")
fi
if ((!clock && !scale)); then go build "${build[@]}" -o "$work/hawkeye" ./cmd/server; fi
if ((!studio && !timing && !traffic && !health && !recovery && !queue && !clock && !scale)); then
  go build -mod=vendor -o "$work/relay" ./cmd/relay
  go test -mod=vendor -c -o "$work/recovery.test" ./cmd/server
fi
cd "$work"
"$base/bin/mysqld" --no-defaults --initialize-insecure --basedir="$base" --datadir="$work/db" >init.log 2>&1
"$base/bin/mysqld" --no-defaults --basedir="$base" --datadir="$work/db" --socket="$work/sql.sock" \
  --pid-file="$work/database.pid" --tmpdir="$work" --skip-networking --mysqlx=OFF --log-error="$work/db.log" &
db=$!
mysql_local(){ "$base/bin/mysql" --no-defaults --protocol=socket -uroot --socket="$work/sql.sock" "$@"; }
query(){ mysql_local -Nse "$1" stage_ci; }
for i in {1..40}; do if mysql_local -e 'SELECT 1' >/dev/null 2>&1; then break; fi; sleep 1; done
mysql_local -e 'CREATE DATABASE stage_ci; CREATE DATABASE hk_test_delivery; CREATE DATABASE hk_test_restored'
if ((scale)); then
  for rows in 10000 100000 1000000; do
    mysql_local -e "CREATE DATABASE hk_test_scale_$rows"
    (cd "$src"; HAWKEYE_SCALE_ROWS="$rows" go test -mod=vendor -count=1 -timeout 30m -v ./internal/handlers -run '^TestScale$')
    mysql_local -NBe 'SELECT (SELECT COUNT(*) FROM events),(SELECT COUNT(*) FROM event_history),(SELECT COUNT(*) FROM event_tasks),@@innodb_buffer_pool_size' "hk_test_scale_$rows" >counts.tsv
    node "$src/tests/performance/scale.mjs" "$rows" "$(go env GOVERSION)" "$(query 'SELECT VERSION()')"
    if [[ $rows == "$scale" ]]; then break; fi
  done
  exit 0
fi
if ((clock)); then
  (cd "$src"; HAWKEYE_TEST_DSN="root@unix($work/sql.sock)/hk_test_delivery?parseTime=true&loc=UTC" \
    go test -mod=vendor -count=1 -v ./internal/handlers -run '^TestCaptureDelivery$/^clock$')
  mysql_local -NBr -e "SELECT e.id,c.captured_ms,c.received_ms,e.rule_detail FROM events e
    JOIN capture_receipts c ON e.id=c.event_id AND e.device_id=c.device_id
    WHERE e.device_id='TEST-CLOCK' ORDER BY e.id" hk_test_delivery >clock.tsv
  HAWKEYE_CLOCK_GO="$(go env GOVERSION)" HAWKEYE_CLOCK_MYSQL="$(query 'SELECT VERSION()')" \
    node "$src/tests/performance/clock.mjs"
  exit 0
fi
export ADMIN_USER=testadmin
ADMIN_PASS=$(openssl rand -hex 24)
DEVICE_KEY=$(openssl rand -hex 24)
export ADMIN_PASS DEVICE_KEY
check_timing() {
  HAWKEYE_TIMING_GO="$(go env GOVERSION)" HAWKEYE_TIMING_MYSQL="$(query 'SELECT VERSION()')" \
    HAWKEYE_TIMING_SUITE="$([[ $timing == 1 ]] && echo standalone || echo integrated)" node "$src/tests/latency.cjs"
  test "$(query "SELECT COUNT(*) FROM events WHERE device_id LIKE 'TIMING-%'")" = 20
  test "$(query "SELECT COUNT(*) FROM events e JOIN capture_receipts c ON c.event_id=e.id AND c.device_id=e.device_id WHERE e.device_id LIKE 'TIMING-%'")" = 20
}
if ((studio || timing || traffic || health || recovery || queue)); then
  export HAWKEYE_ACCESS_CONTROL=1
  if ((timing || traffic || health || recovery || queue)); then export HAWKEYE_MAC_FIXTURE=1; else export HAWKEYE_RULE_SIM=1; fi
  export HAWKEYE_DSN="root@unix($work/sql.sock)/stage_ci?parseTime=true&loc=UTC"
  ./hawkeye >server.log 2>&1 &
  server=$!
  curl --noproxy '*' --retry 6 --retry-connrefused -fsS http://127.0.0.1:18081/health >/dev/null
  kill -0 "$server"
  if ((recovery || queue)); then
    if ((queue)); then
      experiment=queue
      expected=55
    else
      experiment=recovery
      expected=4
    fi
    HAWKEYE_MONITOR_GO="$(go env GOVERSION)" HAWKEYE_MONITOR_MYSQL="$(query 'SELECT VERSION()')" \
      node "$src/tests/performance/$experiment.mjs"
    test "$(query 'SELECT COUNT(*) FROM events')" = "$expected"
    test "$(query 'SELECT COUNT(*) FROM capture_receipts')" = "$expected"
    query 'SELECT e.device_id, e.id, LOWER(HEX(c.request_id)), c.captured_ms FROM events e JOIN capture_receipts c ON c.event_id=e.id AND c.device_id=e.device_id ORDER BY e.id' >actual.tsv
    cmp expected.tsv actual.tsv
    echo "$experiment database reconciliation PASS"
    exit 0
  fi
  if ((health)); then
    args=("$src/tests/performance/monitor.mjs")
    if ((soak)); then args+=("$soak"); fi
    if ((interrupt)); then args+=(stop); fi
    HAWKEYE_SERVER_PID="$server" HAWKEYE_MONITOR_GO="$(go env GOVERSION)" HAWKEYE_MONITOR_MYSQL="$(query 'SELECT VERSION()')" \
      node "${args[@]}" &
    monitor=$!
    # Only this shell owns and stops its disposable child, never an external PID.
    while ((!soak || interrupt)) && kill -0 "$monitor" 2>/dev/null; do
      if ((interrupt)) && [[ -f stop-after-flush ]]; then
        kill -TERM "$monitor"
        break
      fi
      if [[ -f stop-monitor-server ]]; then
        kill "$server"
        wait "$server"
        server=""
        break
      fi
      sleep 0.2
    done
    wait "$monitor"
    monitor=""
    if ((soak)); then
      test "$(query 'SELECT COUNT(*) FROM events')" = "$((interrupt ? 2 : soak / 10))"
      test "$(query 'SELECT COUNT(*) FROM capture_receipts')" = "$((interrupt ? 2 : soak / 10))"
      query "SELECT e.id, LOWER(HEX(c.request_id)) FROM events e JOIN capture_receipts c
        ON e.id=c.event_id AND e.device_id=c.device_id WHERE e.device_id='HEALTH-PROBE-SOAK' ORDER BY e.id" >actual.tsv
      cmp expected.tsv actual.tsv
      echo 'Soak database reconciliation PASS'
      exit 0
    fi
    test -z "$server"
    test "$(query "SELECT COUNT(*) FROM events WHERE device_id='HEALTH-CAMERA'")" = 1
    test "$(query "SELECT COUNT(*) FROM events e JOIN capture_receipts c ON c.event_id=e.id WHERE e.device_id LIKE 'HEALTH-PROBE-%'")" = "$(cat probe-count)"
    echo 'Monitor database reconciliation PASS'
    exit 0
  fi
  if ((traffic)); then
    HAWKEYE_TIMING_GO="$(go env GOVERSION)" HAWKEYE_TIMING_MYSQL="$(query 'SELECT VERSION()')" \
      node "$src/tests/offline/traffic-browser.mjs" "$base/bin/mysql"
    exit 0
  fi
  if ((timing)); then check_timing; exit 0; fi
  printf 'Chrome 无痕窗口打开 http://127.0.0.1:18081/login ，登录后访问 http://127.0.0.1:18081/rules\n本轮账号 %s  临时密码 %s\n' "$ADMIN_USER" "$ADMIN_PASS"
  read -r -p '按回车结束演示并清理临时库和版本。' || true
  exit 0
fi
if ((demo)); then
  echo '[1/6] 五帧合成回放与人工复核'
  mysql_local -e 'CREATE DATABASE hk_test_demo'
  export HAWKEYE_DSN="root@unix($work/sql.sock)/hk_test_demo?parseTime=true&loc=UTC"
  mkdir demo
  cd demo
  ../hawkeye >server.log 2>&1 &
  server=$!
  curl --noproxy '*' --retry 6 --retry-connrefused -fsS http://127.0.0.1:18081/health >/dev/null
  kill -0 "$server"
  node "$src/tests/demo-replay.cjs"
  kill "$server"; wait "$server"; server=""
  cd "$work"
  echo '[2/6] 数据库竞态、断网补传与回执核对'
fi
export HAWKEYE_DSN="root@unix($work/sql.sock)/stage_ci?parseTime=true&loc=UTC"
(cd "$src"; HAWKEYE_TEST_DSN="root@unix($work/sql.sock)/hk_test_delivery?parseTime=true&loc=UTC" \
  go test -mod=vendor -race -count=1 ./...)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -keyout key.pem -out cert.pem \
  -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -addext extendedKeyUsage=serverAuth
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
export SPKI
restore_check() {
  if ((demo)); then echo '[3/6] 备份恢复、强制重启与任务核对'; fi
  # Quiescent snapshot, restored into a separate database and working directory.
  mkdir restored
  "$base/bin/mysqldump" --no-defaults -uroot --socket="$work/sql.sock" --single-transaction --hex-blob \
    --set-gtid-purged=OFF stage_ci > snapshot.sql
  mysql_local hk_test_restored < snapshot.sql
  cp -R uploads restored/
  cp config.json restored/
  cd restored
  HAWKEYE_MOBILE_ADDR="" HAWKEYE_MOBILE_CERT="" HAWKEYE_MOBILE_KEY="" \
    HAWKEYE_DSN="root@unix($work/sql.sock)/hk_test_restored?parseTime=true&loc=UTC" ../hawkeye >server.log 2>&1 &
  server=$!
  curl --noproxy '*' --retry 8 --retry-connrefused -fsS http://127.0.0.1:18081/health >/dev/null
  kill -0 "$server"
  python3 -B "$src/tests/restored.py"
  kill "$server"; wait "$server"; server=""
  cd "$work"
  for table in events event_history event_tasks mobile_receipts capture_receipts; do
    for schema in stage_ci hk_test_restored; do
      "$base/bin/mysqldump" --no-defaults -uroot --socket="$work/sql.sock" --no-create-info --compact \
        --skip-comments --hex-blob --order-by-primary --set-gtid-purged=OFF "$schema" "$table" >"$schema.rows"
    done
    cmp stage_ci.rows hk_test_restored.rows
  done
  echo "Restore: event, history, task and receipt rows match"
}
# Sample only the supervised test servers. ps reports RSS in KiB.
sample_resources() {
  while true; do
    ps -axo pid=,ppid=,rss=,%cpu=,comm= | awk -v parent="$$" -v t="$SECONDS" '$2 == parent && $5 ~ /(^|\/)hawkeye$/ { print t,$1,$3,$4 }'
    sleep 2
  done
}
sample_resources >resources &
monitor=$!
export HAWKEYE_MAC_FIXTURE=1 HAWKEYE_TEST_DISCONNECT=1
. "$src/tests/service-suite.sh"
if ((demo)); then echo '[6/6] 关闭云分析后的现场预警与时延'; fi
check_timing
test "$(query 'SELECT COUNT(*) FROM event_history h LEFT JOIN events e ON h.event_id=e.id WHERE e.id IS NULL')" = 0
test "$(query 'SELECT COUNT(*) FROM event_tasks t LEFT JOIN events e ON t.event_id=e.id WHERE e.id IS NULL')" = 0
echo "Final event count $(query 'SELECT COUNT(*) FROM events'), orphan history and tasks 0"
kill "$monitor"; wait "$monitor" || true; monitor=""
awk '{if (!n++) start=$1; if ($3>rss) rss=$3; if ($4>cpu) cpu=$4; if(n%15==1) print "t(s), RSS(KiB), CPU(%)", $1,$3,$4}
     END {if(!n) exit 1; print "Server samples, span(s), peak RSS(KiB), peak CPU(%)", n,$1-start,rss,cpu}' resources
if ((demo)); then echo 'Mac 模拟验收 PASS · 本次未运行 Windows 客户端、Edge、真实采集或连续 24 小时测试'; fi
