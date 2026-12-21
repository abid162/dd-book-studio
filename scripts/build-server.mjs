// Bundles the self-hosted Node server (server/node.ts + all function handlers + dependencies)
// into one file, dist-server/server.mjs, so the server needs no node_modules.
// Also bundles the layer-split worker (server/layersplit.ts) into dist-server/layersplit.mjs; its
// one native dependency, onnxruntime-node, stays outside and ships next to it (deploy/package.sh).
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  legalComments: "none",
  // some CommonJS dependencies call require(); give them one inside the ESM bundle
  // and __dirname / __filename, which some (libheif's emscripten glue) read at load time
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);",
  },
  logLevel: "info",
};

await build({ ...common, entryPoints: ["server/node.ts"], outfile: "dist-server/server.mjs" });
await build({ ...common, entryPoints: ["server/layersplit.ts"], outfile: "dist-server/layersplit.mjs", external: ["onnxruntime-node"] });
