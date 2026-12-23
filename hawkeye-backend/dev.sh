#!/bin/sh
# Always select the local project, file and env explicitly.
set -eu
cd "$(dirname "$0")"
export HAWKEYE_DEV_UID="$(id -u)" HAWKEYE_DEV_GID="$(id -g)"
compose() {
  docker compose --env-file /dev/null -p hawkeye-local-dev -f compose.dev.yaml "$@"
}
prepare() {
  if [ -L .hawkeye-dev ] || [ -L .hawkeye-dev/uploads ]; then
    echo 'Refusing a linked development directory.' >&2
    exit 1
  fi
  mkdir -p .hawkeye-dev
}
case "${1:-demo}" in
  up|demo)
    prepare
    compose up --build --wait --wait-timeout 180
    if [ "${1:-demo}" = demo ]; then
      compose exec -T app hawkeye-dev -replay
    fi
    echo 'Hawkeye local: http://127.0.0.1:18080/'
    ;;
  db)
    prepare
    compose stop app
    compose up --wait --wait-timeout 180 db
    echo 'Run go run -mod=vendor ./cmd/dev from hawkeye-backend.'
    ;;
  replay)
    compose exec -T app hawkeye-dev -replay
    ;;
  simulate)
    compose exec -T app hawkeye-dev -simulate "${2:-401}" -speed 0
    ;;
  status) compose ps ;;
  logs) compose logs --tail=100 app ;;
  stop) compose down ;;
  *) echo 'Usage: sh dev.sh [demo|up|db|replay|simulate|status|logs|stop]' >&2; exit 2 ;;
esac
