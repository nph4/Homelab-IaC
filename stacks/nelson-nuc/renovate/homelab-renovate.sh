#!/bin/bash
# Run once: mint a GitHub App installation token (valid 1 h), then run Renovate with it.
# Called through the image's own entrypoint (renovate-entrypoint.sh), which execs an executable CMD as is.
#
# Renovate exits 0 even when it aborts the repo (e.g. a registry 429, result "external-host-error"),
# so success is read from its log instead: a finished repo logs "result": "done", and every repo in
# RENOVATE_REPOSITORIES has to (one good repo must not hide a failed one).
# - A registry error gets one retry after RETRY_DELAY seconds (ghcr.io/lscr.io rate limits clear in minutes).
# - If the retry hits one too, a last run skips that registry, so the others still get their PRs. Renovate
#   has no setting for this: its Docker lookup treats a 429 as fatal whatever abortOnError says. The monitor
#   is still told "down", naming the registry, so images can't go unchecked unnoticed.
# - Only a full run that finishes pings RENOVATE_PUSH_URL (an Uptime Kuma push monitor, from the optional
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

all_done() {
  local want got
  want="$(tr ',' '\n' <<<"${RENOVATE_REPOSITORIES:?}" | grep -c .)"
  got="$(grep -c '"result": "done"' "$log" || true)"
  [ "$got" -ge "$want" ]
}

ping_kuma() {
  [ -n "${RENOVATE_PUSH_URL:-}" ] || return 0
  # -G sends status/msg as query parameters; never print the URL (it holds the monitor's token)
  curl -fsS -o /dev/null -m 15 -G "$RENOVATE_PUSH_URL" --data-urlencode "status=$1" --data-urlencode "msg=$2" \
    || echo "homelab-renovate: push monitor ping failed" >&2
}

# Registry of the image behind the "Host error" that stopped the last run; empty if it wasn't a Docker lookup
failed_registry() {
  local pkg first
  grep -q '"hostType": "docker"' "$log" || return 0
  pkg="$(sed -n 's/^ *"packageName": "\([^"]*\)".*/\1/p' "$log" | tail -n 1)"
  [ -n "$pkg" ] || return 0
  first="${pkg%%/*}"
  # As in Docker: the first part is a registry only if it has a dot or a port; otherwise it's Docker Hub
  if [ "$first" != "$pkg" ] && [[ "$first" == *[.:]* ]]; then echo "${first%%:*}"; else echo docker.io; fi
}

for attempt in 1 2; do
  run_once "$@"
  if all_done; then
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

if grep -q 'external-host-error' "$log"; then
  registry="$(failed_registry)"
  if [ -n "$registry" ]; then
    echo "homelab-renovate: $registry failed, running once more without it" >&2
    # Images on a disabled host look like they have no updates, and Renovate would close their open PRs:
    # pruning must be off here
    export RENOVATE_HOST_RULES="[{\"matchHost\":\"$registry\",\"enabled\":false}]"
    export RENOVATE_PRUNE_STALE_BRANCHES=false
    run_once "$@"
    if all_done; then
      echo "homelab-renovate: finished without $registry; its images were not checked" >&2
      ping_kuma down "finished, but skipped $registry (registry error)"
      exit 0
    fi
  fi
fi

echo "homelab-renovate: run did not finish for every repo; see the log above" >&2
ping_kuma down "run did not finish"
exit 1
