# hdctl

**A control plane for a home lab, running entirely on Cloudflare.** One page
shows whether everything in the lab is up and lets you act on it: sync Argo CD
apps, start or reboot Proxmox guests, restart UniFi devices and power-cycle PoE
ports, and run GitHub Actions workflows. Every action lands in an audit log, and
when something breaks, hdctl pushes a notification to your phone.

A single Cloudflare Worker serves the React app and its API, Cloudflare Access
gates it, and the Worker reaches the LAN over [Workers VPC][workers-vpc]
through an outbound-only Cloudflare Tunnel. There is no inbound path into the
lab.

| Page | What it shows | What it can do |
|---|---|---|
| **Status** | Every endpoint probed live: state, latency, HTTP code; a 2-hour history strip and 24-hour uptime from checks recorded every 2 minutes. Vault nodes report active / standby / sealed | Refresh |
| **Metrics** | From Prometheus and Alertmanager: firing alerts, unhealthy workloads (a CronJob counts as failing only until a later run succeeds), per-machine CPU/RAM/disk/load, the fullest volumes, scrape targets that are down | Read only |
| **DNS** | From each Pi-hole's own API (one short login session per read, closed after): blocking on/off, queries, blocked and clients over the last 24 hours. A Pi-hole that fails shows its error and no numbers | Read only |
| **Argo CD** | Every Application's health, sync state and last operation | Refresh, sync (never prunes) |
| **Proxmox** | Each host's CPU/RAM/uptime and every VM and container | Start, shut down, reboot |
| **UniFi** | From the UniFi gateway's own Network API: WAN health, latency and speed test; every gateway, switch and access point with firmware, clients and PoE ports; every connected client | Restart a device, flash its LED, power-cycle a PoE port, reconnect a Wi-Fi client, run a speed test |
| **Uptime** | Pushed live from Uptime Kuma's own API as Kuma checks: every monitor's status, last 60 checks, response time, 24 h and 30 d uptime, certificate expiry, and recent status changes, problems first. The Status page opens with a summary | Read only |
| **Actions** | Recent runs and every active workflow, from GitHub Actions (every repository the GitHub account owns) and Gitea Actions (every repository on the Gitea instance), side by side | Run any `workflow_dispatch` workflow, with a form built from its inputs |
| **Pull requests** | Every open pull request on GitHub (the account's repositories) and Gitea, with checks, conflicts, drafts and reviews | Merge (the repository's own method, pinned to the head commit shown), close |
| **Notifications** | What hdctl found wrong and pushed to your devices: open incidents (problems first), what it's still watching before telling anyone, the last week's resolved ones, and how current each feed's evaluation is. Every device that turned notifications on, with its last delivery or the push service's last refusal | Turn notifications on or off for this device, send a test, choose per device what to hear about; clear (one or all), mute one thing, pause everything |
| **Audit** | Every action above: who, what, when, outcome | Read only |

> hdctl is built for one specific home lab, and its config (hostnames, IPs,
> repositories) is that lab's. It's published as a working reference for this
> kind of setup rather than a turnkey product, but it's structured so you can
> fork it and point it at your own systems.

## Design principles

- **Data comes from each system's own API, live.** The Proxmox page asks each
  Proxmox host, the UniFi page asks the gateway, the Argo page asks Argo CD.
  Never an exporter or another tool's copy of the data. Prometheus is the
  source only for what it is the system of record for: alerts and metrics.
- **Nothing shown is stale.** If a source fails, that section shows its error
  and no data; there is no fallback to a cached copy. The one cache (GitHub
  responses in KV) is used only when GitHub answers `304 Not Modified` to its
  ETag, i.e. when GitHub has just confirmed it's current.
- **Every target is pinned.** Each LAN endpoint is its own Workers VPC Service
  locked to one `host:port`, so even a compromised Worker can reach those
  endpoints and nothing else. Off-cluster targets are pinned by IP and don't
  depend on internal DNS.
- **TLS is always verified.** Every HTTPS hop uses `verify_full`. A device with
  only a self-signed certificate gets one Workers VPC trusts (e.g. Cloudflare
  Origin CA) instead of turning verification off.
- **Actions are narrow and audited.** Each integration exposes a small set of
  validated operations (no deletes, no config changes, no prune), and every
  action is written to the audit log before it runs and finished after.

## Architecture

