#!/usr/bin/env bash
# Run on a disposable Linux runner, from hawkeye-backend.
set -euo pipefail
src="$PWD"
node tests/comparison.mjs
node tests/gaps.mjs
node tests/weak-association.mjs
node tests/crossing.mjs
node tests/formation.mjs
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
node --test "$src/tests/offline/lab.test.mjs"
node "$src/tests/offline/browser.cjs"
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
. "$src/tests/service-suite.sh"
