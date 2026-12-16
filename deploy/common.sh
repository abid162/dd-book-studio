# Shared settings for the deploy scripts. Sourced, not run.
set -euo pipefail

APP=dd-book-studio
APP_DIR=/opt/dd-book-studio
APP_USER=ddstudio
ENV_FILE=/etc/dd-book-studio.env
UNIT=/etc/systemd/system/dd-book-studio.service
NEW_PORT=5176
OLD_PORT=5175                       # storybooks-c2 (the 14 Dec Cleartwo dashboard)
OLD_SERVICE=storybooks-c2
SITE=/etc/nginx/sites-available/storybooks
PUBLIC_PORT=8090
BACKUP_ROOT=/root

say()  { printf '\n== %s\n' "$*"; }
ok()   { printf 'ok %s\n' "${*:-}"; }
die()  { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

need_root() { [ "$(id -u)" = 0 ] || die "run as root (sudo bash $0)"; }

# The set of listening TCP ports, to prove nothing else changed.
port_snapshot() { ss -Htln | awk '{print $4}' | sed -E 's/.*:([0-9]+)$/\1/' | sort -un | tr '\n' ' '; }

health() { curl -fsS -m 5 "http://127.0.0.1:$1/healthz" 2>/dev/null; }

wait_healthy() { # port, seconds
  for _ in $(seq 1 "$2"); do health "$1" >/dev/null && return 0; sleep 1; done
  return 1
}

current_proxy_port() { grep -oE 'proxy_pass[[:space:]]+http://127\.0\.0\.1:[0-9]+' "$SITE" | grep -oE '[0-9]+$' | sort -u; }
