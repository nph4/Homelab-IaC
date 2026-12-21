# CLAUDE.md

Standing rules for working in this repo. Keep this file short: it's loaded into every session.

- **[`README.md`](README.md)** is the source of truth: architecture, conventions, service inventory, adding a service, SSO.
- **BookStack** (`https://docs.local.nelsonhickman.com`, book *Exceptions (not in Git)*, plus *Runbooks* and *Projects*) holds everything outside Git: hosts, DNS, Cloudflare, secrets locations, Komodo's app config, in-app settings, workstations, the router. **New outside-Git state goes there.** API token on the workstation at `~/.bookstack-creds` (`ID=`/`SECRET=`, header `Authorization: Token <id>:<secret>`; expires about 2027-01-03).
- **Loose ends** (a follow-up, cleanup or later check that isn't done in the session) go on BookStack *Projects → Backlog: small follow-ups* (page 28), with the date and enough context to pick up cold, not only in chat. Move finished ones to its *Done* section.
- **[`docs/history.md`](docs/history.md)** is the dated log of what broke and why (it was this file until 2026-11-08). Search it when something behaves unexpectedly; **append new history entries there, not here.** Add a line below only for a rule that should change how future work is done.

## Hosts and access

- SSH: `nelson@nelson-nuc`, `quark@quark-vm`, `kirk@kirks-bar` (not `nelson@`). No passwordless sudo on nelson-nuc or quark-vm; for root-owned files inside a container's data, use `docker exec <container> ...`. kirks-bar via Ansible when the direct key fails: `docker exec -w /ansible/homelab-ansible ansible ansible kirks-bar.lan -b -m shell -a '...'` on nelson-nuc (always pass `-w /ansible/homelab-ansible`, or it won't find the inventory).
- Claude Code runs on nelson-desktop or framework; check `hostname` before assuming a credential file is there.
- **Komodo** (deploys every stack; Portainer is gone): `https://komodo.local.nelsonhickman.com`, or `192.168.88.101:9120`. API key in `~/.komodo-key` (`Key=`/`Secret=`, headers `X-Api-Key`/`X-Api-Secret`), calls are `POST /read|/write|/execute` with `{"type","params"}`. `DeployStack` returns an Update; poll `GetUpdate` until `status` is `Complete`. Login route if ever needed: `POST /auth/login/LoginLocalUser` with bare `{username,password}`; the JWT is at `.data.jwt`.
- Server names in Komodo: `10-forward` (nelson-nuc), `quark-vm`, `kirks-bar`. Renaming a server also needs the agent's connect-as name changed.

## Deploying stacks

- The procedure **"Deploy Changed Stacks"** deploys pushed compose changes every 5 min. Other files only count if they're in the stack's `config_files` **with `requires: Redeploy`** (the default `None` is ignored). "Global Auto Update" only re-pulls same-tag images, daily at 03:00; don't shorten it (Docker Hub's anonymous rate limit).
- Commit and push repo-side fixes **before** a deploy can pick up the old commit.
- **Config files go in through a `build:` context** (`COPY` in a Dockerfile, like `dashy` and `auth/authelia`), never a relative bind mount: Komodo's clone doesn't provide sibling files to `volumes:`. `build:` stacks need `auto_pull: false`.
- **Periphery runs `docker compose` inside its own container.** Absolute host paths in `env_file:`/`secrets: file:` must be under `/home/nelson/containers` (nelson-nuc), `/home/quark/containers` or `/opt/stacks/paperless-ngx/secrets` (quark-vm), `/home/kirk/containers` (kirks-bar). Check this before every new stack (CI enforces it; if the list changes, update `allowed[]` in `.github/scripts/check-compose.sh` too).
- **Named volumes:** if a stack's live volume was created under a different project name, pin it with `name:` + `external: true`, or a deploy silently creates an empty one (happened to uptime-kuma, days-since-incident, mealie). Diff the live volume before connecting/renaming any stateful stack.
- **Networks:** internet-facing (tunnel) containers join `public`, never `proxy`; internal ones join `proxy`; databases and caches only a stack-private `internal:` network. Set `traefik.docker.network` to match. Only Traefik is on both.
- **Version bumps come as Renovate PRs** (stack `renovate`, rules in `renovate.json`). Change a version policy in `renovate.json`, not by hand-bumping; Renovate's regexes are RE2 (no lookahead), and validate with `renovate-config-validator --strict` in the pinned image. Every deploy of the `renovate` stack is a real run: test with a one-off `docker run` and `RENOVATE_DRY_RUN=lookup`, and not many times an hour (ghcr.io rate-limits anonymous tag lists with `429`, which aborts the run).
- **CI** (`.github/workflows/ci.yml`) pins compose to the version Periphery runs (`COMPOSE_VERSION`/`COMPOSE_SHA256`). After a Komodo upgrade, check `docker exec <periphery> docker compose version` on a host and update the pin if it changed.
- Ruleset *Protect main* requires CI's `validate` check (GitHub Actions); the repo admin role bypasses it, so direct pushes still work. Renaming the `validate` job or the workflow means updating the ruleset in the same change, or every PR waits on a check that never comes.
- **Komodo Action `Report Deploys`** comments deploy results on merged PRs; its source is `komodo/actions/report-deploys.ts`, and Komodo keeps a copy: push changes with `UpdateAction` (and dry-run with `RunAction` args `DRY_RUN=true`, `PR=<n>`). Komodo variables can't hold line breaks (store multi-line secrets base64) and default to *not secret*: check `is_secret` after anyone adds one.
- Pin image tags; verify a tag exists (`docker pull`) and that a pin matches what's running before a "no-op" cutover. Never bump a version as a side effect of a tooling change (Home Assistant precedent).
- Before merging an upgrade, compare the image's user (`docker image inspect --format '{{.Config.User}}'`, old vs new) with who owns the data in its volumes: an image that moved to a non-root user crash-loops on root-owned data (Reactive Resume v5.3.2, `EACCES` on `/app/data`). Fix with a one-off `chown` on the volume from a throwaway container, not `user: root`.
- Back up before risky changes: SQLite cold (container stopped), Postgres with a live `pg_dump`. Verify data by restoring into a throwaway container; write SQL to a file instead of quoting it through `ssh`/`sh -c`.
- Validate risky config in a throwaway container first (e.g. `authelia validate-config` / `access-control check-policy`), not on the live stack.
- Traefik's `traefik.yml`/`config.yml` are bind-mounted from `/home/nelson/containers/traefik/data/`: sync the host copy **in place** (not `mv`) after a repo change; static config needs a restart. Rewriting `config.yml` briefly breaks `@file` middlewares; check for `ERR` lines after. Never touch `acme.json`.
- A new public `*.nelsonhickman.com` hostname also needs a cloudflared tunnel ingress rule plus a proxied CNAME (Cloudflare, via the `cloudflare` plugin), and must be smoke-tested from outside the LAN (`curl --resolve <host>:443:<cloudflare-ip>`): Pi-hole overrides hide the gap at home.

