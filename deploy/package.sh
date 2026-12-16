#!/usr/bin/env bash
# Builds release/dd-book-studio-selfhost.tar.gz: the bundled server, the built frontend and these scripts.
# Run from the repo root: npm run package:selfhost
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build:selfhost
OUT=release/dd-book-studio-selfhost
rm -rf release; mkdir -p "$OUT/app" "$OUT/deploy"
cp dist-server/server.mjs "$OUT/app/"
cp -a dist "$OUT/app/dist"
cp deploy/common.sh deploy/install.sh deploy/cutover.sh deploy/rollback.sh deploy/update.sh deploy/dd-book-studio.service deploy/env.template "$OUT/deploy/"
cp supabase/schema.sql "$OUT/"
echo "$(git rev-parse --short HEAD 2>/dev/null || echo dev) $(date -u +%Y-%m-%dT%H:%MZ)" > "$OUT/VERSION"
tar -czf release/dd-book-studio-selfhost.tar.gz -C release dd-book-studio-selfhost
ls -la release/dd-book-studio-selfhost.tar.gz
