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
