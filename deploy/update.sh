#!/usr/bin/env bash
# Installs a newer package over a running DD Book Studio. Only touches /opt/dd-book-studio and this
# one service. Goes back to the previous release by itself if the new one does not start.
#   sudo bash deploy/update.sh
HERE="$(cd "$(dirname "$0")" && pwd)"; source "$HERE/common.sh"; PKG="$(dirname "$HERE")"
need_root
[ -L "$APP_DIR/app" ] || die "$APP is not installed yet; run install.sh"
[ -f "$PKG/app/server.mjs" ] && [ -f "$PKG/app/dist/index.html" ] || die "package incomplete"
PREV=$(readlink -f "$APP_DIR/app")
TS=$(date +%Y%m%d-%H%M%S); REL="$APP_DIR/releases/$TS"
say "Installing release $TS (previous: $(basename "$PREV"))"
mkdir -p "$REL"; cp -a "$PKG/app/." "$REL/"; [ -f "$PKG/VERSION" ] && cp "$PKG/VERSION" "$REL/"
chmod -R go-w "$REL"
cp "$HERE/dd-book-studio.service" "$UNIT"; systemctl daemon-reload
ln -sfn "$REL" "$APP_DIR/app"
systemctl restart "$APP"
if wait_healthy "$NEW_PORT" 20; then
  ok "$(health "$NEW_PORT")"
  # keep the newest 3 releases
  ls -1dt "$APP_DIR"/releases/* | tail -n +4 | xargs -r rm -rf
  echo "Undo: ln -sfn $PREV $APP_DIR/app && systemctl restart $APP"
else
  journalctl -u "$APP" -n 40 --no-pager
  ln -sfn "$PREV" "$APP_DIR/app"; systemctl restart "$APP"
  die "new release did not start; went back to $(basename "$PREV")"
fi
# The layer-split worker (if it is installed) gets the code from the same package.
if [ -L /opt/dd-layersplit/app ] && [ -f "$PKG/layersplit/layersplit.mjs" ]; then
  bash "$HERE/layersplit-install.sh" || echo "WARNING: layer-split worker update failed; the dashboard itself is updated"
fi
