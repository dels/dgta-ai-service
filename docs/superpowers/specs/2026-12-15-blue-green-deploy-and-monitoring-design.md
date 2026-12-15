# Blue-green deployment and monitoring — design

## Context

This project has no Dockerfiles, no production compose file, and no deploy scripts yet —
`compose.yaml` is dev-only (Postgres + Mailpit). Production will serve roughly 2000 DGTA members
on a regular basis, with an expectation of continuous availability. Two sibling projects
(`dominik-elsbroek.de`, `intern.logenhelfer.de`) already run a mature blue-green deploy mechanism
in production; this design reuses their proven patterns and fixes the specific failure modes their
own code comments document, while adding what neither of them needed: SSE-stream draining on
cutover, and a monitoring stack.

**Explicit, stated goal from the brief**: past incidents involved containers not being updated
properly (silently stale/stuck deploys). The design below treats "detect and alert on a stale or
stuck deployment" as a first-class requirement, not an afterthought.

## Decisions already made (with the user)

- **Hosting topology**: single host for the app (Postgres, api, web, edge, backup all on one
  box). This gives zero-downtime *deploys*, not 100% *availability* — host loss, a Docker daemon
  crash, disk-full, or Postgres going down are still outages. Out of scope for this round;
  mitigated with backups + a documented restore drill + fast alerting, not multi-host HA.
- **Build pipeline**: images are built on the production host itself by `bin/deploy-to`/
  `bin/remote-deploy`, matching both sibling projects. No registry, no CI build credentials.
- **Monitoring scope**: watches dgta-ai-service only, for now. Structured so another project's
  scrape targets could be added later without a redesign, but not built for that today.
