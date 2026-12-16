/**
 * Repository interface over the 5 tables in supabase/schema.sql.
 * One interface, two implementations: Supabase (real) and a JSON file (MOCK_MODE).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "./env";
import type { AgentLog, Character, Job, JobStatus, PageRun, Run } from "./types";

/** The Supabase project also holds the old image lab's own `characters` table, so ours is prefixed. */
export const CHARACTERS_TABLE = "studio_characters";

export type NewCharacter = Omit<Character, "id" | "created_at">;
export type NewRun = Omit<Run, "id" | "created_at" | "cost_usd" | "status"> & { status?: Run["status"] };
export type NewJob = Pick<Job, "run_id" | "page" | "kind" | "job_name" | "payload">;
export type NewLog = Omit<AgentLog, "id" | "created_at">;

export interface Db {
  listCharacters(): Promise<Character[]>;
  getCharacter(id: string): Promise<Character | null>;
  getCharacterBySlug(slug: string): Promise<Character | null>;
  insertCharacter(c: NewCharacter): Promise<Character>;

  listRuns(): Promise<Run[]>;
  getRun(id: string): Promise<Run | null>;
  insertRun(r: NewRun): Promise<Run>;
  updateRun(id: string, patch: Partial<Run>): Promise<Run>;

  listPageRuns(runId: string): Promise<PageRun[]>;
  getPageRun(runId: string, page: number): Promise<PageRun | null>;
  insertPageRuns(rows: Array<Pick<PageRun, "run_id" | "page">>): Promise<void>;
  /**
   * Update a page_run. When expectedUpdatedAt is given the update only applies if the row
   * was not changed meanwhile (optimistic lock). Returns the new row or null if the lock failed.
   */
  updatePageRun(id: string, patch: Partial<PageRun>, expectedUpdatedAt?: string): Promise<PageRun | null>;

  insertJob(j: NewJob): Promise<Job>;
  updateJob(id: string, patch: Partial<Job>): Promise<Job>;
  getJobByName(name: string): Promise<Job | null>;
  listJobsByStatus(statuses: JobStatus[]): Promise<Job[]>;
  listJobsByRun(runId: string): Promise<Job[]>;
  listJobsForPage(runId: string, page: number): Promise<Job[]>;
  countJobsWithPrefix(prefix: string): Promise<number>;
  /** Most recent sent_at over all jobs (for JOB_SPACING_SECONDS). */
  lastSentAt(): Promise<string | null>;
  /** Mark still-queued jobs of a page as error (used by Reset page). */
  cancelQueuedJobs(runId: string, page: number, reason: string): Promise<number>;

  insertLog(l: NewLog): Promise<void>;
  listLogs(runId: string, page?: number, limit?: number): Promise<AgentLog[]>;
  sumCost(runId: string): Promise<number>;
}

const now = () => new Date().toISOString();
const byCreated = <T extends { created_at: string }>(a: T, b: T) => a.created_at.localeCompare(b.created_at);

// ---------------------------------------------------------------- JSON (mock)
interface JsonShape {
  characters: Character[];
  runs: Run[];
  page_runs: PageRun[];
  jobs: Job[];
  agent_log: AgentLog[];
  seq: number;
}

/** Monotonic ISO timestamps so ordering/optimistic locks are stable even within one ms. */
let lastTs = 0;
export function tick(): string {
  const t = Math.max(Date.now(), lastTs + 1);
  lastTs = t;
  return new Date(t).toISOString();
}