## SSO (Authelia + LLDAP, stack `auth`)

- Forward-auth cutover checklist, for every site: Traefik label `middlewares=authelia@docker`; add the hostname to `&forward_auth_sites` in `auth/authelia/configuration.yml` (default policy is deny); set **HTTP Basic Auth** with the LLDAP `monitoring` account `uptime-kuma` plus **Max. Redirects 0** on its Uptime Kuma monitor (the user does this in Kuma's UI; following redirects would read Authelia's login page as `200`). Monitor the app's own path that answers `200` directly; point its Dashy tile's `statusCheckUrl` straight at the container (`http://<container>:<port>/`, both on `proxy`), never with a credential: Dashy sends its whole config to the browser, and its `DASHY_*` placeholders can be sent to any URL through `/status-check`. Test in a private window (PWAs serve from cache).
- Changing Authelia's config restarts it and logs everyone out. Three wrong passwords in 2 min ban a user for 10 min.
- Never trust Docker ranges as `internal`: public traffic arrives from cloudflared (`172.30.0.20`, pinned on `public`). `172.29.0.1` is trusted only while cloudflared's ingress targets `https://traefik:443`.
- Apps with mobile clients use OIDC (policy `homelab`), not forward-auth. Plan and progress: BookStack *Projects → SSO: Authelia + LLDAP*.

## Host gotchas

- **nelson-nuc runs kernel 7.x: never go back to a `mongo:8.0` tag** for Komodo (crash-loops); it's pinned to 8.2.x.
- **Komodo Periphery runs `apparmor=unconfined` on all three hosts** (it reads host `/proc`; under `docker-default` every stats poll floods the journal with ptrace denials). Keep it when recreating or upgrading Periphery, including from Komodo's stock compose.
- Before any Ubuntu release upgrade: `apt-mark showauto docker.io containerd runc`; if listed, `sudo apt-mark manual docker.io` (the upgrade's autoremove deleted Docker on quark-vm). Afterwards, run homelab-ansible `playbooks/tailscale.yml`: the upgrade disables third-party apt sources, and Tailscale's stayed off for 2½ months.
- Bind services to LAN IPs, not Tailscale IPs: Tailscale comes up after Docker at boot.
- A container binding a **subdirectory** of `/mnt/nas` doesn't see a remount; `nas-remount-restart.service` (homelab-ansible) restarts those containers. Don't make media binds `:ro` (Jellyfin writes metadata).
- Scheduled jobs avoid 01:00–03:00 (DST). Test cron jobs through cron, not by running the script; quote empty env values in `/etc/cron.d` files.
- Pi-hole config from scripts: `sudo pihole-FTL --config ...`, not the API. If the two Pi-holes disagree, check `docker logs nebula-sync` on quark-vm first.
- Servers and their containers resolve `*.local.nelsonhickman.com` through Tailscale split DNS, not the NIC's DNS servers; restarting containers doesn't pick up DNS changes. Tailscale `--accept-routes=false` on LAN servers and nelson-desktop; framework keeps `true` plus its home-LAN `ip rule` hook.
- Failover/outage tests: run checks in parallel with short timeouts and confirm by timestamp they fell inside the outage.
- Don't bulk-delete dpkg obsolete conffiles; only a renamed replacement in a read-as-a-whole directory (the logrotate/cloud-init case) is a problem.

## Conventions for Claude

- `TZ=America/Los_Angeles` in every stack; report times in Pacific, never UTC.
- Spell out "Home Assistant" (never "HA", which means High Availability).
- Never print secret files, even through a redaction `sed`; show key names and value lengths only. Never print `-w '%{redirect_url}'` or `-v` output from a `curl -u` request: curl puts the credentials in the URL. Give the user commands to read a secret in their own terminal (not via `!`).
- If the approach of an approved plan changes, stop and ask again.
