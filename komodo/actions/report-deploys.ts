// Komodo Action "Report Deploys" (CI/CD Phase 4: post-deploy feedback).
// Source of truth for the Action's file contents in Komodo; paste changes into Komodo by hand
// (or with UpdateAction) after merging. BookStack: Projects -> CI/CD: automated update PRs.
//
// Runs on its own schedule, 2.5 min after each "Deploy Changed Stacks" run. For every PR merged
// into main in the last 24 h that has no report yet:
//   1. maps its changed files to Komodo stacks by each stack's run_directory (PRs that touch no
//      stack are skipped);
//   2. waits until each stack is deployed at the merge commit or later, and 3 min have passed. If
//      the PR changed only files Komodo doesn't deploy for (Traefik's config.yml, synced to the
//      host by hand), no deploy is expected: it checks the services and adds a note;
//   3. checks every service: running the compose image (and the tag the PR set), healthy where it
//      has a healthcheck, 0 restarts. A one-shot container (restart "no") that exited 0 is fine;
//   4. comments once on the PR (GitHub App homelab-deploy-report). A failure, or a stack still not
//      deployed 30 min after the merge, also goes to Discord.
//
// Secrets are Komodo secret variables, interpolated by Komodo into this file at run time:
//   GITHUB_DEPLOY_REPORT_KEY  the App's private key (PKCS#1 PEM), base64 on one line, since Komodo
//                             rejects line breaks in a variable
//   DISCORD_DEPLOY_WEBHOOK    Discord webhook URL (shared with the "Discord" alerter)
//
// Arguments (RunAction args), for testing:
//   DRY_RUN=true     log the comment and the Discord message instead of sending them
//   PR=<n>           only this PR, even if it is older than 24 h or already reported
//   BREAK_TAG=true   pretend the PR set a nonexistent tag, to exercise the failure path

// Komodo wraps this file in a function, so no static imports.
const { createPrivateKey, createSign } = await import("node:crypto");

const REPO = "nph4/Homelab-IaC";
const APP_ID = "6260680";
const MARKER = "<!-- homelab-deploy-report -->";
const SETTLE_MS = 3 * 60_000; // after the newest container start
const HEALTH_START_GRACE_MS = 10 * 60_000; // "starting" health is waited on this long
const DEPLOY_TIMEOUT_MS = 30 * 60_000; // after the merge
const LOOKBACK_MS = 24 * 3600_000;
// Reports start with PRs merged after the Action went live (older ones were verified by hand).
const NOT_BEFORE = Date.parse("2026-12-16T20:15:00-08:00");

const flag = (v: unknown) => String(v ?? "").toLowerCase() === "true";
const DRY_RUN = flag(ARGS.DRY_RUN);
const BREAK_TAG = flag(ARGS.BREAK_TAG);
const ONLY_PR = ARGS.PR ? Number(ARGS.PR) : undefined;

const pacific = (d: Date | string | number) =>
  new Date(d).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" });

// ---------- GitHub ----------

const b64url = (s: string) => btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

function appJwt(): string {
  const key = createPrivateKey(atob("[[GITHUB_DEPLOY_REPORT_KEY]]".trim()));
  const now = Math.floor(Date.now() / 1000);
  const data = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: APP_ID }));
  const signer = createSign("RSA-SHA256");
  signer.update(data);
  return data + "." + signer.sign(key).toString("base64url");
}

