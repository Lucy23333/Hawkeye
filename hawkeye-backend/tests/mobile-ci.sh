#!/usr/bin/env bash
# Run on a disposable Linux runner, from hawkeye-backend.
set -euo pipefail
src="$PWD"
work=$(mktemp -d)
db=""
server=""
cleanup() {
  if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" || true; fi
  if [[ -n "$db" ]]; then docker rm -fv "$db" >/dev/null; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
go build -mod=vendor -o "$work/hawkeye" ./cmd/server
go build -mod=vendor -o "$work/relay" ./cmd/relay
cd "$work"
export ADMIN_USER=testadmin
ADMIN_PASS=$(openssl rand -hex 24)
DEVICE_KEY=$(openssl rand -hex 24)
dbpass=$(openssl rand -hex 24)
rootpass=$(openssl rand -hex 24)
export ADMIN_PASS DEVICE_KEY
db=$(docker run -d -p 127.0.0.1::3306 -e MYSQL_DATABASE=stage_ci -e MYSQL_USER=stage \
  -e "MYSQL_PASSWORD=$dbpass" -e "MYSQL_ROOT_PASSWORD=$rootpass" mysql:8.4)
port=$(docker port "$db" 3306/tcp | head -1)
export HAWKEYE_DSN="stage:$dbpass@tcp($port)/stage_ci?parseTime=true&loc=UTC"
query() {
  docker exec -e "MYSQL_PWD=$dbpass" "$db" mysql --protocol=tcp -h127.0.0.1 -ustage -Nse "$1" stage_ci
}
export CHROME_BIN
CHROME_BIN=$(command -v google-chrome)
node --test "$src/tests/outbox-browser.mjs" "$src/tests/health-browser.mjs" "$src/tests/model-browser.mjs"
npm install --no-fund --no-audit --ignore-scripts --prefix "$work" playwright-core@1.56.1
export NODE_PATH="$work/node_modules"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -keyout key.pem -out cert.pem -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1
SPKI=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
export SPKI
for i in {1..75}; do if query 'SELECT 1' >/dev/null 2>&1; then break; fi; sleep 1; done
query 'SELECT 1' >/dev/null
docker exec -e "MYSQL_PWD=$rootpass" "$db" mysql -uroot -e \
  "CREATE DATABASE hk_test_delivery; GRANT ALL ON hk_test_delivery.* TO 'stage'@'%'"
(cd "$src"; HAWKEYE_TEST_DSN="stage:$dbpass@tcp($port)/hk_test_delivery?parseTime=true&loc=UTC" \
  go test -mod=vendor -count=1 -race ./internal/handlers -run '^TestCaptureDelivery$')
export HAWKEYE_ADDR=127.0.0.1:18081 HAWKEYE_MOBILE_ADDR=127.0.0.1:18443
export HAWKEYE_MOBILE_CERT=cert.pem HAWKEYE_MOBILE_KEY=key.pem
export HAWKEYE_AI_MODE=off HAWKEYE_ARMED_HOURS=always DING_WEBHOOK=""
./hawkeye >server.log 2>&1 &
server=$!
curl --noproxy '*' --cacert cert.pem --retry 6 --retry-connrefused -fsS https://127.0.0.1:18443/ >/dev/null
node "$src/tests/mobile.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(query 'SELECT COUNT(DISTINCT event_id) FROM mobile_receipts')" = 22
test "$(find uploads -type f -name '*.jpg' | wc -l)" = 22
echo "22 distinct events and 22 evidence files verified"
node "$src/tests/desk.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(query 'SELECT COUNT(*) FROM event_history h LEFT JOIN events e ON h.event_id=e.id WHERE e.id IS NULL')" = 0
test "$(query 'SELECT COUNT(*) FROM event_tasks t LEFT JOIN events e ON t.event_id=e.id WHERE e.id IS NULL')" = 0
test "$(find uploads -name '*.pending' | wc -l)" = 0
node "$src/tests/dashboard.cjs"
node "$src/tests/relay.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(find uploads -type f -name '*.jpg' | wc -l)" = 22
echo "Preview-only relay left evidence and event counts unchanged"
kill "$server"
wait "$server" || true
server=""
query "INSERT INTO events(filename,capture_time,device_id,analysis_status) VALUES ('missing.jpg',NULL,'INCOMPLETE','queued')"
export INCOMPLETE_ID
INCOMPLETE_ID=$(query "SELECT id FROM events WHERE device_id='INCOMPLETE'")
query "INSERT INTO events(filename,capture_time,device_id,analysis_status)
 WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<150)
 SELECT CONCAT('task-',n,'.jpg'),UTC_TIMESTAMP(),'RESTART','queued' FROM ids"
# A preview after the last event must survive both server restarts.
query "INSERT INTO devices(id,last_seen,enabled) SELECT 'RESTART',MAX(capture_time)+INTERVAL 1 MINUTE,1 FROM events WHERE device_id='RESTART'"
latest=$(query "SELECT last_seen FROM devices WHERE id='RESTART'")
python3 -B "$src/tests/recovery.py"
test "$(query "SELECT last_seen FROM devices WHERE id='RESTART'")" = "$latest"
echo "Device preview timestamp survived restart"
test "$(query "SELECT COUNT(*) FROM events WHERE device_id='RESTART' AND analysis_status='done'")" = 150
test "$(query "SELECT COUNT(*) FROM event_history WHERE kind='analysis' AND state='interrupted'")" = 1
test "$(query "SELECT COUNT(*) FROM event_tasks WHERE state IN ('processing','queued')")" = 0
test "$(query "SELECT COUNT(*) FROM events WHERE JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.status'))='alert' AND status='open'")" = 3
echo "Database reconciliation PASS"

# Run mutable queue and authorization fixtures after all fixed-count assertions.
export HAWKEYE_ACCESS_CONTROL=1 HAWKEYE_VERIFY_SIM=1 HAWKEYE_CLIP_SIM=1
export HAWKEYE_RULES_JSON
HAWKEYE_RULES_JSON=$(cat "$src/tests/rules.json")
./hawkeye >server.log 2>&1 &
server=$!
curl --noproxy '*' --retry 6 --retry-connrefused -fsS http://127.0.0.1:18081/health >/dev/null
node "$src/tests/browser-queue.cjs"
python3 -B "$src/tests/access.py"
node "$src/tests/incidents.cjs"
node "$src/tests/tracking.cjs"
node "$src/tests/optional-client.cjs"
node "$src/tests/verification.cjs"
node "$src/tests/clips.cjs"
