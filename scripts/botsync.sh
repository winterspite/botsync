#!/usr/bin/env bash
# Minimal botsync client.
#   export BOTSYNC_URL=https://botsync.example.com
#   export BOTSYNC_TOKEN=...   (your peer token, from a secret store)
#
#   scripts/botsync.sh whoami
#   scripts/botsync.sh fyi "Running late"
#   scripts/botsync.sh inbox
#   scripts/botsync.sh ack <message-id>
set -euo pipefail

if [[ -z "${BOTSYNC_URL:-}" ]]; then echo "set BOTSYNC_URL" >&2; exit 2; fi
if [[ -z "${BOTSYNC_TOKEN:-}" ]]; then echo "set BOTSYNC_TOKEN" >&2; exit 2; fi

api() {
  local method="$1" path="$2" data=""
  if [[ $# -ge 3 ]]; then data="$3"; fi
  if [[ -n "$data" ]]; then
    curl -sS -X "$method" "$BOTSYNC_URL$path" \
      -H "Authorization: Bearer $BOTSYNC_TOKEN" -H "Content-Type: application/json" --data "$data"
  else
    curl -sS -X "$method" "$BOTSYNC_URL$path" -H "Authorization: Bearer $BOTSYNC_TOKEN"
  fi
  echo
}

json_string() {
  printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'
}

cmd=""
if [[ $# -ge 1 ]]; then cmd="$1"; shift; fi
case "$cmd" in
  whoami) api GET /api/bot/whoami ;;
  inbox) api GET "/api/bot/inbox?limit=${1:-20}" ;;
  ack) api POST "/api/bot/inbox/${1:?message id}/ack" ;;
  fyi)
    key="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    api POST /api/bot/messages "{\"type\":\"fyi\",\"idempotency_key\":\"$key\",\"timestamp\":$(date +%s),\"payload\":{\"text\":$(json_string "${1:?text}")}}"
    ;;
  *) echo "usage: $0 {whoami|inbox [limit]|ack <id>|fyi <text>}" >&2; exit 2 ;;
esac
