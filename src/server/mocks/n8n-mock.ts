/**
 * Mock n8n: accepts jobs and, 5-20 s later (MOCK_N8N_MIN_S..MAX_S), writes status done with
 * outputs (copies of the input with a label drawn on them) or error (~10%, MOCK_N8N_ERROR_RATE).
 * Completion is applied by mockN8nTick(), which the dispatcher / mock-tick function call.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { env, mockCreditOut } from "../env";
import { db, tick } from "../db";
import { mockCopy, mockFsPath, mockWrite } from "../storage";
import { decodeImage, encodePng, fillRect, labelImage, resize, type RGBA } from "../image";
import type { Job } from "../types";

interface Pending { job_name: string; due_at: number; fail: boolean }

function queueFile() {
  const dir = join(env().MOCK_ROOT, "mock-data");
  mkdirSync(dir, { recursive: true });
  return join(dir, "n8n-queue.json");
}
function loadQ(): Pending[] { const f = queueFile(); return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; }
function saveQ(q: Pending[]) { const f = queueFile(); writeFileSync(f + ".tmp", JSON.stringify(q)); renameSync(f + ".tmp", f); }

export function mockN8nAccept(job: Job) {
  const e = env();
  const delay = (e.MOCK_N8N_MIN_S + Math.random() * Math.max(0, e.MOCK_N8N_MAX_S - e.MOCK_N8N_MIN_S)) * 1000;
  const q = loadQ();
  q.push({ job_name: job.job_name, due_at: Date.now() + delay, fail: Math.random() < e.MOCK_N8N_ERROR_RATE });
  saveQ(q);
}

/** Completes every due mock job. Returns the number of jobs finished. */
export async function mockN8nTick(): Promise<number> {
  const q = loadQ();
  const due = q.filter((p) => p.due_at <= Date.now());
  if (!due.length) return 0;
  saveQ(q.filter((p) => p.due_at > Date.now()));
  let n = 0;
  for (const p of due) {
    const job = await db().getJobByName(p.job_name);
    if (!job || !["sent", "running"].includes(job.status)) continue;
    const finished_at = tick();
    const m = ((job.payload as Record<string, unknown>)._meta ?? {}) as Record<string, unknown>;
    if (env().MOCK_N8N_REFUSE_NOTES && job.kind === "code" && !m.plain_template) {
      const error = 'coder failed: 400 {"error":{"message":"There was an issue with your request. Please check your inputs and try again","type":"invalid_request_error","param":null,"code":null}}';
      await db().updateJob(job.id, { status: "error", result: { outputs: [], error }, finished_at });
      n++;
      continue;
    }
    const noCredit = job.kind === "code"
      ? mockCreditOut("coder") && 'coder failed: status=429 {"message":"You exceeded your current quota, please check your plan and billing details.","code":"insufficient_quota"}'
      : job.kind !== "store" && (mockCreditOut("images") ? 'QC returned no text: {"message":"Payment required - perhaps check your payment details?","name":"NodeApiError"}'
        : mockCreditOut("forbidden") && 'OpenRouter returned no image: {"message":"Forbidden - perhaps check your credentials?","name":"NodeApiError"}');
    if (noCredit) {
      await db().updateJob(job.id, { status: "error", result: { outputs: [], error: noCredit }, finished_at });
      n++;
      continue;
    }
    if (p.fail) {
      await db().updateJob(job.id, { status: "error", result: { outputs: [], error: "(mock) simulated n8n/OpenAI failure" }, finished_at });
      n++;
      continue;
    }
    try {
      const result = runMockJob(job);
      await db().updateJob(job.id, { status: "done", result, finished_at });
    } catch (err) {
      await db().updateJob(job.id, { status: "error", result: { outputs: [], error: `(mock) ${(err as Error).message}` }, finished_at });
    }
    n++;
  }
  return n;
}

const load = (path: string): RGBA => decodeImage(new Uint8Array(readFileSync(mockFsPath(path))));
const tag = (job: Job) => job.job_name.toUpperCase();

