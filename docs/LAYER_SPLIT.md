# Open-source layer split (replaces the Canva layers per page)

Pages with `"layers": "open"` in `config/pages.json` (page 5 today) don't use the Canva-made
`01-clean-plate.png` / `02-child.png` / `gen_input.png`. Their layers come from two open-source
models running on the server's CPU:

| Layer | Made by | Used for |
|---|---|---|
| Characters (`characters.png`) | BiRefNet (MIT), light version | the old layer the swap replaces; gen_input is it on white |
| Background (`plate.png`) | LaMa big-lama (Apache 2.0), fills where the characters were | the clean plate under the new characters |
| Text | the book PDF's own live text | stays live in the PDF, never baked into an image |

They are made once per page, the first time a run reaches the page (about 35 s on 2 cores), and kept
in `pipeline-runs/layers/<book>/page-NN/`. **Settings → Open-source layers** shows them and has
**Split again**.

In the finished PDF the page is three layers: the art, the live text, and the PDF's front copy of the
art whose soft mask is a fresh BiRefNet cut-out of the characters on the finished page (made when the
page's final is locked, or on the next **Assemble PDF** for runs that finished earlier). So the
characters always stand in front of the lettering, and the InDesign mask is replaced, not patched.
Only pages that have such a front copy (5 and 7 in Book One) get it; on other pages the text stays
on top, and assembly says so in its log.

**Add a page:** add `"layers": "open"` to that page in `config/pages.json` and deploy.

## The worker (`dd-layersplit`)

A separate service, `server/layersplit.ts` (bundled to `layersplit/layersplit.mjs` in the selfhost
package with ONNX Runtime for Linux x64), on `127.0.0.1:5177`. The dashboard calls it at
`LAYERSPLIT_URL` (default `http://127.0.0.1:5177`).

- One job at a time, the model is loaded per job and freed after it. Idle: ~0.3 GB.
- Peak while a job runs: ~1.8 GB (BiRefNet), ~1 GB (LaMa). Measured on 2 cores: cut-out 13 s, fill 20 s.
- systemd limits: `MemoryMax=2600M`, `CPUQuota=180%`, `Nice=10`. If it ever runs out, only the worker
  restarts; the dashboard, n8n and the other sites are not touched.
- Needs a box with ~2 GB free while a job runs (3.8 GB total works; 8 GB is comfortable).

### Models

Both are converted once from their public releases (scripts in `scripts/models/`):

- `birefnet-lite-dc.onnx`: BiRefNet general lite from github.com/danielgatis/rembg. The stock ONNX
  spells out its deformable convolutions as huge gather graphs (6.7 GB of memory at 1024x1024).
  `birefnet_deformconv.py` swaps them for ONNX's `DeformConv` op: same output (max probability
  difference 2e-5), 1.8 GB, twice as fast. On page 5 it matches the designer's own mask at 99.2% IoU
  (the full BiRefNet: 99.3%, at 4 GB).
- `big-lama.onnx`: LaMa from github.com/Sanster/models (TorchScript), exported with `lama_to_onnx.py`
  (Fourier units written with the ONNX DFT op, dynamic size). Max difference to TorchScript 7e-5.
  It works at half size (long edge capped at 800 px): ~1 GB instead of ~6 GB at full size, and big
  holes get better structure.

Checksums: `deploy/layersplit-models.sha256`.

### Install / update

```bash
# models: copy the two .onnx files to the server first (e.g. /root/layersplit-models), then
sudo bash deploy/layersplit-install.sh --models /root/layersplit-models
# or build them on the server from GitHub (Docker, ~3 GB RAM for a minute):
sudo bash deploy/layersplit-install.sh --build-models
```

`deploy/update.sh` also updates the worker's code when it is installed. Check it with
`curl -s 127.0.0.1:5177/health` and `journalctl -u dd-layersplit -f`.

### Test

`LAYERSPLIT_URL=http://127.0.0.1:5177 npm run test:layersplit -- <page-5 art> <book.pdf> <out-dir>`
makes page 5's layers, a front mask and a one-page assembly from the real book PDF. Without
`LAYERSPLIT_URL` (mock mode) it uses a stand-in instead of the models.
