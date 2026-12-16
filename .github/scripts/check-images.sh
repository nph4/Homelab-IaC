#!/usr/bin/env bash
# Check that every image referenced by the given compose files and Dockerfiles
# exists in its registry. Reads only the manifest (no pull), so digest pins work.
# Services with `build:` are skipped: their image tag is local.
# Usage: check-images.sh <file>...   (only the changed files, to stay far below
# anonymous registry rate limits)
set -uo pipefail

images=()
for f in "$@"; do
  [[ -f "$f" ]] || continue   # deleted in this change
  case "$(basename "$f")" in
    docker-compose.yml)
      mapfile -t -O "${#images[@]}" images < <(
        docker compose -f "$f" config --no-env-resolution --format json \
          | jq -r '.services[] | select(.build == null) | .image // empty') ;;
    Dockerfile)
      mapfile -t -O "${#images[@]}" images < <(
        awk 'toupper($1) == "FROM" { for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; break } }' "$f") ;;
  esac
done

mapfile -t images < <(printf '%s\n' "${images[@]}" | grep -v '^$' | sort -u)
if (( ${#images[@]} == 0 )); then
  echo "No images in the changed files."
  exit 0
fi

fail=0
for img in "${images[@]}"; do
  if out=$(docker buildx imagetools inspect "$img" 2>&1 >/dev/null); then
    echo "ok       $img"
  else
    echo "::error::image not found or not readable: $img: $(head -1 <<<"$out")"
    fail=1
  fi
done
exit $fail
