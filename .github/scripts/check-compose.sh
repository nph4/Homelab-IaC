#!/usr/bin/env bash
# Validate every stack's compose file and check Komodo's host-path rule.
#
# 1. `docker compose config -q --no-env-resolution`: the env files live only on
#    the hosts, so they are not read here.
# 2. Absolute `env_file:` and `secrets: file:` paths must be under a folder
#    Periphery can see on that host (Periphery runs `docker compose` inside its
#    own container; see CLAUDE.md "Deploying stacks"). A path outside them
#    fails only at deploy time, so catch it here.
set -uo pipefail

declare -A allowed=(
  [nelson-nuc]="/home/nelson/containers/"
  [quark-vm]="/home/quark/containers/ /opt/stacks/paperless-ngx/secrets/"
  [kirks-bar]="/home/kirk/containers/"
)

fail=0
mapfile -t files < <(find stacks -name docker-compose.yml | sort)
for f in "${files[@]}"; do
  host=$(cut -d/ -f2 <<<"$f")
  if ! out=$(docker compose -f "$f" config -q --no-env-resolution 2>&1); then
    echo "::error file=$f::compose config failed: $out"
    fail=1
    continue
  fi
  if [[ -z "${allowed[$host]:-}" ]]; then
    echo "::error file=$f::unknown host folder '$host': add it to allowed[] in $0"
    fail=1
    continue
  fi
  json=$(docker compose -f "$f" config --no-env-resolution --format json 2>/dev/null)
  mapfile -t paths < <(jq -r '
      ([.services[] | (.env_file // [])[] | .path] + [(.secrets // {})[] | .file // empty])
      | unique | .[]' <<<"$json")
  for p in "${paths[@]}"; do
    ok=0
    for prefix in ${allowed[$host]}; do
      [[ "$p" == "$prefix"* ]] && ok=1
    done
    if (( ! ok )); then
      echo "::error file=$f::$p is outside what Periphery on $host can read (${allowed[$host]})"
      fail=1
    fi
  done
  echo "ok  $f"
done
exit $fail