- **TLS / host nginx**: dgta-ai-service deploys onto an **existing** shared host that already
  terminates TLS for a sibling project. We reuse that host nginx and its certificate issuance; our
  compose only publishes `edge` on a new `127.0.0.1:<port>`, and we provide a reference nginx
  snippet (never applied by any script — host nginx edits stay a manual, human step, per this
  org's existing convention).
- **Monitoring host**: a *separate* host from the app host (per the brief: "another monitoring
  host"). Reachability from the monitoring host to the app host's exporters goes over a WireGuard
  tunnel, reusing intern.logenhelfer.de's already-documented pattern
  (`docs/wireguard-tunnel-setup.md`) rather than inventing a new mechanism.

## Phasing

Four sub-projects, built in this order — each phase's implementation plan is written and executed
separately via `writing-plans`/`executing-plans`:

0. **Containerize** `apps/api` and `apps/web`.
1. **App readiness changes**: `trust proxy`, revision exposure, graceful shutdown + SSE drain,
   `env.ts` fail-fast.
2. **Blue-green deploy mechanism**: production compose, `bin/deploy-to`, `bin/remote-deploy`, host
   nginx reference.
3. **Monitoring host**: Prometheus/Alertmanager/Grafana/blackbox on a separate host, exporters on
   the app host, alerting rules targeting the "stale container" failure mode.

Phases are strictly ordered: 1 needs 0's images to run against; 2 needs 1's revision/drain
endpoints to exist; 3 needs 2's real containers and revision metric to have something to scrape
and alert on.

---

## Phase 0 — Containerization

- **`apps/api/Dockerfile`**: multi-stage build. Builder stage installs via pnpm, builds
  `packages/shared` then `apps/api` (per the README, `@dgta/shared`'s built `dist/` is what both
  apps import, not its source). Runtime stage: `node:<pin the exact current LTS minor/patch
  matching .nvmrc's 26.15.0>-alpine`, non-root (`node` user, already present in the base image),
  no disk writes at runtime (uploads are in-memory — confirm this holds for `apps/api` the same way
  it does for logenhelfer's api before setting `read_only: true` + no extra tmpfs beyond `/tmp` in
  compose). `GIT_HASH` build arg threaded through to the revision field added in Phase 1.
- **`apps/web/Dockerfile`**: builder stage runs `apps/web`'s own `build` script (`tsc -b && vite
  build`). Runtime stage: `nginxinc/nginx-unprivileged:<pinned exact tag>-alpine`, serving the
  built SPA and reverse-proxying `/api/*` to the `api` compose service by name (overridable via
  `API_UPSTREAM_HOST`, exactly like dominik-elsbroek.de's `app` container, for blue-green slot
  addressing in Phase 2). `GIT_HASH` build arg baked into `apps/web/public/version.json` at build
  time (new file, not currently present).
- Both Dockerfiles get a matching `.dockerignore` (exclude `node_modules`, `dist`, test artifacts,
  `.env*`).
- Both images are exercised by `docker compose config -q` and a build-only smoke test added to
  `bin/test-gate` (or a new `bin/test-containers` script, TBD at plan time) — building successfully
  is necessary but not sufficient; Phase 1/2 add the real health-check-driven verification.

## Phase 1 — App readiness changes

These are prerequisites for the deploy mechanism's correctness and safety, not nice-to-haves.

**Revised after implementation** (2026-12-15): two of the four items originally planned here
turned out to already exist, verified by reading the real code rather than assumed from the
sibling projects' needs:
- **Graceful shutdown + SSE drain already exists.** `apps/api/src/lib/gracefulShutdown.ts` +
  `modules/conversations/streamService.ts`'s `GenerationRegistry.abortAll()`/`waitForIdle()` (Fix 4
  of the final whole-branch review, `docs/decisions.md`) already abort every in-flight generation
  and wait (bounded by a 10s timeout) for that abort to settle to the database before the process
  exits on `SIGTERM`/`SIGINT`. This is a deliberate **abort-and-settle** design, not a
  "let-it-finish" drain: an in-flight generation is cancelled immediately (the member sees
  `message.cancelled`) rather than allowed to complete naturally — already documented as an
  accepted trade-off in `docs/follow-ups.md`'s "Operational consequence of Fix 4" entry. Phase 2's
  blue-green script does **not** need to poll an active-stream count before signaling the old
  slot — it only needs `stop_grace_period` (compose) set comfortably above the existing 10s
  `SHUTDOWN_TIMEOUT_MS`, so Docker's own SIGKILL fallback is never the normal path.
- **`env.ts` fail-fast already exists** (a `Zod` schema that throws `EnvValidationError` on any
  missing/invalid field, plus production-only cross-field refinements). No new work needed beyond
  adding the two new fields below through the same mechanism.

What actually remained, and was implemented directly (see
`docs/superpowers/plans/2026-12-15-phase-1-app-readiness.md`):

### `trust proxy` — IMPLEMENTED

`apps/api/src/config/env.ts` gained `TRUSTED_PROXY_HOPS` (coerced number, default `0`, required
`>=1` in production), fed into `app.set('trust proxy', env.trustedProxyHops)` in `app.ts`. Verified
**empirically**, not assumed, against Express's real `trust proxy` semantics (a throwaway Express
server + raw `X-Forwarded-For` header, see the git history around 2026-12-15 for the exact
commands): the value is the **total** number of reverse-proxy hops between the true client and
Express — the direct TCP peer (here, `web`'s nginx) counts as the nearest trusted hop
automatically, so it is hop-count, not hop-count-minus-one. This project's real chain (client →
host nginx → `edge` → `web`'s nginx → Express) is **3** hops, confirmed via
`apps/api/src/modules/auth/routes.test.ts`'s `"honors TRUSTED_PROXY_HOPS..."` test, which
simulates the exact header shape that chain produces and asserts the correctly-resolved client IP
gets its own independent rate-limit bucket. This guarantee holds **only if** the outermost
(public-facing) host nginx hop resets `X-Forwarded-For` to just its own `$remote_addr` rather than
appending to whatever the client sent — Phase 2's host-nginx-reference file must get this right
(a client who pre-pads the header with forged entries can otherwise end up as the "trusted" client
IP if the perimeter hop doesn't discard their input first).

### Revision exposure — IMPLEMENTED

- `apps/web/public/version.json` (build-time generated, `{"hash": "<GIT_HASH>"}`) was done as part
  of Phase 0's `apps/web/Dockerfile`.
- `apps/api/src/modules/health/routes.ts`'s `/health/live` **and** `/health/ready` responses both
  gained a `revision` field (`env.gitHash`, itself sourced from the `GIT_HASH` env var — now a
  field in `env.ts`, defaulting to `"unknown"` outside a real container build).
- Both are what `bin/remote-deploy` polls in Phase 2 to confirm a newly-started slot is running the
  exact deployed commit before cutover, and what Prometheus scrapes in Phase 3 as
  `build_info{revision="..."}`.

### Graceful shutdown + SSE drain — ALREADY EXISTED, NO NEW WORK

Found while implementing this phase (not assumed from the sibling projects' needs, since neither
has long-lived streaming responses): `apps/api/src/lib/gracefulShutdown.ts` +
`modules/conversations/streamService.ts`'s `GenerationRegistry.abortAll()`/`waitForIdle()` (Fix 4
of the final whole-branch review, `docs/decisions.md`) already handle this. On `SIGTERM`/`SIGINT`,
every in-flight generation is **aborted immediately** (not allowed to finish naturally — the
member sees `message.cancelled`) and the shutdown sequence awaits that abort settling to the
database, bounded by a 10s timeout (`SHUTDOWN_TIMEOUT_MS`), before the process exits. This is a
deliberate, already-documented trade-off (`docs/follow-ups.md`'s "Operational consequence of Fix
4"), not a gap. **Consequence for Phase 2**: the blue-green script does not need to poll an
active-stream count before signaling the old slot — it only needs to send `SIGTERM` and set
compose's `stop_grace_period` comfortably above 10s (e.g. 15s), so Docker's own SIGKILL fallback
is never the normal path.

### `env.ts` fail-fast — ALREADY EXISTED, NO NEW WORK

`apps/api`'s env validation (a Zod schema in `env.ts`) already throws `EnvValidationError` on any
missing/invalid required config at process start, with production-only cross-field refinements.
Confirmed by reading the file, not assumed. The two new fields this phase added
(`TRUSTED_PROXY_HOPS`, `GIT_HASH`) go through this exact same mechanism.

## Phase 2 — Blue-green deploy mechanism — IMPLEMENTED AND VERIFIED END-TO-END

See `docs/superpowers/plans/2026-12-15-phase-2-blue-green-deploy.md`'s "What is verified vs. not"
and "How this got verified" sections for the full account: `bin/deploy-remote.test.sh`'s full
four-scenario suite ran for real against local Docker (first deploy, a cutover under live load
measuring **113 requests with 0 non-2xx/3xx responses**, a forced health-check failure's clean
rollback, and a config-drift refusal) and all four passed. The first attempt to run this was
blocked by Claude Code's permission classifier; the agent stopped rather than work around it and
reported the gap to the user, who then granted permission for a real run. That run caught one real
bug — in the test harness itself (a race condition), not in `bin/deploy-remote` — which was fixed
before the passing run above. `bin/deploy`'s SSH half remains unverified (no real remote host was
available). Named `bin/deploy`/`bin/deploy-remote`, shorter than this doc's original
`bin/deploy-to`/`bin/remote-deploy` naming, per user feedback.

Modeled on `dominik-elsbroek.de`'s `bin/deploy-to`/`bin/remote-deploy` split (cleaner separation of
"local orchestration" vs. "runs on the host"), with the one-time pre-blue-green transition branch
omitted entirely (this is a greenfield deploy, there is no pre-existing bare container to migrate
from), and every failure-mode fix `intern.logenhelfer.de`'s code comments document folded in from
the start rather than rediscovered the hard way:

- A config var present in `.env.<env>` but missing from compose's `environment:` block never
  reaches the container — audited explicitly at plan time, one line per required var.
- Bind-mount nginx templates as a **directory**, never a single file (inode-pinning after a `git
  pull`'s unlink+create).
- Edge's `ACTIVE_UPSTREAM` is read from a persistent, bind-mounted/volume-backed state source on
  every container start (not just baked into the image/entrypoint env), so a plain restart/reboot
  can't revert to a stale or literal placeholder slot.
- Container names for `api`/`web`/`edge` are **required** config, never defaulted — two
  environments or two projects sharing a host must never be able to collide.
- A `flock`-based (or `mkdir`-based, matching dominik-elsbroek.de's portable fallback) deploy lock
  prevents two concurrent `bin/remote-deploy` runs on the same environment from interleaving.
- `.env.<env>` is re-asserted (re-pushed/re-written) immediately before every step that reads it
  (build, migrate, run), not just once at the start of the script — closing the window where a
  concurrent unrelated deploy's own unprotected push could clobber it mid-run.

### `compose.production.yaml`

Services: `api`, `web`, `edge`, `postgres`, `backup`. Every service: `security_opt:
no-new-privileges:true`, `cap_drop: [ALL]` (`+cap_add` only for postgres's specific needs),
`read_only: true` + scoped `tmpfs` where a service needs to write, explicit `deploy.resources`
limits (cpus/memory/pids), healthchecks, JSON-file log rotation (`max-size`/`max-file`) — matching
both siblings' hardening line for line where applicable. `edge` is the **sole** service publishing
a host port, bound to `127.0.0.1:<port>` (host nginx on the same host proxies to it). The
`edge-conf-d` named volume is the sole durable record of which slot (`-blue`/`-green`) is active —
written only by `bin/remote-deploy`'s own `docker exec` + `envsubst` + `nginx -s reload`, never by
the image's own entrypoint-driven template rendering.

### `bin/deploy-to <env> [branch] [--omit-tests] [--auto-push] [--remote]`

Runs locally. Validates a clean working tree, pushes unpushed commits (prompting unless
`--auto-push`), runs `bin/test-gate` **locally (or expects it to already have run in CI)** —
deliberately *not* offering a `--remote` mode that runs the full test suite (including Playwright)
on the production host itself, unlike both siblings: with 2000 concurrent members, the prod host's
CPU/memory should never be shared with a test run. Pushes the finalized `.env.<env>` to the host,
then hands off over SSH to `bin/remote-deploy`.

### `bin/remote-deploy`

Runs on the host, invoked by `bin/deploy-to` after checkout:

1. Acquire the deploy lock.
2. Discover the active slot (or "first deploy ever" with no prior slot).
3. Build `api`/`web` images for the target commit.
4. Run `prisma migrate deploy` **before** starting the inactive slot (expand/contract only — the
   currently-active old slot must tolerate the new schema for the entire pre-cutover window; never
   a destructive migration in the same deploy as the code that stops needing the old column/table).
5. Start the inactive slot (`api-<slot>`, `web-<slot>`), no published port, `docker exec`-only
   health checks.
6. Verify the inactive slot reports the exact expected `GIT_HASH` via `/health/ready`'s `revision`
   field (api) and `version.json` (web) — refuse cutover on any mismatch or timeout.
7. Atomic cutover: `envsubst` + `nginx -s reload` on `edge`, pointing at the new slot.
8. Verify live traffic through `edge` itself reports the same revision (closes the loop — proves
   the whole path, not just the slot in isolation).
9. **Drain the old slot**: poll its active-SSE-stream count until zero or a bounded timeout, *then*
   send `SIGTERM`, relying on Phase 1's graceful shutdown.
10. Tag the now-retired images `:previous` (last-resort rollback material), prune old dangling
    images.

Full rollback trap on any failure before step 10 commits: a failure after step 7 warm-reverts edge
back to the previous upstream (old slot is still running, untouched, since retirement is now at the
very end, after draining); a failure before step 7 just tears down the half-built inactive slot,
since nothing live was ever touched.

### Host nginx (reference only)

`infra/host-nginx-reference/dgta.location.conf.example` — never read or applied by any script.
Includes the exact `X-Forwarded-For`/`X-Real-IP`/`X-Forwarded-Proto`/`Host` header set that Phase
1's `trust proxy` hop count assumes (dropping or adding a header here without updating that count
breaks rate limiting), `client_max_body_size` matched to this app's own upload limit, and styled
error pages for "edge itself is unreachable" (the one failure mode this app's own nginx can't
cover). Applied by hand on the existing shared host, per that host's existing convention of never
automating host nginx edits.

## Phase 3 — Monitoring host — IMPLEMENTED, VERIFIED EXCEPT THE REAL CROSS-HOST TUNNEL

See `docs/superpowers/plans/2026-12-15-phase-3-monitoring.md`'s "What is verified vs. not" for the
full account: the entire scrape → alert-rule-evaluation → Alertmanager → Grafana pipeline was run
for real against real Docker and confirmed working, catching real bugs along the way (two wrong
image version pins — `prom-client` is deprecated, `cadvisor:v0.61.1` doesn't exist — and a Grafana
volume-mount conflict). Not verified: cAdvisor's container-`name` label (macOS Docker Desktop
sandbox limitation, not expected to recur on the real Linux deployment target, but not directly
observed either) and the real cross-host WireGuard tunnel itself (no second host available).

A separate host from the app host, per the brief. Connectivity from the monitoring host to the app
host's exporters goes over a WireGuard tunnel, reusing
`intern.logenhelfer.de/docs/wireguard-tunnel-setup.md`'s already-documented, already-working
pattern rather than inventing a new one — manual setup, not automated by any script, consistent
with that org's existing convention for cross-host infrastructure changes.

### On the monitoring host (`infra/monitoring/compose.yaml`)

- **Prometheus**: scrape configs and recording rules committed to the repo (`prometheus.yml` +
  `rules/*.yml`), not hand-edited on the host. Scrapes only over the tunnel's private subnet.
- **Alertmanager**: routes to a receiver that is **required configuration** (email/webhook URL),
  provided via `bin/init-env`-style prompting or a `.env` var with no default — never a silently
  inert or insecure default receiver, per this project's "never replace a missing security decision
  with an insecure default" rule.
- **Grafana**: datasources and dashboards provisioned from committed JSON/YAML files, not clicked
  together by hand. Admin password is required config, generated by `bin/init-env` the same way
  `POSTGRES_PASSWORD`/`JWT_SECRET`-equivalents are on the sibling projects.
- **blackbox-exporter**: synthetic external HTTP probe of the public URL itself — independent of
  anything running on the app host, so it catches "host nginx is down," DNS, or certificate
  expiry, none of which an app-host-only exporter could ever see.

### On the app host (added to `compose.production.yaml`, likely via a `COMPOSE_EXTRA_FILES`-style
optional layered file, matching the mechanism `intern.logenhelfer.de` already uses for per-
environment optional services)

- `node_exporter` — host-level CPU/memory/disk. Directly targets the stated "containers not
  updated properly" history by catching slow host degradation (disk filling up, memory pressure)
  before it causes an outage.
- `cadvisor` — per-container resource usage *and restart counts* — this is what catches a
  container silently crash-looping, or an image that's weeks old and never got rebuilt.
- `postgres_exporter`.
- The api's own `/metrics` (`prom-client`), exposing `build_info{revision="<hash>"}` plus
  request/latency histograms and the active-SSE-stream gauge Phase 2's drain step already needs
  internally.
- All exporters bound to the tunnel's private interface only — never a publicly reachable port.

### Alerting rules (the direct answer to "containers not updated properly")

- `build_info`'s `revision` label differs from the last-recorded successful-deploy SHA for longer
  than N minutes after a deploy was triggered → likely stuck/failed deploy.
- Any container's image age exceeds a threshold while still running → deploys have silently
  stopped happening.
- A `-blue`/`-green` slot container is running outside of any active deploy window → a stuck old
  slot that failed to retire.
- Backup freshness check (porting `dominik-elsbroek.de`'s `find -mmin`-based healthcheck as a
  scraped metric, not just a Docker-internal healthcheck, so it pages instead of silently sitting
  unhealthy).
- Blackbox probe failure (site unreachable from the outside, independent of the app host's own
  view of itself).

### Test/CI gates added by this phase

- `promtool check config` / `promtool check rules` for every Prometheus config/rules file.
- `amtool check-config` for Alertmanager's config.
- `docker compose config -q` for both the production compose file and the monitoring compose file
  (catches interpolation/schema errors before a real deploy attempt).
- Scripted tests of `bin/remote-deploy`'s cutover/rollback logic against real (test-tagged) Docker
  containers, mirroring `dominik-elsbroek.de`'s `bin/remote-deploy.test.sh` approach — including a
  test that forces a slot health-check failure and asserts the rollback trap fires and the old
  slot is left serving.

## Explicitly out of scope / deferred

- Multi-host app HA (load-balanced app hosts, replicated/managed Postgres) — single host, revisit
  if this becomes a real requirement later.
- CI-built, registry-pushed images — building on the host matches both sibling projects and avoids
  a new registry/credentials surface.
- A shared monitoring host covering the sibling projects too — scoped to dgta-ai-service only for
  now; the Prometheus scrape-config layout should make adding another project's targets later a
  config change, not a redesign, but that is not built out in this round.
- Resolving the pre-existing `GenerationRegistry` multi-instance limitation
  (`docs/follow-ups.md`) — unaffected by this design (blue-green never runs two *active* slots
  simultaneously), left as already-tracked future work.
