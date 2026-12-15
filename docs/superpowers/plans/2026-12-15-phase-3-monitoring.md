# Phase 3 — Monitoring Host Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Status: implemented, and the full scrape→alert-rule→Alertmanager→Grafana pipeline was verified
> end-to-end against real Docker** (Prometheus v3.17.0, Alertmanager v0.35.1, Grafana 13.4.0,
> cAdvisor v0.55.1, node_exporter v1.13.1 — every version pin confirmed against the real
> registries, not assumed, after one version from initial research turned out not to exist). See
> "What is verified vs. not" below for exactly what that covers and the one real gap (cAdvisor's
> container-`name` label) that could not be checked in this sandbox.

**Goal:** A Prometheus/Alertmanager/Grafana/blackbox-exporter stack on a separate host, reached
over a WireGuard tunnel from the app host, giving this project continuous visibility into exactly
the failure mode it has a documented history of ("containers not updated properly").

**Architecture:** `infra/monitoring/compose.yaml` is a standalone, non-blue-green compose stack
(started once, recreated only on its own config changes — never touched by `bin/deploy-remote`).
`compose.monitoring-agents.yaml` is an optional layer on top of `compose.production.yaml`
(app-host exporters), enabled per-environment via `.env.<env>`'s `COMPOSE_EXTRA_FILES`.

