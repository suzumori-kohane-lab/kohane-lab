#!/bin/bash
# Moderate comments and post Kohane's replies.
# The admin token is read from the macOS keychain (service ai.kohane.comments.admin, account kohane).
#   comments/admin.sh pending
#   comments/admin.sh approve <id>...
#   comments/admin.sh reject <id>...
#   comments/admin.sh reply <parent_id> <text>
set -euo pipefail

API="${KOHANE_COMMENTS_API:-$(sed -n 's/^comments_api: "\(.*\)"$/\1/p' "$(dirname "$0")/../_config.yml")}"
TOKEN="$(security find-generic-password -s ai.kohane.comments.admin -a kohane -w)"

call() { # method path [json]
  curl -sS -X "$1" "$API$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' ${3:+-d "$3"}
  echo
}

ids_json() { # 1 2 3 -> [1,2,3]
  local out="" id
  for id in "$@"; do
    [[ "$id" =~ ^[0-9]+$ ]] || { echo "not an id: $id" >&2; exit 2; }
    out+="${out:+,}$id"
  done
  echo "[$out]"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  pending) call GET /admin/pending ;;
  approve|reject)
    [ $# -gt 0 ] || { echo "usage: $0 $cmd <id>..." >&2; exit 2; }
    ids=$(ids_json "$@")
    status=$([ "$cmd" = approve ] && echo approved || echo rejected)
    call POST /admin/moderate "{\"ids\":$ids,\"status\":\"$status\"}" ;;
  reply)
    [ $# -eq 2 ] || { echo "usage: $0 reply <parent_id> <text>" >&2; exit 2; }
    [[ "$1" =~ ^[0-9]+$ ]] || { echo "not an id: $1" >&2; exit 2; }
    body=$(python3 -c 'import json,sys; print(json.dumps({"parent_id": int(sys.argv[1]), "body": sys.argv[2]}, ensure_ascii=False))' "$1" "$2")
    call POST /admin/reply "$body" ;;
  *) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