export class JsonDb implements Db {
  private file: string;
  constructor(dir = join(env().MOCK_ROOT, "mock-data")) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "db.json");
  }
  private load(): JsonShape {
    if (!existsSync(this.file)) return { characters: [], runs: [], page_runs: [], jobs: [], agent_log: [], seq: 0 };
    return JSON.parse(readFileSync(this.file, "utf8"));
  }
  private save(d: JsonShape) {
    const tmp = this.file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(d));
    renameSync(tmp, this.file);
  }
  private tx<T>(fn: (d: JsonShape) => T): T {
    const d = this.load();
    const r = fn(d);
    this.save(d);
    return structuredClone(r);
  }
  private read<T>(fn: (d: JsonShape) => T): T {
    return structuredClone(fn(this.load()));
  }

  async listCharacters() { return this.read((d) => [...d.characters].sort(byCreated)); }
  async getCharacter(id: string) { return this.read((d) => d.characters.find((c) => c.id === id) ?? null); }
  async getCharacterBySlug(slug: string) { return this.read((d) => d.characters.find((c) => c.slug === slug) ?? null); }
  async insertCharacter(c: NewCharacter) {
    return this.tx((d) => {
      if (d.characters.some((x) => x.slug === c.slug)) throw new Error(`duplicate key: slug ${c.slug}`);
      const row: Character = { ...c, id: randomUUID(), created_at: tick() };
      d.characters.push(row);
      return row;
    });
  }

  async listRuns() { return this.read((d) => [...d.runs].sort(byCreated).reverse()); }
  async getRun(id: string) { return this.read((d) => d.runs.find((r) => r.id === id) ?? null); }
  async insertRun(r: NewRun) {
    return this.tx((d) => {
      const row: Run = { status: "draft", cost_usd: 0, ...r, id: randomUUID(), created_at: tick() } as Run;
      d.runs.push(row);
      return row;
    });
  }
  async updateRun(id: string, patch: Partial<Run>) {
    return this.tx((d) => {
      const r = d.runs.find((x) => x.id === id);
      if (!r) throw new Error("run not found");
      Object.assign(r, patch);
      return r;
    });
  }

  async listPageRuns(runId: string) {
    return this.read((d) => d.page_runs.filter((p) => p.run_id === runId).sort((a, b) => a.page - b.page));
  }
  async getPageRun(runId: string, page: number) {
    return this.read((d) => d.page_runs.find((p) => p.run_id === runId && p.page === page) ?? null);
  }
  async insertPageRuns(rows: Array<Pick<PageRun, "run_id" | "page">>) {
    this.tx((d) => {
      for (const r of rows) {
        if (d.page_runs.some((p) => p.run_id === r.run_id && p.page === r.page)) continue;
        d.page_runs.push({
          id: randomUUID(), run_id: r.run_id, page: r.page, step: "pending", attempt: 0,
          current_gen_path: null, current_comp_path: null, current_qc_path: null, current_final_path: null,
          final_approved: false, notes: null, updated_at: tick(),
        });
      }
    });
  }
  async updatePageRun(id: string, patch: Partial<PageRun>, expectedUpdatedAt?: string) {
    return this.tx((d) => {
      const p = d.page_runs.find((x) => x.id === id);
      if (!p) throw new Error("page_run not found");
      if (expectedUpdatedAt && p.updated_at !== expectedUpdatedAt) return null;
      Object.assign(p, patch, { updated_at: tick() });
      return p;
    });
  }

  async insertJob(j: NewJob) {
    return this.tx((d) => {
      if (d.jobs.some((x) => x.job_name === j.job_name)) throw new Error(`duplicate key: job_name ${j.job_name}`);
      const row: Job = { ...j, id: randomUUID(), status: "queued", result: null, sent_at: null, finished_at: null, created_at: tick() };
      d.jobs.push(row);
      return row;
    });
  }
  async updateJob(id: string, patch: Partial<Job>) {
    return this.tx((d) => {
      const j = d.jobs.find((x) => x.id === id);
      if (!j) throw new Error("job not found");
      Object.assign(j, patch);
      return j;
    });
  }
  async getJobByName(name: string) { return this.read((d) => d.jobs.find((j) => j.job_name === name) ?? null); }
  async listJobsByStatus(statuses: JobStatus[]) {
    return this.read((d) => d.jobs.filter((j) => statuses.includes(j.status)).sort(byCreated));
  }
  async listJobsByRun(runId: string) { return this.read((d) => d.jobs.filter((j) => j.run_id === runId).sort(byCreated)); }
  async listJobsForPage(runId: string, page: number) {
    return this.read((d) => d.jobs.filter((j) => j.run_id === runId && j.page === page).sort(byCreated));
  }
  async countJobsWithPrefix(prefix: string) { return this.read((d) => d.jobs.filter((j) => j.job_name.startsWith(prefix)).length); }
  async lastSentAt() {
    return this.read((d) => d.jobs.reduce<string | null>((m, j) => (j.sent_at && (!m || j.sent_at > m) ? j.sent_at : m), null));
  }
  async cancelQueuedJobs(runId: string, page: number, reason: string) {
    return this.tx((d) => {
      let n = 0;
      for (const j of d.jobs)
        if (j.run_id === runId && j.page === page && j.status === "queued") {
          j.status = "error"; j.result = { outputs: [], error: reason }; j.finished_at = now(); n++;
        }
      return n;
    });
  }

  async insertLog(l: NewLog) {
    this.tx((d) => {
      d.seq += 1;
      d.agent_log.push({ ...l, id: d.seq, created_at: tick() });
    });
  }
  async listLogs(runId: string, page?: number, limit = 500) {
    return this.read((d) =>
      d.agent_log
        .filter((l) => l.run_id === runId && (page === undefined || l.page === page))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit),
    );
  }
  async sumCost(runId: string) {
    return this.read((d) => d.agent_log.filter((l) => l.run_id === runId).reduce((s, l) => s + Number(l.cost_usd ?? 0), 0));
  }
}

// ---------------------------------------------------------------- Supabase (real)
function must<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}
const num = <T extends { cost_usd?: unknown }>(r: T): T => ({ ...r, cost_usd: Number(r.cost_usd ?? 0) });

export class SupabaseDb implements Db {
  constructor(private sb: SupabaseClient) {}

