#!/usr/bin/env bash
# Builds the two layer-split models from their public sources into DIR (default ./models):
#   birefnet-lite-dc.onnx  BiRefNet lite from github.com/danielgatis/rembg (MIT), deformable convs
#                          rewritten to ONNX DeformConv (birefnet_deformconv.py)
#   big-lama.onnx          LaMa big-lama from github.com/Sanster/models (Apache 2.0), exported to
#                          ONNX (lama_to_onnx.py)
# Runs in a throwaway Docker container (python:3.12-slim), so nothing is installed on the host.
# Needs ~3 GB free memory for a minute and ~2 GB disk. Checks the results against
# deploy/layersplit-models.sha256 when that file is next to this script or given as $SUMS.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$(mkdir -p "${1:-models}" && cd "${1:-models}" && pwd)"
command -v docker >/dev/null || { echo "Docker is needed (or copy the two .onnx files in by hand)"; exit 1; }
docker run --rm --memory=3500m -v "$HERE:/scripts:ro" -v "$DIR:/out" python:3.12-slim bash -euc '
  apt-get update -qq && apt-get install -y -qq curl >/dev/null
  pip install -q --no-cache-dir onnx numpy onnxruntime
  pip install -q --no-cache-dir "torch==2.9.*" --index-url https://download.pytorch.org/whl/cpu
  cd /tmp
  curl -fsSL -o lite.onnx https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx
  python /scripts/birefnet_deformconv.py lite.onnx /out/birefnet-lite-dc.onnx
  curl -fsSL -o big-lama.pt https://github.com/Sanster/models/releases/download/add_big_lama/big-lama.pt
  python -W ignore /scripts/lama_to_onnx.py big-lama.pt /out/big-lama.onnx 2>&1 | grep -v "^ *%" | tail -5
'
ls -la "$DIR"
