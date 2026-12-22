#!/usr/bin/env bash
# Installs or updates the layer-split worker (service dd-layersplit on 127.0.0.1:5177).
# The dashboard calls it for pages with open-source layers. Touches only /opt/dd-layersplit,
# /etc/systemd/system/dd-layersplit.service and that one service. No nginx change, no reboot.
#
#   sudo bash deploy/layersplit-install.sh --models /root/layersplit-models
#       (folder with birefnet-lite-dc.onnx and big-lama.onnx, copied from project files)
#   sudo bash deploy/layersplit-install.sh --build-models
#       (builds both models from their public GitHub sources in a throwaway Docker container)
#   sudo bash deploy/layersplit-install.sh
#       (update the worker code only; models already installed)
HERE="$(cd "$(dirname "$0")" && pwd)"; PKG="$(dirname "$HERE")"
set -euo pipefail
say() { printf '\n== %s\n' "$*"; }; ok() { printf 'ok %s\n' "${*:-}"; }; die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo bash $0)"
DIR=/opt/dd-layersplit; SVC=dd-layersplit; USR=ddstudio; PORT=5177
MODELS_FROM=""; BUILD=0
while [ $# -gt 0 ]; do case "$1" in --models) MODELS_FROM="$2"; shift 2 ;; --build-models) BUILD=1; shift ;; *) die "unknown option $1" ;; esac; done

say "1/4 Checks"
[ -f "$PKG/layersplit/layersplit.mjs" ] || die "package incomplete: run this from the unpacked dd-book-studio-selfhost folder"
[ "$(uname -m)" = x86_64 ] || die "this package has ONNX Runtime for x86_64 Linux only"
NODE_MAJOR=$(/usr/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$NODE_MAJOR" -ge 20 ] || die "/usr/bin/node must be v20 or newer"
MEM_MB=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)
[ "$MEM_MB" -ge 3500 ] || die "needs about 2 GB free while a job runs; this box has ${MEM_MB} MB in total"
if ss -Htln | awk '{print $4}' | grep -qE ":$PORT\$"; then systemctl is-active --quiet "$SVC" || die "port $PORT is used by something else"; fi
ok "node v$NODE_MAJOR, ${MEM_MB} MB RAM"

say "2/4 Models in $DIR/models"
mkdir -p "$DIR/models"
SUMS="$HERE/layersplit-models.sha256"
if [ "$BUILD" = 1 ]; then
  bash "$PKG/scripts/models/build-models.sh" "$DIR/models"
elif [ -n "$MODELS_FROM" ]; then
  for f in birefnet-lite-dc.onnx big-lama.onnx; do [ -f "$MODELS_FROM/$f" ] || die "$MODELS_FROM/$f not found"; cp "$MODELS_FROM/$f" "$DIR/models/$f.tmp" && mv "$DIR/models/$f.tmp" "$DIR/models/$f"; done
fi
(cd "$DIR/models" && sha256sum -c "$SUMS") || die "models missing or damaged in $DIR/models (use --models <folder> or --build-models)"
ok "checksums match"

say "3/4 Worker code"
id "$USR" >/dev/null 2>&1 || useradd --system --home-dir /opt/dd-book-studio --shell /usr/sbin/nologin "$USR"
TS=$(date +%Y%m%d-%H%M%S); REL="$DIR/releases/$TS"; mkdir -p "$REL"
cp -a "$PKG/layersplit/." "$REL/"; [ -f "$PKG/VERSION" ] && cp "$PKG/VERSION" "$REL/"
chown -R root:root "$DIR"; chmod -R go-w "$DIR"; chmod -R a+rX "$DIR"
PREV=$(readlink -f "$DIR/app" 2>/dev/null || true)
ln -sfn "$REL" "$DIR/app"
ls -1dt "$DIR"/releases/* | tail -n +4 | xargs -r rm -rf
ok "release $TS"

say "4/4 Service $SVC on 127.0.0.1:$PORT"
cp "$HERE/dd-layersplit.service" "/etc/systemd/system/$SVC.service"
systemctl daemon-reload; systemctl enable "$SVC" >/dev/null 2>&1; systemctl restart "$SVC"
for _ in $(seq 1 20); do curl -fsS -m 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 1; done
if H=$(curl -fsS -m 3 "http://127.0.0.1:$PORT/health"); then
  ok "$H"
else
  journalctl -u "$SVC" -n 30 --no-pager
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then ln -sfn "$PREV" "$DIR/app"; systemctl restart "$SVC"; die "new worker did not start; went back to $(basename "$PREV")"; fi
  die "worker did not start"
fi
echo
echo "The dashboard reaches it at http://127.0.0.1:$PORT (LAYERSPLIT_URL in /etc/dd-book-studio.env, that is the default)."