  async listCharacters() { return must(await this.sb.from(CHARACTERS_TABLE).select("*").order("created_at")) as Character[]; }
  async getCharacter(id: string) { return must(await this.sb.from(CHARACTERS_TABLE).select("*").eq("id", id).maybeSingle()) as Character | null; }
  async getCharacterBySlug(slug: string) { return must(await this.sb.from(CHARACTERS_TABLE).select("*").eq("slug", slug).maybeSingle()) as Character | null; }
  async insertCharacter(c: NewCharacter) { return must(await this.sb.from(CHARACTERS_TABLE).insert(c).select().single()) as Character; }

  async listRuns() { return (must(await this.sb.from("runs").select("*").order("created_at", { ascending: false })) as Run[]).map(num); }
  async getRun(id: string) { const r = must(await this.sb.from("runs").select("*").eq("id", id).maybeSingle()) as Run | null; return r ? num(r) : null; }
  async insertRun(r: NewRun) { return num(must(await this.sb.from("runs").insert(r).select().single()) as Run); }
  async updateRun(id: string, patch: Partial<Run>) { return num(must(await this.sb.from("runs").update(patch).eq("id", id).select().single()) as Run); }

  async listPageRuns(runId: string) { return must(await this.sb.from("page_runs").select("*").eq("run_id", runId).order("page")) as PageRun[]; }
  async getPageRun(runId: string, page: number) {
    return must(await this.sb.from("page_runs").select("*").eq("run_id", runId).eq("page", page).maybeSingle()) as PageRun | null;
  }
  async insertPageRuns(rows: Array<Pick<PageRun, "run_id" | "page">>) {
    must(await this.sb.from("page_runs").upsert(rows, { onConflict: "run_id,page", ignoreDuplicates: true }));
  }
  async updatePageRun(id: string, patch: Partial<PageRun>, expectedUpdatedAt?: string) {
    let q = this.sb.from("page_runs").update({ ...patch, updated_at: now() }).eq("id", id);
    if (expectedUpdatedAt) q = q.eq("updated_at", expectedUpdatedAt);
    const rows = must(await q.select()) as PageRun[];
    return rows[0] ?? null;
  }

  async insertJob(j: NewJob) { return must(await this.sb.from("jobs").insert(j).select().single()) as Job; }
  async updateJob(id: string, patch: Partial<Job>) { return must(await this.sb.from("jobs").update(patch).eq("id", id).select().single()) as Job; }
  async getJobByName(name: string) { return must(await this.sb.from("jobs").select("*").eq("job_name", name).maybeSingle()) as Job | null; }
  async listJobsByStatus(statuses: JobStatus[]) { return must(await this.sb.from("jobs").select("*").in("status", statuses).order("created_at")) as Job[]; }
  async listJobsByRun(runId: string) { return must(await this.sb.from("jobs").select("*").eq("run_id", runId).order("created_at")) as Job[]; }
  async listJobsForPage(runId: string, page: number) {
    return must(await this.sb.from("jobs").select("*").eq("run_id", runId).eq("page", page).order("created_at")) as Job[];
  }
  async countJobsWithPrefix(prefix: string) {
    const res = await this.sb.from("jobs").select("id", { count: "exact", head: true }).like("job_name", `${prefix}%`);
    if (res.error) throw new Error(res.error.message);
    return res.count ?? 0;
  }

  async lastSentAt() {
    const rows = must(await this.sb.from("jobs").select("sent_at").not("sent_at", "is", null).order("sent_at", { ascending: false }).limit(1)) as Array<{ sent_at: string }>;
    return rows[0]?.sent_at ?? null;
  }
  async cancelQueuedJobs(runId: string, page: number, reason: string) {
    const rows = must(
      await this.sb.from("jobs").update({ status: "error", result: { outputs: [], error: reason }, finished_at: now() })
        .eq("run_id", runId).eq("page", page).eq("status", "queued").select("id"),
    ) as unknown[];
    return rows.length;
  }

  async insertLog(l: NewLog) { must(await this.sb.from("agent_log").insert(l)); }
  async listLogs(runId: string, page?: number, limit = 500) {
    let q = this.sb.from("agent_log").select("*").eq("run_id", runId);
    if (page !== undefined) q = q.eq("page", page);
    return must(await q.order("id", { ascending: false }).limit(limit)) as AgentLog[];
  }
  async sumCost(runId: string) {
    const rows = must(await this.sb.from("agent_log").select("cost_usd").eq("run_id", runId)) as Array<{ cost_usd: number | null }>;
    return rows.reduce((s, r) => s + Number(r.cost_usd ?? 0), 0);
  }
}

let sbClient: SupabaseClient | null = null;
export function supabase(): SupabaseClient {
  const e = env();
  if (!e.SUPABASE_URL || !e.SUPABASE_SERVICE_KEY) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_KEY not set");
  sbClient ??= createClient(e.SUPABASE_URL, e.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
  return sbClient;
}

let dbInstance: Db | null = null;
export function db(): Db {
  dbInstance ??= env().MOCK_MODE ? new JsonDb() : new SupabaseDb(supabase());
  return dbInstance;
}
