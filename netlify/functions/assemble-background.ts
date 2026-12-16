/** Optional server-side PDF assembly (the UI assembles in the browser by default). */
import { isAuthed } from "../../src/server/http";
import { assembleServerSide } from "../../src/server/pdf";

export default async (req: Request) => {
  if (!(await isAuthed(req))) return;
  const { run_id } = (await req.json()) as { run_id: string };
  await assembleServerSide(run_id);
};
