# Self-hosted Renovate (BookStack: Projects → CI/CD: automated update PRs).
# Adds a wrapper that mints a GitHub App installation token before each run.
# homelab-renovate.sh is executable in git, and COPY keeps the mode (no --chmod, which needs BuildKit).
FROM ghcr.io/renovatebot/renovate:45.35.2

COPY mint-token.js /usr/src/homelab/mint-token.js
COPY homelab-renovate.sh /usr/local/bin/homelab-renovate.sh

CMD ["/usr/local/bin/homelab-renovate.sh"]
