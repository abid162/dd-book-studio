// Bundles the self-hosted Node server (server/node.ts + all function handlers + dependencies)
// into one file, dist-server/server.mjs, so the server needs no node_modules.
import { build } from "esbuild";

await build({
  entryPoints: ["server/node.ts"],
  outfile: "dist-server/server.mjs",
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
});