// GitHub reads are tried up to 3 times on a 5xx (one 503 failed a whole run and alerted Discord, 2026-12-20).
// Writes are never retried: a comment could be posted twice.
async function ghFetch(url: string, init: RequestInit = {}): Promise<Response> {
  for (const waitMs of [5_000, 15_000]) {
    const res = await fetch(url, init);
    if (res.status < 500 || (init.method ?? "GET") !== "GET") return res;
    await res.body?.cancel();
    console.log(`GitHub GET ${new URL(url).pathname}: ${res.status}, retrying in ${waitMs / 1000} s`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return fetch(url, init);
}

let token = "";
async function gh(path: string, init: RequestInit = {}): Promise<any> {
  const res = await ghFetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

async function login() {
  const jwt = appJwt();
  const res = await ghFetch(`https://api.github.com/repos/${REPO}/installation`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`GitHub installation lookup: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const { id } = await res.json();
  const tok = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${jwt}` },
  });
  if (!tok.ok) throw new Error(`GitHub installation token: ${tok.status} ${(await tok.text()).slice(0, 300)}`);
  const t = await tok.json();
  token = t.token;
  console.log(`GitHub App token: permissions ${JSON.stringify(t.permissions)}, repos ${t.repository_selection}`);
}

async function discord(content: string) {
  if (DRY_RUN) {
    console.log(`[dry run] Discord message:\n${content}\n`);
    return;
  }
  const res = await fetch("[[DISCORD_DEPLOY_WEBHOOK]]", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: content.slice(0, 1990) }),
  });
  if (!res.ok) throw new Error(`Discord webhook: ${res.status}`);
}

// ---------- Checks ----------

