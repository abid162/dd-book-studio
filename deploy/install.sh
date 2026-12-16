#!/usr/bin/env bash
# Installs DD Book Studio next to the current dashboard. Does NOT touch nginx:
# port 8090 keeps showing the old dashboard until you run cutover.sh.
#   sudo bash deploy/install.sh
# Safe to run again (it keeps an existing /etc/dd-book-studio.env).
HERE="$(cd "$(dirname "$0")" && pwd)"; source "$HERE/common.sh"; PKG="$(dirname "$HERE")"
need_root

say "1/6 Pre-flight checks (nothing is changed here)"
[ -f "$PKG/app/server.mjs" ] && [ -f "$PKG/app/dist/index.html" ] || die "package incomplete: run this from the unpacked dd-book-studio-selfhost folder"
NODE_MAJOR=$(/usr/bin/node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$NODE_MAJOR" -ge 20 ] || die "/usr/bin/node must be v20 or newer (found: $(/usr/bin/node -v 2>/dev/null || echo none))"
if ss -Htln | awk '{print $4}' | grep -qE ":$NEW_PORT\$"; then
  systemctl is-active --quiet "$APP" || die "port $NEW_PORT is already used by something else"
fi
nginx -t >/dev/null 2>&1 || die "nginx -t fails right now; fix that first (we have not touched it)"
[ -f "$SITE" ] || die "$SITE not found"
FREE_MB=$(df -Pm / | awk 'NR==2{print $4}'); [ "$FREE_MB" -gt 1024 ] || die "less than 1 GB free disk"
ok "(node v$NODE_MAJOR, port $NEW_PORT free, nginx ok, ${FREE_MB} MB free, 8090 -> $(current_proxy_port))"

say "2/6 Backup of the current dashboard and nginx site"
TS=$(date +%Y%m%d-%H%M%S); BK="$BACKUP_ROOT/dd-studio-backup-$TS"; mkdir -p "$BK"; chmod 700 "$BK"
cp -a "$SITE" "$BK/nginx-site-storybooks"
[ -f "/etc/systemd/system/$OLD_SERVICE.service" ] && cp -a "/etc/systemd/system/$OLD_SERVICE.service" "$BK/"
[ -d /opt/storybooks-c2 ] && tar -czf "$BK/opt-storybooks-c2.tgz" -C /opt storybooks-c2
[ -d "$APP_DIR/app" ] && tar -czf "$BK/opt-dd-book-studio-app.tgz" -C "$APP_DIR" app
(cd "$BK" && sha256sum ./* > SHA256SUMS)
ok "$BK"

say "3/6 User and files in $APP_DIR"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$APP_DIR/data" "$APP_DIR/releases"
REL="$APP_DIR/releases/$TS"; mkdir -p "$REL"
cp -a "$PKG/app/." "$REL/"
[ -f "$PKG/VERSION" ] && cp "$PKG/VERSION" "$REL/"
ln -sfn "$REL" "$APP_DIR/app"
chown -R root:root "$APP_DIR/releases"; chmod -R go-w "$APP_DIR/releases"
ls -1dt "$APP_DIR"/releases/* | tail -n +4 | xargs -r rm -rf   # keep the newest 3
chown -R "$APP_USER:$APP_USER" "$APP_DIR/data"; chmod 750 "$APP_DIR/data"
ok "release $TS"

say "4/6 Settings file $ENV_FILE"
NEW_PW=""
if [ ! -f "$ENV_FILE" ]; then
  NEW_PW=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-18)
  sed -e "s|^APP_PASSWORD=__GENERATED__|APP_PASSWORD=$NEW_PW|" \
      -e "s|^SESSION_SECRET=__GENERATED__|SESSION_SECRET=$(openssl rand -hex 32)|" \
      "$HERE/env.template" > "$ENV_FILE"
  # Reuse the Supabase service key the old image lab already has for the same project, if present.
  OLD_ENV=/opt/storybooks/.env
  if [ -f "$OLD_ENV" ] && grep -q '^SUPABASE_URL=https://gssqvpaechyhqojmvzob\.supabase\.co' "$OLD_ENV"; then
    KEY=$(grep -E '^(SUPABASE_SERVICE_KEY|SUPABASE_SERVICE_ROLE_KEY)=' "$OLD_ENV" | head -1 | cut -d= -f2- | tr -d '"'"'" || true)
    [ -n "$KEY" ] && sed -i "s|^SUPABASE_SERVICE_KEY=.*|SUPABASE_SERVICE_KEY=$KEY|" "$ENV_FILE" && echo "copied the Supabase service key from $OLD_ENV"
  fi
  printf '%s\n' "$NEW_PW" > /root/dd-book-studio-password.txt; chmod 600 /root/dd-book-studio-password.txt
  ok "created (new login password saved in /root/dd-book-studio-password.txt)"
else
  # Add settings that newer packages introduced (empty or default values), never touching existing ones.
  ADDED=""
  while IFS= read -r line; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"
    grep -qE "^$k=" "$ENV_FILE" || { printf '%s\n' "$line" | sed 's/__GENERATED__//' >> "$ENV_FILE"; ADDED="$ADDED $k"; }
  done < "$HERE/env.template"
  ok "kept existing file${ADDED:+ (added new settings:$ADDED)}"
fi
chown root:"$APP_USER" "$ENV_FILE"; chmod 640 "$ENV_FILE"

MISSING=""
if grep -q '^MOCK_MODE=false' "$ENV_FILE"; then
  for k in N8N_WEBHOOK_SECRET SUPABASE_SERVICE_KEY N8N_BASE_URL SUPABASE_URL; do
    grep -qE "^$k=.+" "$ENV_FILE" || MISSING="$MISSING $k"
  done
  grep -qE "^(OPENROUTER_API_KEY|ANTHROPIC_API_KEY)=.+" "$ENV_FILE" || MISSING="$MISSING OPENROUTER_API_KEY(or_ANTHROPIC_API_KEY)"
fi

say "5/6 Service $APP on 127.0.0.1:$NEW_PORT"
cp "$HERE/dd-book-studio.service" "$UNIT"
systemctl daemon-reload
systemctl enable "$APP" >/dev/null 2>&1
if [ -n "$MISSING" ]; then
  systemctl stop "$APP" 2>/dev/null || true
  echo "Not started yet. Fill in these values, then run this script again:"
  for k in $MISSING; do echo "   $k"; done
  echo "   nano $ENV_FILE"
  echo
  echo "Nothing live has changed: 8090 still shows the old dashboard."
  exit 0
fi
systemctl restart "$APP"
wait_healthy "$NEW_PORT" 20 || { journalctl -u "$APP" -n 40 --no-pager; die "the new app did not start (log above). 8090 is unchanged."; }
ok "$(health "$NEW_PORT")"

say "6/6 Done. Port 8090 still shows the OLD dashboard."
if [ -f /root/dd-book-studio-password.txt ]; then
  echo "Login password: $(cat /root/dd-book-studio-password.txt)   (saved in /root/dd-book-studio-password.txt; run 'clear' after noting it)"
fi
cat <<MSG

Test the new one privately first. On your PC (PowerShell):
  ssh -p 2355 -i "\$env:USERPROFILE\\.ssh\\openclaw_key" -L $NEW_PORT:127.0.0.1:$NEW_PORT root@161.35.163.169
then open http://localhost:$NEW_PORT in your browser.

When it looks right, switch 8090 over:   sudo bash $HERE/cutover.sh
Backup of today's state:                 $BK
Logs:                                    journalctl -u $APP -f
MSG
