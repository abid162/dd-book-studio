#!/usr/bin/env bash
# Puts nginx :8090 back on the old dashboard (storybooks-c2 on 5175) and stops DD Book Studio.
# Touches only the storybooks site and these two services.
#   sudo bash deploy/rollback.sh
HERE="$(cd "$(dirname "$0")" && pwd)"; source "$HERE/common.sh"
need_root

say "1/3 Old dashboard"
systemctl enable "$OLD_SERVICE" >/dev/null 2>&1 || true
systemctl start "$OLD_SERVICE"
wait_healthy_any() { for _ in $(seq 1 15); do curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$OLD_PORT/" && return 0; sleep 1; done; return 1; }
wait_healthy_any || echo "warning: $OLD_SERVICE did not answer on $OLD_PORT yet (journalctl -u $OLD_SERVICE)"
ok

say "2/3 nginx :$PUBLIC_PORT -> $OLD_PORT"
if [ "$(current_proxy_port)" = "$NEW_PORT" ]; then
  TS=$(date +%Y%m%d-%H%M%S); cp -a "$SITE" "/root/nginx-site-storybooks.before-rollback-$TS"
  sed -i -E "s#(proxy_pass[[:space:]]+http://127\.0\.0\.1:)$NEW_PORT;#\1$OLD_PORT;#" "$SITE"
  if nginx -t >/dev/null 2>&1; then systemctl reload nginx; else cp -a "/root/nginx-site-storybooks.before-rollback-$TS" "$SITE"; die "nginx -t failed; site file put back"; fi
  ok "switched back"
else
  ok "already pointing at $(current_proxy_port)"
fi

say "3/3 Stop $APP"
systemctl disable --now "$APP" >/dev/null 2>&1 || true
ok "stopped (files and $ENV_FILE kept; sudo bash $HERE/install.sh brings it back)"
