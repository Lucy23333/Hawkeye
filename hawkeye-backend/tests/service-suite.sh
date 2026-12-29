# Sourced only by the disposable Linux and Mac test drivers.
: "${src:?}" "${HAWKEYE_DSN:?}" "${SPKI:?}" "${ADMIN_PASS:?}" "${DEVICE_KEY:?}"
export HAWKEYE_ADDR=127.0.0.1:18081 HAWKEYE_MOBILE_ADDR=127.0.0.1:18443
export HAWKEYE_MOBILE_CERT=cert.pem HAWKEYE_MOBILE_KEY=key.pem
export HAWKEYE_AI_MODE=off HAWKEYE_ARMED_HOURS=always DING_WEBHOOK=""
./hawkeye >server.log 2>&1 &
server=$!
curl --noproxy '*' --cacert cert.pem --retry 6 --retry-connrefused -fsS https://127.0.0.1:18443/ >/dev/null
kill -0 "$server"
node "$src/tests/mobile.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(query 'SELECT COUNT(DISTINCT event_id) FROM mobile_receipts')" = 22
test "$(query 'SELECT COUNT(DISTINCT e.id) FROM events e JOIN mobile_receipts m ON m.event_id=e.id JOIN capture_receipts c ON c.event_id=m.event_id AND m.device_id=c.device_id AND m.request_id=c.request_id')" = 22
test "$(find uploads -type f -name '*.jpg' | wc -l)" -eq 22
echo "22 distinct events and 22 evidence files verified"
node "$src/tests/desk.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(query 'SELECT COUNT(*) FROM event_history h LEFT JOIN events e ON h.event_id=e.id WHERE e.id IS NULL')" = 0
test "$(query 'SELECT COUNT(*) FROM event_tasks t LEFT JOIN events e ON t.event_id=e.id WHERE e.id IS NULL')" = 0
test "$(find uploads -name '*.pending' | wc -l)" -eq 0
node "$src/tests/dashboard.cjs"
node "$src/tests/relay.cjs"
test "$(query 'SELECT COUNT(*) FROM events')" = 22
test "$(find uploads -type f -name '*.jpg' | wc -l)" -eq 22
echo "Preview-only relay left evidence and event counts unchanged"
kill "$server"
wait "$server" || true
server=""
if declare -F restore_check >/dev/null; then restore_check; fi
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
export HAWKEYE_ACCESS_CONTROL=1 HAWKEYE_VERIFY_SIM=1 HAWKEYE_CLIP_SIM=1 HAWKEYE_RULE_SIM=1
export HAWKEYE_RULES_JSON
HAWKEYE_RULES_JSON=$(cat "$src/tests/rules.json")
./hawkeye >server.log 2>&1 &
server=$!
curl --noproxy '*' --retry 6 --retry-connrefused -fsS http://127.0.0.1:18081/health >/dev/null
kill -0 "$server"
node "$src/tests/browser-queue.cjs"
python3 -B "$src/tests/access.py"
node "$src/tests/incidents.cjs"
if [[ ${demo:-0} == 1 ]]; then echo '[4/6] 逐人停留、越线方向、长间隔与客户端断连'; fi
node "$src/tests/tracking.cjs"
node "$src/tests/rule-studio.cjs"
node "$src/tests/optional-client.cjs"
if [[ ${demo:-0} == 1 ]]; then echo '[5/6] 虚构对象授权、拒判与合成片段复核'; fi
node "$src/tests/verification.cjs"
node "$src/tests/clips.cjs"