// Repo paths whose change makes "Deploy Changed Stacks" act: the compose files, and config_files
// with a `requires` other than None (the default, which Komodo ignores).
function deployPaths(stack: Types.Stack, dir: string): Set<string> {
  const compose = stack.config?.file_paths?.length ? stack.config.file_paths : ["compose.yaml"];
  const config = (stack.config?.config_files ?? [])
    .filter((f: any) => f.requires && f.requires !== "None")
    .map((f: any) => f.path);
  return new Set([...compose, ...config].map((p: string) => dir + p.replace(/^\.\//, "")));
}

type Line = { stack: string; service: string; ok: boolean; text: string };
type StackResult = { state: "wait" | "done"; lines: Line[]; deployed?: string; note?: string };

const tagOf = (img: string) => img.replace(/@sha256:.*/, "").split("/").pop() ?? img;

// One image, two spellings: the container keeps compose's text (`docker.io/valkey/valkey:9@sha256:…`), while
// Komodo's parsed service drops `docker.io/` and, when a digest is pinned, the tag (`valkey/valkey@sha256:…`).
// Compare name plus digest when both have one, else name plus tag.
function parseImage(img: string) {
  const [ref, digest = ""] = img.split("@");
  const m = ref.match(/^(.*?)(?::([^:/]+))?$/)!;
  return { name: m[1].replace(/^docker\.io\//, "").replace(/^library\//, ""), tag: m[2] ?? "", digest };
}
function sameImage(a: string, b: string): boolean {
  const x = parseImage(a), y = parseImage(b);
  if (x.name !== y.name) return false;
  if (x.digest && y.digest) return x.digest === y.digest;
  return (x.tag || "latest") === (y.tag || "latest");
}

async function checkStack(stack: Types.Stack, mergeSha: string, mergedAt: number, expected: string[],
                          expectDeploy: boolean, servers: Map<string, string>): Promise<StackResult> {
  const deployed = stack.info?.deployed_hash ?? "";
  const timedOut = Date.now() - mergedAt > DEPLOY_TIMEOUT_MS;

  // Deployed at the merge commit or a later one?
  let relation = "none";
  if (deployed) {
    if (mergeSha.startsWith(deployed)) relation = "identical";
    else {
      try {
        relation = (await gh(`/repos/${REPO}/compare/${mergeSha}...${deployed}`)).status; // ahead | behind | diverged | identical
      } catch { relation = "unknown"; }
    }
  }
  if (expectDeploy && relation !== "identical" && relation !== "ahead") {
    if (!timedOut) return { state: "wait", lines: [] };
    return {
      state: "done", deployed,
      lines: [{ stack: stack.name, service: "-", ok: false,
                text: `not deployed 30 min after the merge (Komodo has \`${deployed || "nothing"}\` deployed)` }],
    };
  }

  const services = await komodo.read("ListStackServices", { stack: stack.name });
  const lines: Line[] = [];
  let newestStart = 0;
  let waitHealth = false;
  for (const s of services) {
    const c = s.container;
    if (!c) {
      lines.push({ stack: stack.name, service: s.service, ok: false, text: "no container" });
      continue;
    }
    const server = servers.get(stack.config?.server_id ?? "") ?? stack.config?.server_id ?? "";
    const ins: any = await komodo.read("InspectContainer", { server, container: c.name });
    const st = ins.State ?? {};
    const started = Date.parse(st.StartedAt ?? "") || 0;
    newestStart = Math.max(newestStart, started);
    const health: string | undefined = st.Health?.Status;
    const restarts: number = ins.RestartCount ?? 0;
    const policy: string = ins.HostConfig?.RestartPolicy?.Name ?? "";
    const image: string = c.image ?? ins.Config?.Image ?? "?";

    const problems: string[] = [];
    if (s.image && !sameImage(image, s.image)) problems.push(`runs \`${image}\`, compose says \`${s.image}\``);
    const oneShotDone = st.Status === "exited" && st.ExitCode === 0 && (policy === "no" || policy === "");
    if (st.Status !== "running" && !oneShotDone) problems.push(`state ${st.Status}${st.ExitCode ? ` (exit ${st.ExitCode})` : ""}`);
    if (health === "unhealthy") problems.push("unhealthy");
    if (health === "starting") {
      if (Date.now() - started < HEALTH_START_GRACE_MS) waitHealth = true;
      else problems.push("health still starting after 10 min");
    }
    if (restarts > 0) problems.push(`${restarts} restart${restarts > 1 ? "s" : ""}`);

    const state = oneShotDone ? "ran, exit 0" : st.Status;
    const healthText = health ? `, ${health}` : "";
    lines.push({
      stack: stack.name, service: s.service, ok: problems.length === 0,
      text: `\`${tagOf(image)}\`, ${state}${healthText}, ${restarts} restarts` + (problems.length ? ` — ${problems.join("; ")}` : ""),
    });
  }

  if (!lines.some((l) => !l.ok) && (waitHealth || Date.now() - newestStart < SETTLE_MS)) return { state: "wait", lines: [] };

  // The image a PR set must be what runs, when nothing newer has been deployed since.
  let note: string | undefined;
  const running = services.map((s) => s.container?.image ?? "");
  for (let img of expected) {
    if (BREAK_TAG) img = img.replace(/:([^:@/]+)$/, ":$1-does-not-exist");
    if (running.some((r) => sameImage(r, img))) continue;
    if (relation === "ahead") { note = `deployed at a later commit, \`${deployed}\`; the PR's image may have been replaced since`; continue; }
    lines.push({ stack: stack.name, service: "-", ok: false, text: `the PR set \`${img}\`, but no service runs it` });
  }
  return { state: "done", lines, deployed, note };
}

// ---------- Main ----------

await login();

const stacks = await komodo.read("ListFullStacks", {});
const servers = new Map((await komodo.read("ListServers", {})).map((s: any) => [s.id, s.name] as [string, string]));
const byDir = stacks
  .filter((s) => s.config?.repo === REPO && s.config?.run_directory)
  .map((s) => ({ dir: s.config!.run_directory!.replace(/\/+$/, "") + "/", stack: s }));

let prs: any[];
if (ONLY_PR) prs = [await gh(`/repos/${REPO}/pulls/${ONLY_PR}`)];
else {
  prs = (await gh(`/repos/${REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50`))
    .filter((p: any) => p.merged_at && Date.now() - Date.parse(p.merged_at) < LOOKBACK_MS && Date.parse(p.merged_at) > NOT_BEFORE);
}

let failures = 0;
for (const pr of prs) {
  if (!pr.merged_at) { console.log(`#${pr.number}: not merged, skipped`); continue; }
  const files: any[] = await gh(`/repos/${REPO}/pulls/${pr.number}/files?per_page=100`);
  const touched = new Map<string, { stack: Types.Stack; expected: string[]; expectDeploy: boolean; byHand: string[] }>();
  for (const f of files) {
    const m = byDir.find((d) => f.filename.startsWith(d.dir));
    if (!m) continue;
    const entry = touched.get(m.stack.name) ?? { stack: m.stack, expected: [], expectDeploy: false, byHand: [] };
    // In a `build:` stack an unlisted file is a mistake in config_files, not a hand-synced file:
    // keep expecting a deploy, so it's reported instead of silently never going live.
    if (m.stack.config?.run_build || deployPaths(m.stack, m.dir).has(f.filename)) entry.expectDeploy = true;
    else entry.byHand.push(f.filename);
    if (/(^|\/)(docker-)?compose\.ya?ml$/.test(f.filename) && f.patch) {
      for (const line of f.patch.split("\n")) {
        const im = line.match(/^\+\s*image:\s*["']?([^\s"'#]+)/);
        if (im && !im[1].includes("$")) entry.expected.push(im[1]);
      }
    }
    touched.set(m.stack.name, entry);
  }
  if (touched.size === 0) { console.log(`#${pr.number}: no stack changed, skipped`); continue; }

  if (!ONLY_PR) {
    const comments: any[] = await gh(`/repos/${REPO}/issues/${pr.number}/comments?per_page=100`);
    if (comments.some((c) => c.body?.includes(MARKER))) continue;
  }

  const mergedAt = Date.parse(pr.merged_at);
  const results: StackResult[] = [];
  let waiting = false;
  const byHandNotes: string[] = [];
  for (const { stack, expected, expectDeploy, byHand } of touched.values()) {
    const r = await checkStack(stack, pr.merge_commit_sha, mergedAt, expected, expectDeploy, servers);
    if (r.state === "wait") { waiting = true; break; }
    if (byHand.length) {
      byHandNotes.push(`\nNote: Komodo doesn't deploy ${byHand.map((f) => `\`${f}\``).join(", ")}` +
        `${expectDeploy ? "" : `, so no redeploy of ${stack.name} was expected`}. If the host uses it, sync it by hand; this report doesn't check that.`);
    }
    results.push(expectDeploy ? r : { ...r, deployed: undefined });
  }
  if (waiting) { console.log(`#${pr.number}: waiting (deploy or settle time)`); continue; }

  const lines = results.flatMap((r) => r.lines);
  const ok = lines.every((l) => l.ok);
  const deployedAt = [...new Set(results.map((r) => r.deployed).filter(Boolean))].map((h) => `\`${h}\``).join(", ");
  const body = [
    MARKER,
    `${ok ? "✅ **Deployed and healthy**" : "❌ **Deploy problem**"} — checked ${pacific(Date.now())}`,
    "",
    `Merged ${pacific(mergedAt)} as \`${pr.merge_commit_sha.slice(0, 7)}\`; Komodo deployed ${deployedAt || "nothing"}.`,
    "",
    "| Stack | Service | Result |",
    "|---|---|---|",
    ...lines.map((l) => `| ${l.stack} | ${l.service} | ${l.ok ? "✅" : "❌"} ${l.text.replace(/\|/g, "\\|")} |`),
    ...results.filter((r) => r.note).map((r) => `\nNote: ${r.note}`),
    ...byHandNotes,
    "",
    "<sub>Checked by the Komodo Action *Report Deploys*: deploy at or after the merge commit, image, state, health, restarts. Not migrations or app behaviour.</sub>",
  ].join("\n");

  if (DRY_RUN) console.log(`[dry run] comment for #${pr.number}:\n${body}\n`);
  else await gh(`/repos/${REPO}/issues/${pr.number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  console.log(`#${pr.number}: reported ${ok ? "OK" : "PROBLEM"}`);

  if (!ok) {
    failures++;
    const bad = lines.filter((l) => !l.ok).map((l) => `- ${l.stack}/${l.service}: ${l.text}`).join("\n");
    await discord(`❌ Deploy problem after PR #${pr.number} (${pr.title})\n${bad}\n${pr.html_url}`);
  }
}
console.log(`Done: ${prs.length} merged PR(s) in scope, ${failures} with problems.`);
