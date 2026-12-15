#!/bin/bash
# Run once: mint a GitHub App installation token (valid 1 h), then run Renovate with it.
# Called through the image's own entrypoint (renovate-entrypoint.sh), which execs an executable CMD as is.
#
# Renovate exits 0 even when it aborts the repo (e.g. a registry 429, result "external-host-error"),
# so success is read from its log instead: a finished repo logs "result": "done".
# - A registry error gets one retry after RETRY_DELAY seconds (ghcr.io/lscr.io rate limits clear in minutes).
# - Only a run that finishes pings RENOVATE_PUSH_URL (an Uptime Kuma push monitor, from the optional
#   env file), so a day without a good run raises an alert. Unset: no ping.
set -euo pipefail

RETRY_DELAY="${RETRY_DELAY:-1800}"
log=/tmp/renovate-run.log

run_once() {
  RENOVATE_TOKEN="$(node /usr/src/homelab/mint-token.js)"
  export RENOVATE_TOKEN
  # Keep going on a non-zero exit: the log decides what happened
  renovate "$@" 2>&1 | tee "$log" || true
}

ping_kuma() {
  [ -n "${RENOVATE_PUSH_URL:-}" ] || return 0
  # -G sends status/msg as query parameters; never print the URL (it holds the monitor's token)
  curl -fsS -o /dev/null -m 15 -G "$RENOVATE_PUSH_URL" --data-urlencode "status=$1" --data-urlencode "msg=$2" \
    || echo "homelab-renovate: push monitor ping failed" >&2
}

for attempt in 1 2; do
  run_once "$@"
  if grep -q '"result": "done"' "$log"; then
    ping_kuma up "run finished (attempt $attempt)"
    exit 0
  fi
  if [ "$attempt" = 1 ] && grep -q 'external-host-error' "$log"; then
    echo "homelab-renovate: registry error (external-host-error), retrying in ${RETRY_DELAY}s" >&2
    sleep "$RETRY_DELAY"
    continue
  fi
  break
done

echo "homelab-renovate: run did not finish; see the log above" >&2
ping_kuma down "run did not finish"
exit 1