```mermaid
flowchart LR
  you(["Browser / phone"])

  subgraph cf["Cloudflare"]
    access["Access<br/>owner only"]
    subgraph worker["Worker"]
      api["Hono API<br/>JWT check · CSRF guard"]
      assets["React SPA<br/>static assets"]
      cron["Cron every 2 min<br/>health checks · notifications"]
    end
    d1[("D1<br/>check history · audit log<br/>devices · incidents")]
    kv[("KV<br/>ETag-validated GitHub copies")]
    vpc["Workers VPC<br/>one pinned service per target"]
  end

  gh["api.github.com"]
  wp["Web Push services<br/>Apple · Google · Mozilla"]

  subgraph lab["Home lab (LAN)"]
    cfd["cloudflared<br/>(in k3s)"]
    capps["In-cluster apps<br/>Argo CD · Prometheus · …"]
    hosts["Proxmox · Vault · UniFi gateway<br/>NAS · backup servers · …"]
  end

  you -->|HTTPS| access --> api
  api --> assets
  api <--> d1
  cron --> d1
  api <-.-> kv
  api --> vpc
  cron --> vpc
  vpc -. outbound-only tunnel .-> cfd
  cfd -->|by IP, TLS verify_full| hosts
  cfd --> capps
  api --> gh
  cron -->|VAPID-signed, end-to-end encrypted| wp
  wp -. notification .-> you
```

- **One Worker, not Pages plus a Worker.** The SPA is served as Workers static
  assets with `run_worker_first = true`, so every request, assets included,
  goes through the Worker's own Access JWT check. `workers.dev` and preview
  URLs are off, so the custom domain behind Access is the only way in.
- **D1 holds only what no backend can give back:** health-check history, the
  audit log, and the notification record (devices, and what was pushed).
- **What depends on the cluster:** the tunnel's connector runs in k3s. If the
  cluster is down, hdctl still loads and shows everything as down. A second
  connector on a non-cluster host would keep Proxmox control during an outage.
- **Cost:** it fits comfortably within the Workers Paid plan's included usage.
  Workers bill CPU time, not wall time, so slow backends cost nothing.

## Push notifications

Every two minutes, right after it probes every endpoint, the cron asks each
feed what is wrong, each from its own system of record:

| Feed | Source | Pushed when |
|---|---|---|
| Endpoints | hdctl's own probes (the cron's) | Down (critical) or degraded (warning) for **two checks in a row**. Every member of a group of three or more down at once is one notification ("Cluster apps: all 11 down"); 80% of everything down at once is one "hdctl can't reach the lab" |
| Alerts | Alertmanager's own API | A firing alert, at once (its rule's `for:` already waited). Severity from its label |
| Argo CD | Argo CD's API | An app Degraded or Missing for two checks, or whose last sync Failed |
| Workflows | GitHub's and Gitea's APIs, every 10 minutes | The latest finished run of a workflow on the repository's default branch failed: with gitops, main isn't deploying. Covers runs nobody gets an email for, like Renovate's auto-merges |
| Uptime Kuma | Kuma's own API, through the same connection the Uptime page uses (opened briefly when no tab holds one) | A monitor down, at once (Kuma has already retried); a TLS certificate invalid or within 14 days of expiring (critical within 3). Group monitors and paused ones aren't reported |
| Proxmox guests | Each Proxmox host's API | A VM or container set to start at boot that isn't running, for two checks. One that isn't set to start at boot is off on purpose |
| Backups | Each Proxmox host's task list, every 10 minutes | A node's latest backup (vzdump) run failed; warnings count as success. Needs Sys.Audit on the node, without which the list quietly hides other users' tasks: that's reported as the feed's error, not read as "no failures" |
| Network | The UDM's own API | An adopted gateway or switch (critical) or access point (warning) offline for two checks; the WAN or internet subsystem in warning or error |
| DNS | Each Pi-hole's own API, every 10 minutes | Blocking switched off across two reads (ten to twenty minutes: longer than a "disable for 5 minutes") |

What each device hears about is its own choice (feeds, minimum severity,
recoveries), set on the Notifications page's Settings tab. By default a
device is pushed **outages only**: critical, meaning something is down or
unreachable (an endpoint, a Kuma monitor, a Proxmox guest that should be
running, the gateway or a switch, the WAN or internet, an invalid
certificate, a critical alert). Warnings are still recorded, listed and
counted by the "is anything broken" light; a device can take them too.

**At a glance.** The same incidents answer "is anything broken?" on every
page: a pill in the top bar says **All clear**, **3 problems** (coloured by
the worst) or **Unknown**, with a bell counting what's new; a tap opens a
panel to clear alerts (one, or all) from wherever you are. Once everything is
cleared but not yet fixed, it stays coloured, calmer: **2 still broken**. The Status
page leads with the same verdict and lists what's broken, and the browser tab
reads "(3) hdctl". "All clear" is only said when it's known: a feed that
couldn't be read, or hasn't been evaluated for two of its intervals, makes it
"Can't see Alertmanager" instead.

