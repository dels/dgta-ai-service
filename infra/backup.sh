#!/bin/sh
# backup.sh - runs inside the `backup` service (compose.production.yaml),
# invoked on a loop by its own entrypoint command (see that file). Not run
# directly by a human — PGPASSWORD/BACKUP_HOUR come from the container's
# own environment.

set -eu

# A pg_dump contains every row in the database — member emails, session
# data, conversation content. Restrict permissions at creation time rather
# than chmod-ing afterward (a crash between write and chmod would leave a
# world/group-readable dump sitting on disk).
umask 077

timestamp=$(date +%Y%m%d_%H%M%S)
outfile="/backups/backup_${timestamp}.sql.gz"

pg_dump -h postgres -U dgta -d dgta_ai_service | gzip > "$outfile"

# Keep the 14 most recent backups (roughly two weeks at one/day) — pruning
# here, not relying on an operator to notice disk filling up.
ls -t /backups/backup_*.sql.gz 2>/dev/null | tail -n +15 | xargs -r rm --

# Phase 3's node_exporter textfile collector (compose.monitoring-agents.yaml)
# reads *.prom files from this shared directory — this is how backup
# freshness becomes a scraped Prometheus metric (Docker's own healthcheck,
# which already checks the same freshness, only tells YOU if you happen to
# run `docker ps`; this is what lets the monitoring host page a human).
# Written to a temp file and renamed into place atomically (same directory,
# so the rename can't be interrupted mid-write and leave node_exporter
# reading a half-written file).
textfile_dir=/textfile-collector
if [ -d "$textfile_dir" ]; then
  tmp_metric="$textfile_dir/.backup_last_success_timestamp_seconds.tmp"
  printf '# HELP backup_last_success_timestamp_seconds Unix timestamp of the last successful backup.\n# TYPE backup_last_success_timestamp_seconds gauge\nbackup_last_success_timestamp_seconds %s\n' "$(date +%s)" > "$tmp_metric"
  mv "$tmp_metric" "$textfile_dir/backup_last_success_timestamp_seconds.prom"
fi