**Tech Stack:** Prometheus, Alertmanager, Grafana, blackbox-exporter, node_exporter, cAdvisor,
postgres_exporter, `@prometheus-io/client` (api's own `/metrics`).

## Global Constraints

- Every exporter/metrics port binds to a private interface only (`METRICS_LISTEN_IP` /
  `MONITORING_LISTEN_IP`), never publicly — same posture as `/health/*` (Phase 1/2).
- No silently-inert security/operational defaults: `GRAFANA_ADMIN_PASSWORD` is `:?`-required;
  Alertmanager's receiver URL and Prometheus's app-host target are static placeholders requiring
  one deliberate manual edit, not a default that looks configured but isn't.
- Config validated with the REAL tools (`promtool`, `amtool`, `docker compose config`), not just
  visual review.

---

## What is verified vs. not

**Executed and confirmed working, with real Docker, during this session:**
- **Every image version pin** was checked against the real registry before use — this caught two
  real mistakes: the npm package `prom-client` is deprecated (renamed to `@prometheus-io/client`,
  confirmed via its own package metadata/README) and `gcr.io/cadvisor/cadvisor:v0.61.1` does not
  exist (the actual latest tag is `v0.55.1`, confirmed via the registry's own tag list). Every
  other version (Prometheus, Alertmanager, Grafana, blackbox-exporter, node_exporter,
  postgres-exporter) was independently confirmed to exist before being pinned.
- **api's `/metrics` endpoint**: `build_info{revision}`, `active_generations`, default Node.js
  process metrics, and per-ROUTE-PATTERN (never raw path) HTTP request duration — all confirmed via
  real unit tests AND confirmed reachable through the real container proxy chain
  (`bin/build-images` now asserts this permanently).
- **Full scrape pipeline**: a disposable test network with real api/web containers, a real
  node_exporter, and a real cAdvisor — Prometheus (pointed at these via a throwaway local config)
  reported all three targets `up`, and `build_info{revision="..."}` plus real host memory metrics
  were queryable from its TSDB.
- **All 8 alert rules**: loaded into that same real Prometheus and confirmed to evaluate without
  error (`health: "ok"` on every rule) against live scraped data — this is a stronger check than
  `promtool check rules`' static syntax check alone, since it proves the PromQL actually runs
  against the real metric/label schema these exporters produce.
- **Alertmanager**: Prometheus's `/api/v1/alertmanagers` confirmed it successfully discovered and
  connected to a real Alertmanager instance.
- **Grafana**: real container, loaded via the actual provisioning files — confirmed its Prometheus
  datasource was provisioned correctly (`/api/datasources`) and the dashboard
  (`infra/monitoring/grafana/provisioning/dashboards/json/dgta-ai-service.json`) was auto-loaded
  with all 8 panels intact (`/api/dashboards/uid/...`).
- **`bin/check-monitoring-config`**: validates `compose.yaml`, `prometheus.yml` + rules, and
  `alertmanager.yml` using the real tools, wired into `pnpm test:scripts`.
- Two real bugs were found and fixed via this testing, beyond the version mistakes:
  1. **Grafana's two nested volume mounts conflicted** — mounting
     `./grafana/dashboards:/etc/grafana/provisioning/dashboards/json` *underneath* the read-only
     `./grafana/provisioning:/etc/grafana/provisioning` mount failed outright (Docker can't create
     a mountpoint under a read-only parent). Fixed by moving the dashboard JSON inside the single
     `provisioning/` tree instead of using a second mount.
  2. **cAdvisor needs an explicit `docker.sock` mount**, not just the broader `/var/run` mount —
     confirmed via a real `docker run` failure ("Cannot connect to the Docker daemon") before this
     was added.

**Not verified (documented gap, not an oversight):**
- **cAdvisor's `name` label on real container metrics.** The `StuckBlueGreenSlot` and
  `ContainerImageStale` alert rules depend on cAdvisor exposing a `name` label matching container
  names like `*-api-blue`. This could NOT be confirmed in this sandbox: macOS Docker Desktop's
  containerd socket is not host-exposed at all (confirmed: no `containerd.sock` reachable from the
  host filesystem), which is what cAdvisor's Docker container factory needs to register on this
  platform specifically — a real Linux host (the actual deployment target) has both `docker.sock`
  and `containerd.sock` as real, directly mountable files, so this is believed to be a
  macOS-sandbox-only limitation, not a flaw in the mount configuration (which otherwise matches
  cAdvisor's own standard reference deployment) — **but this specific behavior was not actually
  observed working**, only reasoned about from cAdvisor's documented `--store_container_labels`
  behavior. Smoke-test these two specific alerts on the real monitoring host before trusting them:
  confirm `container_last_seen{name=~".*-api-(blue|green)"}` returns results with the expected
  slot-suffixed names.
- **The actual cross-host WireGuard tunnel.** No second real host was available to test against —
  `prometheus.yml`'s `<APP_HOST_TUNNEL_IP>` placeholder and the tunnel setup itself follow
  `intern.logenhelfer.de`'s already-proven pattern, but this project's own instance of it is
  untested.
- **Alert delivery to a real receiver** (Slack/PagerDuty/etc.) — `alertmanager.yml`'s structure was
  validated, but no real webhook was fired at during this session.

## Task 1: api's `/metrics` endpoint

Already covered in commit `2a036a7` (`apps/api/src/lib/metrics.ts`,
`apps/api/src/modules/metrics/routes.ts`, `apps/web/nginx.conf.template`'s new `/metrics`
location, `infra/edge/default.conf.template`'s dedicated metrics listener on port 9091). See that
commit's own message for the full breakdown — not repeated here.

## Task 2: `compose.monitoring-agents.yaml`

**Files:** Create `compose.monitoring-agents.yaml`.

- [x] `node-exporter` (host network, binds only to `METRICS_LISTEN_IP:9100`, textfile collector
  reading `./metrics-textfile` for `backup_last_success_timestamp_seconds`).
- [x] `cadvisor` (binds only to `METRICS_LISTEN_IP:8081`, explicit `docker.sock` mount — see "What
  is verified" above for why this is explicit, not left implicit).
- [x] `postgres-exporter` (binds only to `METRICS_LISTEN_IP:9187`, joins `dgta-net` to reach
  `postgres` by name).
- [x] Enabled per-environment via `.env.<env>`'s new, optional `COMPOSE_EXTRA_FILES` field — wired
  into `bin/deploy-remote`'s `dc()` helper.
- [x] `infra/backup.sh` writes `backup_last_success_timestamp_seconds.prom` (atomically, via
  temp-file + rename) after every successful backup; `compose.production.yaml`'s `backup` service
  gained a matching `./metrics-textfile` bind mount.
- [x] `docker compose config -q` passes with both files layered together.

## Task 3: `infra/monitoring/` (the monitoring host's own stack)

**Files:** `infra/monitoring/compose.yaml`, `prometheus/prometheus.yml`,
`prometheus/rules/dgta-ai-service.yml`, `alertmanager/alertmanager.yml`, `blackbox/blackbox.yml`,
`grafana/provisioning/**`, `.env.monitoring.example`.

- [x] Prometheus: scrapes api's `/metrics` (via edge's dedicated 9091 listener), node_exporter,
  cAdvisor, postgres_exporter (all over the WireGuard tunnel in a real deployment), plus a
  blackbox-exporter synthetic probe of the public URL — originated from the monitoring host
  itself, independent of anything on the app host.
- [x] 8 alert rules across 3 groups: deploy-health (`StuckBlueGreenSlot`, `ContainerImageStale`,
  `BackupStale`, `PublicSiteDown`), host-health (`HostDiskSpaceLow`, `HostMemoryPressure`),
  app-health (`ApiHighServerErrorRate`, `ApiNoRevisionData`).
- [x] Alertmanager: single required receiver (webhook), critical alerts get a shorter repeat
  interval.
- [x] Grafana: Prometheus datasource + an 8-panel dashboard, both provisioned as committed files
  (not clicked together).
- [x] `.env.monitoring.example` documents every value, including the two files that need a
  one-time manual placeholder edit (`prometheus.yml`'s tunnel IP, `alertmanager.yml`'s webhook).

## Task 4: `bin/check-monitoring-config`

**Files:** Create `bin/check-monitoring-config`.

- [x] Validates `compose.yaml`, `prometheus.yml` + rules, and `alertmanager.yml` using the real
  tools (run inside the real `prom/prometheus`/`prom/alertmanager` images — no local
  `promtool`/`amtool` install needed).
- [x] Executed; confirmed passing. Wired into `pnpm test:scripts`.

## Spec coverage check

Every Phase 3 item from the design spec is covered. The spec's own "COMPOSE_EXTRA_FILES-style
layering" phrasing is now a real, implemented mechanism (Task 2), not just a stated intent.