- **One notification per thing, replaced, not stacked.** Each push carries a
  tag per thing (`hdctl:target:harbor`), so its recovery ("Resolved: Harbor,
  back up after 12 min") replaces the alarm on the lock screen, silently. A
  rise in severity (degraded → down) is pushed again, unless cleared.
  Recoveries go only for alarms that actually went out.
- **Recoveries don't pile up.** Opening hdctl clears every "Resolved"
  notification from that device (the page shows them), and any new push
  clears the ones over ten minutes old. A push can't remove a notification
  without showing one, so they can't vanish entirely on their own.
- **Stale news doesn't arrive late.** Each push also carries a Web Push
  `Topic`, so a message still queued for an offline phone is replaced by the
  next one about the same thing, and its time is when it happened, not when
  it arrived. Urgency follows severity, so critical wakes a phone in battery
  saver.
- **AI triage, cheap and bounded.** When something new opens, the cron
  gathers facts from each system's own API (this alert's history this week
  and whether it cleared by itself, what else is wrong, Kubernetes node
  memory/CPU/disk and pressure from Prometheus, pods OOM-killed or restarting,
  Proxmox host load) and asks Workers AI (Gemma 4 26B, then Llama 3.1 8B)
  for the likely cause and the first thing to check. That shows on the push
  and on the incident. Alerts that opened together with one likely cause
  arrive as **one push** with Clear all. A warning arrives **quietly** (no
  sound or vibration) only when the model *and* its own history call it
  noise; critical never does, and each device can turn quiet delivery off.
  The model never opens, resolves or hides anything, and when it's down,
  slow (20 s budget) or over its cap the alert goes out as before. One call
  per cron run that opened something, at most 50 a day: about 70 neurons
  each, so at most ~3,500 of the account's 10,000 free daily neurons. The
  Settings tab shows today's count.