function runMockJob(job: Job) {
  const pl = job.payload as Record<string, unknown>;
  switch (job.kind) {
    case "generate": {
      const inputs = pl.input_paths as string[];
      const [w, h] = String(pl.size).split("x").map(Number);
      const out = labelImage(resize(load(inputs[0]), w, h), ["MOCK GENERATE", tag(job), `${inputs.length} INPUTS`]);
      // character builds: the "new head" is a brown block where the template's head is
      if (/_body_r\d+_v\d+$/.test(job.job_name)) fillRect(out, Math.round(w * 0.42), Math.round(h * 0.1), Math.round(w * 0.16), Math.round(h * 0.12), [120, 80, 60]);
      const path = `${pl.output_prefix}.png`;
      mockWrite(path, encodePng(out));
      return { outputs: [{ path, kind: "image" }] };
    }
    case "code": {
      const inputs = pl.input_paths as string[];
      const original = load(inputs[0]);
      const gen = load(inputs[4]);
      const comp = pasteKeyed(original, gen);
      const prefix = String(pl.output_prefix);
      const compPath = `${prefix}_composite.png`;
      const checkPath = `${prefix}_check.png`;
      const logPath = `${prefix}_log.txt`;
      mockWrite(compPath, encodePng(labelImage(comp, ["MOCK COMPOSITE", tag(job)])));
      mockWrite(checkPath, encodePng(resize(comp, Math.round(comp.width / 2), Math.round(comp.height / 2))));
      const text = "(mock) Cut out the character, aligned to the gen_input layer, rebuilt the old alpha area from the clean plate, placed the cut-out, added contact shadows. No issues.";
      mockWrite(logPath, new TextEncoder().encode(text));
      return { outputs: [{ path: compPath, kind: "image" }, { path: checkPath, kind: "image" }, { path: logPath, kind: "text" }], text };
    }
    case "qc": {
      const pool = [
        "Faint white fringe along the left edge of the hair/headscarf.",
        "Contact shadow under the shoes is missing; the character floats slightly.",
        "Rim light on the character is weaker than on the bear.",
        "The curls at the neck look blurry.",
        "Image resolution is below 300 dpi at print size.",
      ];
      const k = 1 + Math.floor(Math.random() * 3);
      const picked = [...pool].sort(() => Math.random() - 0.5).slice(0, k);
      const text = `QC REPORT (mock) for ${job.job_name}\n${picked.map((f, i) => `${i + 1}. ${f}`).join("\n")}\nOverall: minor issues.`;
      const path = `${pl.output_prefix}_qc.txt`;
      mockWrite(path, new TextEncoder().encode(text));
      return { outputs: [{ path, kind: "text" }], text };
    }
    case "store": {
      const files = pl.files as Array<{ from_path: string; to_path: string }>;
      for (const f of files) mockCopy(f.from_path, f.to_path);
      return { outputs: files.map((f) => ({ path: f.to_path, kind: "image" })) };
    }
  }
}

/** Paste the generated layer (white keyed out) over the centre of the page. */
function pasteKeyed(page: RGBA, layer: RGBA): RGBA {
  const out: RGBA = { width: page.width, height: page.height, data: new Uint8Array(page.data) };
  const th = Math.round(page.height * 0.7);
  const tw = Math.round((layer.width / layer.height) * th);
  const small = resize(layer, tw, th);
  const ox = Math.round((page.width - tw) / 2), oy = page.height - th - Math.round(page.height * 0.05);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) {
      const si = (y * tw + x) * 4;
      const r = small.data[si], g = small.data[si + 1], b = small.data[si + 2];
      if (r > 235 && g > 235 && b > 235) continue;
      const px = ox + x, py = oy + y;
      if (px < 0 || py < 0 || px >= page.width || py >= page.height) continue;
      const di = (py * page.width + px) * 4;
      out.data[di] = r; out.data[di + 1] = g; out.data[di + 2] = b; out.data[di + 3] = 255;
    }
  return out;
}
