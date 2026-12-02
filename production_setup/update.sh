#!/usr/bin/env bash
# Update an existing production_setup-only installation from published images.
# Build and push images on the build machine with scripts/build-images.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_BACKUP=false
UPDATE_INFRASTRUCTURE=false
WAIT_TIMEOUT=180
MAINTENANCE_STARTED=false
REPLACEMENT_STARTED=false
PREVIOUSLY_RUNNING=()

info()  { printf '[INFO]  %s\n' "$*"; }
error() { printf '[ERROR] %s\n' "$*" >&2; }
warn() { printf '[WARN]  %s\n' "$*" >&2; }
usage() {
  cat <<'EOF'
Usage: ./update.sh [--no-backup] [--infrastructure] [--timeout SECONDS]
  By default, pull/update only the server, monitor, and client, check API
  readiness, and gracefully reload proxies. No maintenance stop is performed.
  --no-backup       Skip the pre-update database backup (usual app update)
  --infrastructure  Update the whole stack with a maintenance stop/outage
  --timeout N       Readiness timeout per stage/replica (default: 180 seconds)

Ordinary updates can briefly interrupt requests and reconnect WebSockets when
application containers are replaced; Compose does not guarantee zero downtime.
Without --no-backup, an ordinary update backs up the live database. Use
--infrastructure in a maintenance window for a backup with app writers stopped.
Existing volumes and .env are preserved. Only production_setup/ is needed.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-backup) SKIP_BACKUP=true ;;
    --infrastructure) UPDATE_INFRASTRUCTURE=true ;;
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
      error '.env still describes the intended update; existing containers keep their old configuration until a successful retry.'
      if [ "${#PREVIOUSLY_RUNNING[@]}" -gt 0 ]; then
        "${COMPOSE[@]}" start "${PREVIOUSLY_RUNNING[@]}" || error 'Could not restart all previous services. Inspect docker compose ps and logs.'
      fi
    else
      error 'Update failed after replacement started; no automatic database downgrade was attempted.'
      error 'Inspect docker compose ps and docker compose logs --tail=100. Fix the error and rerun ./update.sh --infrastructure; do not remove database volumes.'
    fi
  elif [ "$status" -ne 0 ] && [ "$REPLACEMENT_STARTED" = true ]; then
    error 'Application update failed. Infrastructure was not replaced; some application containers may already be updated.'
    error 'Inspect docker compose ps and logs, correct the failure, and rerun the same update command.'
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${COMPOSE[@]}" config -q
# Check resolved references, including environment overrides and registry ports.
# A digest pins content more tightly than a tag and is accepted as well.
images=$("${COMPOSE[@]}" config --images)
while IFS= read -r image; do
  [ -n "$image" ] || continue
  reference="${image%@*}"
  image_name="${reference##*/}"
  image_tag="${image_name##*:}"
  if [[ "$image_name" == *:* ]] && [ -n "$image_tag" ] && [ "${image_tag,,}" != latest ]; then
    continue
  fi
  if [[ "$image" =~ @sha256:[a-f0-9]{64}$ ]] && [ "${image_tag,,}" != latest ]; then
    continue
  fi
  error "Image must have an explicit non-latest tag or SHA-256 digest: $image"
  error 'Set SERVER_IMAGE and CLIENT_IMAGE in .env to the release you built and pushed; review infrastructure image pins in docker-compose.yml.'
  exit 1
done <<< "$images"
up_help=$("${COMPOSE[@]}" up --help)
if [[ "$up_help" != *'--wait-timeout'* || "$up_help" != *'--pull'* ]]; then
  error 'Docker Compose v2 with up --wait, --wait-timeout, and --pull is required. Upgrade Compose before updating.'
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

if [ "$UPDATE_INFRASTRUCTURE" = true ]; then
  warn 'INFRASTRUCTURE UPDATE: public traffic and application writes will be stopped for backup and service replacement. Expect an outage.'
  info 'Pulling all configured images before interrupting service.'
  "${COMPOSE[@]}" pull

  running_services=$("${COMPOSE[@]}" ps --services --status running)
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
else
  info 'APPLICATION UPDATE: only server, system-monitor, and client images will be pulled and applied.'
  warn 'Application container replacement can briefly interrupt requests and reconnect WebSockets. No maintenance stop or infrastructure replacement will be performed.'
  info 'Infrastructure image/configuration changes are deferred; use --infrastructure during a maintenance window to apply them.'
  if [ -z "$("${COMPOSE[@]}" ps -q nginx)" ]; then
    error 'The existing public proxy is not running. Start/fix it before an ordinary application update.'
    exit 1
  fi
  "${COMPOSE[@]}" pull server system-monitor client
fi

if [ "$SKIP_BACKUP" = false ]; then
  if [ "$UPDATE_INFRASTRUCTURE" = true ]; then
    info 'Creating a database backup with application writers stopped.'
    # The explicit pull above already cached this tagged image. Older Compose
    # versions support up --pull but not run --pull, so omit it for the backup.
    "${COMPOSE[@]}" run --rm --no-deps -T \
      -e BACKUP_RUNTIME=container --entrypoint /bin/sh \
      backup-manager /scripts/backup.sh --label manual
  else
    warn 'Backing up the live database; concurrent application writes are not paused. Use --infrastructure for a maintenance backup.'
    # Use the existing backup container, image, credentials, and mount. A new
    # backup-manager image pin must not be applied by an ordinary app update.
    "${COMPOSE[@]}" exec -T backup-manager /bin/sh /scripts/backup.sh --label manual
  fi
  info 'Backup completed successfully.'
else
  info 'Pre-update database backup explicitly skipped (--no-backup).'
fi

REPLACEMENT_STARTED=true
if [ "$UPDATE_INFRASTRUCTURE" = true ]; then
  info 'Applying MongoDB and Redis image/configuration changes; retaining existing volumes.'
  "${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" mongo redis
fi

info 'Updating API replicas and the system monitor.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" server system-monitor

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
  error 'No API replicas are running.'
  exit 1
fi
for container in $api_containers; do
  info "Checking API replica $container"
  docker exec -e "UPDATE_HEALTH_TIMEOUT=$WAIT_TIMEOUT" "$container" node --input-type=module -e "$API_HEALTH_CHECK"
done

info 'Updating the client after API readiness checks.'
"${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" client

if [ "$UPDATE_INFRASTRUCTURE" = true ]; then
  info 'Starting the public proxy after all API replicas are ready.'
  "${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" nginx
  "${COMPOSE[@]}" exec -T nginx nginx -t
  info 'Resuming scheduled backups and certificate renewal.'
  "${COMPOSE[@]}" up -d --no-deps --pull never --wait --wait-timeout "$WAIT_TIMEOUT" backup-manager certbot
else
  # Both proxies resolve service names when loading configuration. Refresh
  # addresses after container replacement even if the proxy images are unchanged.
  # Validate first, then gracefully reload; do not recreate the public proxy.
  info 'Gracefully reloading proxies to refresh application container addresses.'
  "${COMPOSE[@]}" exec -T client nginx -t
  "${COMPOSE[@]}" exec -T client nginx -s reload
  "${COMPOSE[@]}" exec -T nginx nginx -t
  "${COMPOSE[@]}" exec -T nginx nginx -s reload
fi

info 'Running container images:'
containers=$("${COMPOSE[@]}" ps -q)
for container in $containers; do
  docker inspect --format '{{.Name}} {{.Image}} {{.Config.Image}}' "$container"
done
"${COMPOSE[@]}" ps
info 'Update complete.'
info 'Check the site in your browser, SMTP/SSO delivery, and the next scheduled backup.'
