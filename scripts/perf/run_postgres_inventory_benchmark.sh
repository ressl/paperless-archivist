#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${POSTGRES_IMAGE:-postgres:18}"
NAME="${POSTGRES_CONTAINER_NAME:-paperless-archivist-perf-$$}"
PASSWORD="${POSTGRES_PASSWORD:-archivist}"
DATABASE="${POSTGRES_DB:-archivist}"
DB_USER="${POSTGRES_USER:-archivist}"
SIZES="${BENCH_SIZES:-10000 50000 100000}"
REPORT_DIR="${REPORT_DIR:-target/perf}"
REPORT_FILE="${REPORT_FILE:-${REPORT_DIR}/postgres-inventory-benchmark.txt}"

# Split only on whitespace. Reject invalid values before starting Docker.
read -r -a sizes <<< "${SIZES//$'\n'/ }"
if [[ -z "${sizes[0]:-}" ]]; then
  echo "BENCH_SIZES must contain at least one document count" >&2
  exit 2
fi
for size in "${sizes[@]}"; do
  if [[ ! "$size" =~ ^[1-9][0-9]{0,9}$ ]] || (( size > 2147483647 )); then
    echo "Invalid document count in BENCH_SIZES: $size" >&2
    exit 2
  fi
done

mkdir -p "$(dirname "$REPORT_FILE")"
[[ ! -d "$REPORT_FILE" ]] || { echo "Report path is a directory" >&2; exit 2; }
CONTAINER_ID=""
report="$(mktemp "${REPORT_FILE}.tmp.XXXXXX")"
cleanup() {
  rm -f "$report"
  if [[ -n "$CONTAINER_ID" ]]; then
    docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

created_id="$(docker run --pull=missing -d \
  --name "$NAME" \
  -e POSTGRES_PASSWORD="$PASSWORD" \
  -e POSTGRES_USER="$DB_USER" \
  -e POSTGRES_DB="$DATABASE" \
  "$IMAGE")"
[[ -n "$created_id" ]] || exit 1
CONTAINER_ID="$created_id"

# TCP becomes available after the image finishes its initialisation server.
run_psql() {
  docker exec -e PGPASSWORD="$PASSWORD" -i "$CONTAINER_ID" \
    psql -X -w -h 127.0.0.1 -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DATABASE" "$@"
}
for attempt in {1..60}; do
  if run_psql -c 'select 1' </dev/null >/dev/null 2>&1; then
    break
  fi
  if (( attempt == 60 )); then
    echo "PostgreSQL benchmark container did not become ready" >&2
    exit 1
  fi
  sleep 1
done

{
  echo "Paperless Archivist PostgreSQL inventory benchmark"
  echo "Image: ${IMAGE}"
  echo "Sizes: ${SIZES}"
  echo "Started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo
} | tee -a "$report"

for migration in "$ROOT_DIR"/migrations/*.sql; do
  echo "Applying migrations/${migration##*/}" | tee -a "$report"
  # Match SQLx's transaction per migration. 0049 holds a lock through its backfill.
  run_psql --single-transaction -f - < "$migration" >>"$report"
done

for index in "${!sizes[@]}"; do
  size="${sizes[index]}"
  if (( index > 0 )); then
    # Rollback leaves dead rows and index pages behind. Compact the three
    # empty tables in our disposable container before measuring another size.
    run_psql -c 'vacuum (full) document_inventory, pipeline_runs, jobs' </dev/null >>"$report"
  fi
  {
    echo
    echo "================================================================"
    echo "Benchmark size: ${size} documents"
    echo "================================================================"
  } | tee -a "$report"
  run_psql -v doc_count="$size" -f - \
    < "$ROOT_DIR/scripts/perf/postgres_inventory_benchmark.sql" | tee -a "$report"
done

# Only replace the last complete report once every dataset has succeeded.
mv -f "$report" "$REPORT_FILE"
echo "Benchmark report written to ${REPORT_FILE}"
