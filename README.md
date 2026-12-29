# Homelab-IaC

Infrastructure-as-Code for my homelab. Every service runs as a Docker Compose stack, deployed and managed via GitOps rather than by hand through a web UI, by [Komodo](https://github.com/moghtech/komodo). Komodo pulls each compose file directly from this repo and redeploys a stack within 5 minutes of a commit that changes it. There's no build system or test suite; a compose file in this repo *is* the deployment. A GitHub Actions workflow ([`ci.yml`](.github/workflows/ci.yml)) checks every PR and push to `main`: compose validity with the compose version Periphery runs, absolute `env_file:`/`secrets:` paths under a folder Periphery can read on that host, that changed image tags exist, and `renovate.json` when it changes. New image versions arrive as pull requests from a self-hosted [Renovate](https://docs.renovatebot.com/) (see Architecture); merging one deploys it. After the deploy, the Komodo Action *Report Deploys* ([source](komodo/actions/report-deploys.ts)) comments on the merged PR with what landed (tag, state, health, restarts), and failures also go to Discord.

## Layout

```
stacks/
  nelson-nuc/   # Intel NUC, primary host — most services live here
  quark-vm/     # HP EliteDesk 800 G3 DM (192.168.88.42, Tailscale IP 100.76.105.3); was a Proxmox VM until 2026-12-28, the name stayed — paperless, crashplan, pihole, dozzle-agent
  kirks-bar/    # OptiPlex 7040 + Quadro P1000 (192.168.88.23, Tailscale IP 100.110.243.115), GPU host — jellyfin, immich, dozzle-agent
komodo/
  actions/      # source of Komodo Actions (Komodo keeps its own copy; push changes with UpdateAction)
.github/        # CI workflow and its check scripts
```

Each subdirectory under `stacks/<host>/` is one GitOps stack: a `docker-compose.yml`, plus (where needed) a `.env-example` and/or `secrets/*-example` file documenting what real values are expected. Actual secrets and `.env` files are never committed — they live directly on the host at an absolute path the compose file references. Every stack is deployed by Komodo.

## What runs manually

A few things are always bootstrapped by hand, not by GitOps, since they're prerequisites for GitOps itself:
- **Komodo Core, its Mongo database, and the Periphery agent on each host** — deployed at `/home/nelson/containers/komodo/` on nelson-nuc, deliberately kept outside this repo, since it's what deploys the repo. Periphery is what actually executes `docker compose` on each host on Komodo's behalf. kirks-bar (192.168.88.23, Ubuntu 26.04) runs a standalone Periphery as `kirk`, deployed by the [ansible repo](https://github.com/nph4/homelab-ansible)'s `komodo-periphery.yml` rather than by hand. Core's port is bound to nelson-nuc's LAN IP (`192.168.88.101:9120`), and that's the address the remote agents dial. It isn't bound to the Tailscale IP, because Docker would start Core before `tailscale0` came up at boot and the bind would fail.
- **The `proxy` Docker network** — must be created on each host before any stack deploys (`docker network create proxy`). Not needed on kirks-bar, which has no Traefik of its own: its stacks publish ports and get static routes in `traefik/config.yml`.
- **The `public` Docker network (nelson-nuc only)** — for cloudflared and the internet-facing apps: `docker network create --subnet 172.30.0.0/24 --gateway 172.30.0.1 public`. The fixed subnet matters: cloudflared is pinned to `172.30.0.20`.
- **The NVIDIA driver and container toolkit on kirks-bar** — installed by the ansible repo's `nvidia.yml` (driver branch `580-server`, the last with Pascal support). Kernel and driver updates are kept out of unattended-upgrades and applied by its `updates.yml`, which reboots.

## Architecture

- **GitOps tooling:** [Komodo](https://github.com/moghtech/komodo). A Core-wide procedure, "Deploy Changed Stacks", runs every 5 minutes and redeploys only stacks whose compose files changed in this repo. Image polling ("Global Auto Update") runs once a day, since every tag is pinned. Locally built stacks (`build:`) need `run_build: true`, `auto_pull: false`, and every file in their build context listed in the stack's `config_files` **with `requires: Redeploy`**, or a commit that changes only those files won't deploy (Komodo's default, `requires: None`, ignores changes to that file).
- **Reverse proxy:** [Traefik v3](stacks/nelson-nuc/traefik) fronts everything. Dockerized services route in via labels; non-Docker upstreams (Proxmox, the router, the NAS, UniFi, and the quark-vm-hosted services) are registered as static routes in `traefik/config.yml` instead. Traefik sits on two external Docker networks, and each routed container joins exactly one of them, with a matching `traefik.docker.network` label: **`public`** for internet-facing apps (cloudflared, Authelia, Mealie, NextCloud, AdventureLog) and **`proxy`** for everything else. Only Traefik is on both, so a public app or cloudflared can't reach an internal app except through Traefik and Authelia. Traefik's `proxy` attachment has `gw_priority: 1`, which keeps its published ports and default route on `proxy` (tailnet clients still arrive from `172.29.0.1`). Databases and caches never join either network: they live on a stack-private `internal:` network shared only with their app (bookstack, NextCloud, adventurelog, reactive-resume, auth).
- **Tailscale:** nelson-nuc advertises the LAN (`192.168.88.0/24`) as a subnet route. Servers on that LAN (anything that receives LAN connections: kirks-bar, quark-vm, etc.) must run with `tailscale set --accept-routes=false`: accepting the route sends their replies to LAN connections out `tailscale0` instead of the NIC, so SSH, Ansible, and anything else reaching them by LAN address times out (hit on kirks-bar, 2026-09-26). Roaming clients are the opposite. The laptop (framework) keeps `--accept-routes=true` so the LAN works remotely, and a NetworkManager hook in [laptop-dotfiles](https://github.com/nph4/laptop-dotfiles) (`etc/NetworkManager/dispatcher.d/50-home-lan-local`) adds a higher-priority `ip rule` at home so LAN traffic stays local instead of going through Tailscale. The tailnet's split DNS sends `local.nelsonhickman.com` and `auth.nelsonhickman.com` to both Pi-holes (`192.168.88.34`, `192.168.88.42`), so a client without the route can't resolve those names off the LAN. nelson-nuc SNATs subnet-routed traffic, so tailnet clients reach Docker containers from the `proxy` network's gateway, `172.29.0.1`, not their `100.x` address.
- **SSO:** the [`auth`](stacks/nelson-nuc/auth) stack runs Authelia (login portal at `auth.nelsonhickman.com`, public through the tunnel; LAN and tailnet clients reach it directly through a Pi-hole override) backed by LLDAP (users and groups, UI at `lldap.local.nelsonhickman.com`). Protect a site with the Traefik label `traefik.http.routers.<name>.middlewares=authelia@docker` **and** a matching rule in `authelia/configuration.yml`, since the default policy is deny. Add the hostname to the `forward_auth_sites` list in that file, which also lets the LLDAP `monitoring` account (user `uptime-kuma`, HTTP Basic auth, LAN/tailnet only) through. Then set Basic auth with that account and **Max. Redirects 0** on the site's Uptime Kuma monitor (so a broken credential shows Authelia's `302` as down instead of following it to the login page's `200`), and point its Dashy tile's `statusCheckUrl` straight at the container (`http://<container>:<port>/`), so Dashy needs no credential. From the LAN or tailnet a password is enough; from anywhere else it also takes TOTP. Plan and rollout: BookStack, *Projects → SSO: Authelia + LLDAP*.
- **TLS:** wildcard certs via Cloudflare DNS challenge (cert resolver `cloudflare`). Internal-only services live under `*.local.nelsonhickman.com`; anything internet-facing is under `*.nelsonhickman.com`.
- **Secrets:** two patterns, both always an absolute host path (never relative: the deploy tool runs compose from its own Git clone, and anything outside the clone must be visible to Komodo's Periphery agent, under `/home/nelson/containers` on nelson-nuc, `/home/quark/containers` on quark-vm, or `/home/kirk/containers` on kirks-bar):
  - Docker `secrets:` block pointing at a file on the host, e.g. `/home/nelson/containers/traefik/cf_api_token.txt` (used by traefik, nextcloud)
  - `env_file:` pointing at a file on the host, e.g. `/home/nelson/containers/mealie/.env` (used when the upstream image expects env vars)
- **Image versions:** pinned to explicit versions everywhere, e.g. `traefik:v3.0.4`, `postgres:16`, `nextcloud:31-apache`. `ghcr.io/vert-sh/vert` intentionally stays on `latest` because it publishes no versioned tags. Stacks built from a local `Dockerfile` (`build: .`) pin their base image and packages there instead, and tag the image with the version, e.g. `ansible-control:14.4.0` (the `ansible` package version). Under Komodo they also need `pull_policy: build`, since Komodo runs `docker compose pull` first and would fail trying to pull the local tag from Docker Hub.
- **Version updates:** the [`renovate`](stacks/nelson-nuc/renovate) stack runs Renovate once a day (Komodo procedure "Renovate Daily", 07:00 Pacific; weekly until 2026-12-14, daily while the backlog is cleared) as the GitHub App `nph-homelab-renovate`. It opens one PR per update (at most 5 open; the rest wait on the Dependency Dashboard issue), never automerges, and adds back-up and migration notes to PRs for stateful apps. The rules, including what is pinned or excluded on purpose and why, are in [`renovate.json`](renovate.json); change a version policy there, not by hand-bumping. Closing a PR ignores that exact version (a whole major, for a major PR); to skip a version for good, exclude it in `renovate.json`. Locally built images follow their upstream: a PR changes the Dockerfile's `FROM` and the compose tag together.
- **Volumes:** named Docker volumes for stateful data; bind mounts under `/home/nelson/containers/<stack>/` on nelson-nuc, `/srv/<stack>/` on quark-vm, and `/home/kirk/containers/<stack>/` on kirks-bar.
- **Timezone:** every container sets `TZ=America/Los_Angeles` in its `environment` block.
- **Database backups:** a nightly job on each host (00:30, the [ansible repo](https://github.com/nph4/homelab-ansible)'s `db-backup.yml`) dumps every container labeled `homelab.backup.postgres=true` (`pg_dumpall`), `homelab.backup.mysql=true` (`mariadb-dump`) or `homelab.backup.sqlite=<container paths, comma-separated>` (SQLite online backup), and archives directories labeled `homelab.backup.files=<container paths>`, to `/mnt/nas/backups/db/<host>/<date>/`, keeping 14 days. It runs before CrashPlan's 03:00 scan of the NAS, so the dumps also go offsite. Files apps keep next to their databases (uploads, images, documents) are only covered where a stack sets `homelab.backup.files` (currently bookstack, and home-assistant's `/config/backups`, which holds Home Assistant's own encrypted daily backups). The log is `/var/log/db-backup.log` on each host.
- **Weekly cleanup:** a job on each host (Sundays 03:15, the ansible repo's `docker-prune.yml`) removes stopped containers, untagged images, unused networks, build cache and unused **unnamed** volumes. Unused named volumes are only listed in `/var/log/docker-prune.log`. Keep data in a named volume or a bind mount, never in an unnamed one.

## Services

**nelson-nuc**

| Stack | What it is |
|---|---|
| `traefik` | Reverse proxy / TLS termination for everything else |
| `cloudflared` | Cloudflare Tunnel connector for internet-facing services |
| `mealie` | Recipe manager & meal planner |
| `nextcloud` | File sync / groupware. OIDC through Authelia is prepared but paused until a user_oidc release can reach a provider on a private IP (`docs/history.md`, 2026-12-06) |
| `home-assistant` | Home automation hub |
| `unifi` | UniFi network controller |
| `dashy` | Homepage / dashboard for all the above |
| `uptime-kuma` | Uptime monitoring |
| `dozzle` / `dozzle-agent` | Live Docker log viewer (agent also runs on quark-vm) |
| `homebox` | Home inventory / asset tracker. Logs in through Authelia OIDC (SSO only) |
| `wallos` | Subscription & recurring-expense tracker. Logs in through Authelia OIDC (SSO only) |
| `adventurelog` | Travel / trip logging |
| `reactive-resume` | Resume builder. Logs in through Authelia OIDC (SSO only) |
| `calibre-web` | Ebook library / reader |
| `audiobookshelf` | Audiobook server (`audiobooks.local.nelsonhickman.com`), library on the NAS at `/mnt/nas/media/music/Audio-Books`. Logs in through Authelia OIDC (SSO only); iOS client SoundLeaf |
| `drawio` | draw.io editor behind BookStack's *Insert drawing*. Stores nothing itself |
| `it-tools` | Self-hosted collection of developer utilities |
| `vert` | File format converter |
| `ansible` | Persistent Ansible control container with a browser-based terminal (`ttyd`) into it |
| `renovate` | Daily run-once Renovate: opens version-update PRs on this repo (rules in `renovate.json`), and Komodo version PRs on `homelab-ansible` (its own `renovate.json`) |
| `days-since-incident` | Small custom-built "days since last incident" counter |
| `bookstack` | Documentation wiki (`docs.local.nelsonhickman.com`), including what lives outside this repo |
| `auth` | SSO: Authelia (login portal, forward-auth, OIDC provider for Immich, BookStack, Komodo, Proxmox, Paperless, Mealie, AdventureLog, Audiobookshelf, Wallos, Homebox and Reactive Resume) and LLDAP (user directory; LDAPS for Jellyfin through Traefik's `:636`) |

**quark-vm**

| Stack | What it is |
|---|---|
| `paperless` | Document management ([paperless-ngx](https://github.com/paperless-ngx/paperless-ngx)) |
| `crashplan` | CrashPlan backup client |
| `pihole` | Secondary Pi-hole (DNS on `192.168.88.42`, UI `pihole2.local.nelsonhickman.com`), kept in sync with the primary on the Pi by `nebula-sync` |
| `dozzle-agent` | Log agent feeding nelson-nuc's `dozzle` |

**kirks-bar**

| Stack | What it is |
|---|---|
| `jellyfin` | Media server, NVENC transcoding on the Quadro P1000. Routed by a static entry in `traefik/config.yml`, since Traefik can't read Docker labels on another host |
| `immich` | Photo library (`immich.local.nelsonhickman.com`): originals on the NAS at `/mnt/nas/images/immich`, Postgres on local disk, CUDA machine learning and NVENC transcoding on the same P1000. Logs in through Authelia OIDC. Static route in `traefik/config.yml` |
| `dozzle-agent` | Log agent feeding nelson-nuc's `dozzle` |

## Adding a service

1. Create `stacks/<host>/<service-name>/docker-compose.yml`
2. Join the `proxy` network (`external: true`), or `public` if the service is internet-facing through the tunnel. Set `traefik.docker.network` to match. Put its database on a stack-private `internal:` network, not on either shared one
3. Add Traefik labels for routing and TLS — use an existing stack as a template
4. If the service needs secrets, create a `secrets/` directory with `*-example` placeholder files
5. If the service needs env vars beyond what labels cover, create a `.env-example` and place the real `.env` at `/home/nelson/containers/<service>/.env` on nelson-nuc
6. For non-Docker upstreams (host IPs, Tailscale IPs), add a router + service entry to `stacks/nelson-nuc/traefik/config.yml`
7. Use absolute paths for all volume mounts, env_file references, and secret files
8. Set `TZ=America/Los_Angeles` in the `environment` block. If it has a Postgres or SQLite database, add the matching `homelab.backup.*` label (see Architecture)
9. Add a Pi-hole Local DNS record for the `*.local.nelsonhickman.com` hostname, pointing at `192.168.88.101` (Traefik). Internet-facing hostnames also need a Cloudflare Tunnel public hostname and DNS record
10. Create the stack in Komodo on the right server: repo `nph4/Homelab-IaC`, branch `main`, run directory `stacks/<host>/<service-name>`, file path `docker-compose.yml`. For a `build:` stack, also set `run_build: true` and `auto_pull: false`, and list its build-context files under `config_files`, each with `requires: Redeploy`. Then deploy it once; after that, commits deploy within 5 minutes

## More context

[`docs/history.md`](docs/history.md) is a detailed log of what broke, what got fixed, and why (it was `CLAUDE.md` until 2026-11-08; [`CLAUDE.md`](CLAUDE.md) now holds only the standing rules for Claude Code). Worth checking if a service starts behaving unexpectedly after a redeploy, since it often explains prior drift between what's live and what's in the repo. [`Komodo-Migration.md`](Komodo-Migration.md) and [`Komodo-PoC.md`](Komodo-PoC.md) record how the repo moved to its current deploy tool.

## Long-Term TODO
- Implement an authentication suite (in progress: Authelia + LLDAP, see the SSO bullet above)
- Set-up log shipping for items not in docker
