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
cp deploy/layersplit-install.sh deploy/dd-layersplit.service deploy/layersplit-models.sha256 "$OUT/deploy/"
# layer-split worker: its bundle plus ONNX Runtime for Linux x64 (CPU only, no CUDA files)
LS="$OUT/layersplit"; ORT=node_modules/onnxruntime-node; BIN=bin/napi-v6/linux/x64
mkdir -p "$LS/node_modules/onnxruntime-node/$BIN"
cp dist-server/layersplit.mjs "$LS/"
printf '{ "name": "dd-layersplit", "private": true, "type": "module" }\n' > "$LS/package.json"
cp -a "$ORT/package.json" "$ORT/dist" "$LS/node_modules/onnxruntime-node/"
cp "$ORT/$BIN/onnxruntime_binding.node" "$ORT/$BIN/libonnxruntime.so.1" "$ORT/$BIN/libonnxruntime_providers_shared.so" "$LS/node_modules/onnxruntime-node/$BIN/"
cp -a node_modules/onnxruntime-common "$LS/node_modules/"
cp supabase/schema.sql "$OUT/"
mkdir -p "$OUT/scripts/models"; cp scripts/models/build-models.sh scripts/models/birefnet_deformconv.py scripts/models/lama_to_onnx.py "$OUT/scripts/models/"
echo "$(git rev-parse --short HEAD 2>/dev/null || echo dev) $(date -u +%Y-%m-%dT%H:%MZ)" > "$OUT/VERSION"
tar -czf release/dd-book-studio-selfhost.tar.gz -C release dd-book-studio-selfhost
ls -la release/dd-book-studio-selfhost.tar.gz