- **Clear, mute, pause.** **Clear** (the API's "acknowledge") is the one
  button for "I've seen it": from the notification itself (desktop and
  Android; iOS opens the page), the bell's panel, or **Clear all**. It stops
  reminders and escalations, drops it from the badge, and takes it off your
  other devices the next time they open hdctl. It stays listed as still
  broken until it's fixed; if it recovers and breaks again, that's a new
  alert. Muting holds every push about one thing for an hour, even a new
  one; pausing, about everything. Both are still recorded.
- **Exactly once.** Every transition (opened, escalated, resolved) is claimed
  by the one statement that makes it, so overlapping cron runs push once.
  A push service that answers 5xx or 429 is retried on later runs, while
  what it says is still true; one that says the subscription is gone (404/410)
  gets the device forgotten.
- **Not hearing is not good news.** A feed that can't be read opens and
  resolves nothing, and the page says which feed failed and since when. So
  does part of one (one Proxmox host, one Pi-hole): what it covers is held
  as it was while the rest is still evaluated.
- **What it can't tell you:** hdctl, Cloudflare or Access being down. Nothing
  inside hdctl runs then; watch hdctl from outside it (an Uptime Kuma monitor
  on hdctl, with Kuma's own notifications).
- **End-to-end encrypted.** Push services (Apple, Google, Mozilla, Microsoft)
  only relay ciphertext (RFC 8291), and a subscription is only accepted at one
  of them, so a device can't make the Worker call anything else.
- **The service worker caches nothing.** It has no fetch handler: it shows
  pushes and handles taps, and every page load still goes to the Worker.
- **iPhone and iPad:** push reaches the Home Screen app only (Share → Add to
  Home Screen, then turn notifications on from there). The app icon shows
  the number of open incidents.

## Security

| Layer | What it does |
|---|---|
| Cloudflare Access | Owner-only policy with 24 h sessions |
| Worker verifies the JWT itself | RS256 against Access's JWKS, plus `aud`, `iss`, expiry and an email allowlist, on every request including assets |
| CSRF | State-changing calls need an `X-Hdctl` header and a same-origin `Origin` |
| Pinned VPC Services | One `host:port` per target, no VPC Network binding, TLS `verify_full` |
| Narrow actions | Argo: sync without prune, via an account limited to get + sync. Proxmox: start / shutdown / reboot only. GitHub: allowlisted repos, `workflow_dispatch` only, inputs checked against the workflow's definition. UniFi: restart, locate, PoE cycle, Wi-Fi reconnect and speed test only, each checked against what the gateway reports first |
| Audit | Every action recorded before it runs |
| Push | VAPID-signed (RFC 8292) and encrypted per device (RFC 8291); subscriptions accepted only at known push services; acknowledge and mute from a notification go through the same Access and CSRF checks as the page |
| Secrets | Kept in Vault and synced to Worker secrets at deploy; never in git. The push notification keypair is generated by the first deploy, straight into a Worker secret, and never printed |
| Headers | CSP `default-src 'self'`, `frame-ancestors 'none'`, `nosniff`, `no-referrer` |

## Repository layout

```
infra/
  targets.json        every LAN endpoint + its VPC Service (source of truth)
  vpc-sync.mjs        creates missing VPC Services, regenerates wrangler bindings
worker/
  wrangler.toml       Worker config: domain, assets, cron, D1, KV, VPC bindings
  migrations/         D1 schema
  src/
    index.ts          routes, Access check, CSRF guard, cron entry
    auth.ts           Access JWT verification
    health.ts         live probes, classification, recorded history
    cache.ts          KV cache that only serves origin-confirmed (304) copies
    audit.ts          audited() wrapper + audit log reads
    integrations/     argo · proxmox · unifi · kuma · github · gitea · prometheus
    notify/           push notifications: sources · incidents · deliver · webpush · devices
  test/               vitest against fake upstreams
client/
  src/pages/          Status · Metrics · Argo · Proxmox · UniFi · Uptime · Actions · Pull requests · Notifications · Audit
  src/sw.ts           the service worker: shows pushes, handles taps, caches nothing
  test/               vitest + jsdom
```

## Running your own

To adapt hdctl to another lab:

1. **Targets.** Replace `infra/targets.json` with your own endpoints (address,
   TLS hostname, health check). With a Cloudflare token that has Connectivity
   Directory Admin, `npm run vpc:sync` creates a Workers VPC Service for each
   and regenerates the bindings in `worker/wrangler.toml`. `npm run vpc:check`
   (run in CI) fails if the two disagree.
2. **Worker config.** In `worker/wrangler.toml`, set your domain, your Access
   application's AUD (`CF_ACCESS_AUD`), team domain (`CF_ACCESS_TEAM_DOMAIN`) and `ALLOWED_EMAILS`, and
   the GitHub account in `GITHUB_OWNER` (the Actions page shows all of its repositories).
3. **Secrets.** Each integration reads its own credential:
   `ARGOCD_TOKEN`, `PVE_TOKENS` (JSON map of host to Proxmox API token),
   `GITHUB_TOKEN`, `GITEA_TOKEN`, `UNIFI_API_KEY`, `KUMA_TOKEN` (an Uptime Kuma login token),
   `PIHOLE_PASSWORDS` (JSON map of Pi-hole target id to a Pi-hole app password, which logs in without TOTP;
   the deploy reads them from Vault `kv/github/hdctl/pihole`, a copy of `kv/kubernetes/pihole-proxy/pihole-exporter` with the same keys,
   so changing a Pi-hole app password means updating both entries). A page whose
   secret is missing says "Not set up yet" rather than failing. The one secret not in Vault is push
   notifications' `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`: the first deploy generates the pair and sets it
   on the Worker (`worker/scripts/ensure-vapid-keys.mjs`), and every later deploy leaves it alone, since every
   device's subscription is bound to that public key.
4. **Deploy** with `wrangler deploy`, after creating the D1 database and KV
   namespace and applying migrations. `.github/workflows/deploy.yml` shows how
   this repo does it from CI, with secrets pulled from Vault.

## Local development

```bash
npm install
npm run build                       # client → client/dist (the Worker serves it)
npm run db:migrate:local -w worker  # local D1
```

Put dev secrets in `worker/.dev.vars` (git-ignored):

```dotenv
DEV_MODE=true
PVE_TOKENS='{"pve":"USER@REALM!TOKENID=SECRET"}'
GITHUB_TOKEN=…
ARGOCD_TOKEN=…
UNIFI_API_KEY=…
KUMA_TOKEN=…
GITEA_TOKEN=…
PIHOLE_PASSWORDS='{"dns7":"<app password>"}'
VAPID_PUBLIC_KEY=…
VAPID_PRIVATE_KEY=…
```

Then run with a Cloudflare token that can bind VPC Services (the bindings are
`remote = true`, so local dev reaches the real LAN through the tunnel):

```bash
CLOUDFLARE_API_TOKEN=… npm run dev -w worker   # http://localhost:8787
npm run dev:client                             # optional: Vite hot reload on :5173
```

`DEV_MODE` skips the Access check only for requests to `localhost`, so it does
nothing in production even if set.

## Tests

```bash
npm test            # worker and client, no network or credentials
npm run typecheck
```

The worker tests run the real Worker in-process against SQLite with the real
migrations, with a fake upstream per target that records every call. They pin
down that nothing is served without a valid Access token, that state-changing
calls without the CSRF header are refused before anything is sent, that every
page reads its source live and shows an error rather than old data when it
fails, that the KV cache answers only after GitHub's 304, and that every
action is validated, narrow and audited. The notification tests decrypt
every push the way the device would, with an independent implementation of
the receiving side, so they assert what a phone would actually show. The
client tests cover polling (a
failed refresh clears the data, stale data is withheld, polling pauses after
15 minutes without input and resumes with a fresh load) and reloading after a
deploy.

[workers-vpc]: https://developers.cloudflare.com/workers-vpc/
