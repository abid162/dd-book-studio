/**
 * MOCK_MODE only. `netlify dev` does not run scheduled functions on its own, so the UI calls
 * this every few seconds while a run is open: finishes due mock n8n jobs and runs the
 * dispatcher once (without sleeping).
 */
import { authed, json } from "../../src/server/http";
import { env } from "../../src/server/env";
import { dispatch } from "../../src/server/dispatcher";

export default authed(async () => {
  if (!env().MOCK_MODE) return json({ error: "only in MOCK_MODE" }, 404);
  return json(await dispatch({ allowSleep: false }));
});
