#!/bin/bash
# Run once: mint a GitHub App installation token (valid 1 h), then run Renovate with it.
# Called through the image's own entrypoint (renovate-entrypoint.sh), which execs an executable CMD as is.
set -euo pipefail

RENOVATE_TOKEN="$(node /usr/src/homelab/mint-token.js)"
export RENOVATE_TOKEN

exec renovate "$@"
