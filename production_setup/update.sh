#!/usr/bin/env bash
# Update an existing production_setup-only installation from published images.
# Build and push images on the build machine with scripts/build-images.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_BACKUP=false
WAIT_TIMEOUT=180
MAINTENANCE_STARTED=false
REPLACEMENT_STARTED=false
PREVIOUSLY_RUNNING=()

info()  { printf '[INFO]  %s\n' "$*"; }
error() { printf '[ERROR] %s\n' "$*" >&2; }
usage() {
  cat <<'EOF'
Usage: ./update.sh [--no-backup] [--timeout SECONDS]
  Pull all configured images, stop application writes, back up MongoDB,
  update the stack, and check every API replica before reopening traffic.
  --no-backup       Explicitly skip the pre-update database backup
  --timeout N      Readiness timeout per stage/replica (default: 180 seconds)

Run during a maintenance window. Existing volumes and .env are preserved.
Build/push application images elsewhere; this script needs only production_setup/.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-backup) SKIP_BACKUP=true ;;
    --timeout)
      shift
      if [[ ! "${1:-}" =~ ^[1-9][0-9]*$ ]]; then
        error '--timeout requires a positive integer in seconds.'
        exit 1
      fi
      WAIT_TIMEOUT="$1"
      ;;
    --build)
      error '--build is not supported by the image-only production stack. Build and push with scripts/build-images.sh on your build machine, then run ./update.sh here.'
      exit 1
      ;;
    --help|-h) usage; exit 0 ;;
    *) error "Unknown option: $1"; usage >&2; exit 1 ;;
  esac
  shift
done

cd "$SCRIPT_DIR"
if [ ! -f .env ]; then
  error '.env is missing. Run this script in your existing production_setup installation.'
  exit 1
fi
# Let Compose parse .env; do not execute it as shell code. Shell-level Compose
# project settings still apply, just as with ordinary docker compose commands.
COMPOSE=(docker compose --project-directory "$SCRIPT_DIR" --env-file "$SCRIPT_DIR/.env" -f "$SCRIPT_DIR/docker-compose.yml")

on_exit() {
  local status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$MAINTENANCE_STARTED" = true ]; then
    if [ "$REPLACEMENT_STARTED" = false ]; then
      error 'Update aborted before container replacement. Restarting previously running application services with their existing images.'
      if [ "${#PREVIOUSLY_RUNNING[@]}" -gt 0 ]; then
        "${COMPOSE[@]}" start "${PREVIOUSLY_RUNNING[@]}" || error 'Could not restart all previous services. Inspect docker compose ps and logs.'
      fi
    else
      error 'Update failed after replacement started; no automatic database downgrade was attempted.'
      error 'Inspect docker compose ps and docker compose logs --tail=100. Fix the error and rerun ./update.sh; do not remove database volumes.'
    fi
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${COMPOSE[@]}" config -q
up_help=$("${COMPOSE[@]}" up --help)
if [[ "$up_help" != *'--wait-timeout'* ]]; then
  error 'Docker Compose v2 with up --wait and --wait-timeout is required. Upgrade Compose before updating.'
  exit 1
fi
services=$("${COMPOSE[@]}" config --services)
for service in mongo redis server system-monitor client nginx backup-manager certbot; do
  if [[ $'\n'"$services"$'\n' != *$'\n'"$service"$'\n'* ]]; then
    error "Required production service is missing: $service"
    exit 1
  fi
done
mongo_container=$("${COMPOSE[@]}" ps -q mongo)
if [ -z "$mongo_container" ]; then
  error 'No running MongoDB container found for this Compose project. Check the deployment directory/project name; use the setup procedure for a new installation.'
  exit 1
fi

info 'Pulling all configured application and infrastructure images before interrupting service.'
"${COMPOSE[@]}" config --images
# No source-build fallback: a failed registry pull must leave the running stack alone.
"${COMPOSE[@]}" pull

running_services=$("${COMPOSE[@]}" ps --services --status running)
# Stop public traffic and writers, including the backup scheduler. Leave the
# current MongoDB and Redis containers running until the backup has succeeded.
for service in nginx certbot server client system-monitor backup-manager; do
  if [[ $'\n'"$running_services"$'\n' == *$'\n'"$service"$'\n'* ]]; then
    PREVIOUSLY_RUNNING+=("$service")
  fi
done
info 'Beginning maintenance: stopping application traffic and writes.'
MAINTENANCE_STARTED=true
if [ "${#PREVIOUSLY_RUNNING[@]}" -gt 0 ]; then
  "${COMPOSE[@]}" stop "${PREVIOUSLY_RUNNING[@]}"
fi

if [ "$SKIP_BACKUP" = false ]; then
  info 'Creating a manual database backup using the backup-manager image and configured /backups mount.'
  # This also handles a custom BACKUP_HOST_PATH without host Node, Mongo tools,
  # or assumptions about the host-side backup directory. Never start dependencies
  # here: MongoDB must remain on its current image until the backup completes.
  "${COMPOSE[@]}" run --rm --no-deps -T --pull never \
    -e BACKUP_RUNTIME=container --entrypoint /bin/sh \
    backup-manager /scripts/backup.sh --label manual
  info 'Backup completed successfully.'
else
  info 'Pre-update database backup explicitly skipped (--no-backup).'
fi

REPLACEMENT_STARTED=true
info 'Applying MongoDB and Redis image/configuration changes; retaining existing volumes.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" mongo redis

info 'Updating all API replicas, the system monitor, and client.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" server system-monitor client

# Compose can only check the running state of API services without a configured
# healthcheck. Probe each replica directly and retry while it finishes startup.
API_HEALTH_CHECK=$(cat <<'JS'
const deadline = Date.now() + Number(process.env.UPDATE_HEALTH_TIMEOUT) * 1000;
let lastError;
do {
  try {
    const response = await fetch(`http://127.0.0.1:${process.env.PORT || 3001}/api/v1/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const health = await response.json();
    if (!response.ok || health.status !== 'ok' || health.redis !== true) {
      throw new Error('API or Redis health check failed');
    }
    console.log(JSON.stringify(health));
    process.exit(0);
  } catch (error) {
    lastError = error;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
} while (Date.now() < deadline);
console.error(`API readiness failed: ${lastError.message}`);
process.exit(1);
JS
)
api_containers=$("${COMPOSE[@]}" ps -q server)
if [ -z "$api_containers" ]; then
  error 'No API replicas are running. Public traffic remains stopped.'
  exit 1
fi
for container in $api_containers; do
  info "Checking API replica $container"
  docker exec -e "UPDATE_HEALTH_TIMEOUT=$WAIT_TIMEOUT" "$container" node --input-type=module -e "$API_HEALTH_CHECK"
done

info 'Starting the public proxy after all API replicas are ready.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" nginx
"${COMPOSE[@]}" exec -T nginx nginx -t
info 'Resuming scheduled backups and certificate renewal.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" backup-manager certbot

info 'Running container images:'
containers=$("${COMPOSE[@]}" ps -q)
for container in $containers; do
  docker inspect --format '{{.Name}} {{.Image}} {{.Config.Image}}' "$container"
done
"${COMPOSE[@]}" ps
info 'Update complete.'
info 'Check the site in your browser, SMTP/SSO delivery, and the next scheduled backup.'
