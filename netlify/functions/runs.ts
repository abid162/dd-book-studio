import { authed, body, json } from "../../src/server/http";
import { assemblyManifest, createRun, HttpError, listRuns, runAction, runDetail, runLogs } from "../../src/server/services";
import { bookConfig } from "../../src/server/config";
import { CHILD_PAGES, COVER_PAGE } from "../../src/server/types";

/**
 * GET  ?id=<run>                 detail
 * GET  ?id=<run>&logs=1[&page=n] agent log
 * GET  ?id=<run>&assemble=1      signed URLs for PDF assembly
 * GET  ?meta=1                   page options for the New run form
 * GET                            list
 * POST {name, character_id, claude_model?, pages?}     create
 * POST {id, action: start|pause|resume}                control
 */
export default authed(async (req) => {
  const u = new URL(req.url);
  if (req.method === "GET") {
    const id = u.searchParams.get("id");
    if (u.searchParams.get("meta")) {
      const cfg = bookConfig();
      return json({ child_pages: CHILD_PAGES, cover_page: COVER_PAGE, configured: [COVER_PAGE, ...cfg.pages.map((p) => p.page)], unchanged_pages: cfg.unchanged_pages });
    }
    if (!id) return json({ runs: await listRuns() });
    if (u.searchParams.get("logs")) {
      const p = u.searchParams.get("page");
      return json({ logs: await runLogs(id, p ? Number(p) : undefined) });
    }
    if (u.searchParams.get("assemble")) return json(await assemblyManifest(id));
    return json(await runDetail(id));
  }
  if (req.method === "POST") {
    const b = await body<Record<string, unknown>>(req);
    if (b.action) {
      if (!["start", "pause", "resume"].includes(String(b.action))) throw new HttpError(400, "bad action");
      await runAction(String(b.id), b.action as "start" | "pause" | "resume");
      return json(await runDetail(String(b.id)));
    }
    return json({ run: await createRun(b) }, 201);
  }
  throw new HttpError(405, "GET or POST");
});
