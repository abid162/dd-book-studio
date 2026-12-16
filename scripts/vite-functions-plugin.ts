/**
 * Dev-only fallback for when the Netlify CLI is not available: serves /.netlify/functions/<name>
 * from netlify/functions/<name>.ts inside the Vite dev server (`npm run dev:local`).
 * Background functions (-background) answer 202 and keep running, like on Netlify.
 * Scheduled functions are not fired (in MOCK_MODE the UI calls mock-tick instead).
 */
import type { Plugin, ViteDevServer } from "vite";
import { loadEnv } from "vite";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function netlifyFunctions(): Plugin {
  return {
    name: "dd-local-netlify-functions",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      const env = loadEnv("development", process.cwd(), "");
      for (const [k, v] of Object.entries(env)) process.env[k] ??= v;
      process.env.URL ??= `http://localhost:${server.config.server.port ?? 5173}`;
      server.middlewares.use(async (req, res, next) => {
        const m = /^\/\.netlify\/functions\/([\w-]+)/.exec(req.url ?? "");
        if (!m) return next();
        const file = join(process.cwd(), "netlify/functions", `${m[1]}.ts`);
        if (!existsSync(file)) { res.statusCode = 404; return res.end("no such function"); }
        try {
          const mod = await server.ssrLoadModule(file);
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const host = req.headers.host ?? "localhost";
          const request = new Request(`http://${host}${req.url}`, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks),
          });
          if (m[1].endsWith("-background")) {
            res.statusCode = 202; res.end();
            Promise.resolve(mod.default(request)).catch((e: unknown) => console.error(m[1], e));
            return;
          }
          const response: Response = await mod.default(request);
          res.statusCode = response.status;
          response.headers.forEach((v, k) => res.setHeader(k, v));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (err) {
          console.error(err);
          res.statusCode = 500; res.end(String(err));
        }
      });
    },
  };
}
