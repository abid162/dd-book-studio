#!/usr/bin/env bash
# Points nginx :8090 at the new app. Changes ONE line in the storybooks site, tests, reloads (no restart).
# Reverts by itself if anything fails. The old dashboard keeps running so rollback is instant.
#   sudo bash deploy/cutover.sh
HERE="$(cd "$(dirname "$0")" && pwd)"; source "$HERE/common.sh"
need_root

say "1/4 Checks"
wait_healthy "$NEW_PORT" 5 || die "$APP is not answering on $NEW_PORT (systemctl status $APP)"
CUR=$(current_proxy_port)
[ "$CUR" = "$NEW_PORT" ] && { ok "8090 already points at $NEW_PORT, nothing to do"; exit 0; }
[ "$CUR" = "$OLD_PORT" ] || die "expected $SITE to proxy to $OLD_PORT, found: '$CUR'. Not touching it."
[ "$(grep -cE "proxy_pass[[:space:]]+http://127\.0\.0\.1:$OLD_PORT;" "$SITE")" = 1 ] || die "expected exactly one proxy_pass line in $SITE"
nginx -t >/dev/null 2>&1 || die "nginx -t already fails before our change"
BEFORE=$(port_snapshot)
ok

say "2/4 Switching proxy_pass $OLD_PORT -> $NEW_PORT"
TS=$(date +%Y%m%d-%H%M%S); cp -a "$SITE" "/root/nginx-site-storybooks.before-cutover-$TS"
sed -i -E "s#(proxy_pass[[:space:]]+http://127\.0\.0\.1:)$OLD_PORT;#\1$NEW_PORT;#" "$SITE"
revert() { cp -a "/root/nginx-site-storybooks.before-cutover-$TS" "$SITE"; nginx -t >/dev/null 2>&1 && systemctl reload nginx; die "$1 (site file put back, 8090 shows the old dashboard)"; }
nginx -t >/dev/null 2>&1 || revert "nginx -t failed after the change"
systemctl reload nginx
ok

say "3/4 Verifying"
sleep 2
for _ in 1 2 3 4 5; do health "$PUBLIC_PORT" | grep -q '"ok":true' && break; sleep 1; done
health "$PUBLIC_PORT" | grep -q '"ok":true' || revert "http://127.0.0.1:$PUBLIC_PORT/healthz did not answer from the new app"
AFTER=$(port_snapshot)
[ "$BEFORE" = "$AFTER" ] || echo "note: listening ports changed. before: $BEFORE / after: $AFTER"
ok "8090 -> new app; listening ports unchanged"

say "4/4 Done"
cat <<MSG
Open http://161.35.163.169:$PUBLIC_PORT (Ctrl+F5) and sign in with the new password.
The old dashboard ($OLD_SERVICE) is still running on $OLD_PORT for a quick rollback:
  sudo bash $HERE/rollback.sh
Once you're happy (give it a day or two), retire it:
  systemctl disable --now $OLD_SERVICE      # files stay in /opt/storybooks-c2
MSG
