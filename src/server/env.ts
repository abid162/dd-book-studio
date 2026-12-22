import { z } from "zod";

const bool = (v: string | undefined, d: boolean) =>
  v === undefined || v === "" ? d : ["1", "true", "yes", "on"].includes(v.toLowerCase());

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v === undefined || v === "" || Number.isNaN(n) ? d : n;
};

/** Read env lazily so scripts/tests can set process.env before first use. */
export function env() {
  const e = process.env;
  return {
    APP_PASSWORD: e.APP_PASSWORD ?? "",
    SESSION_SECRET: e.SESSION_SECRET ?? "",
    ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY ?? "",
    /** When set, Claude is called through OpenRouter's Anthropic-compatible API instead of api.anthropic.com. */
    OPENROUTER_API_KEY: e.OPENROUTER_API_KEY ?? "",
    OPENROUTER_BASE_URL: (e.OPENROUTER_BASE_URL || "https://openrouter.ai/api").replace(/\/+$/, ""),
    CLAUDE_MODEL: e.CLAUDE_MODEL || "claude-opus-5-5",
    N8N_BASE_URL: (e.N8N_BASE_URL ?? "").replace(/\/+$/, ""),
    N8N_WEBHOOK_SECRET: e.N8N_WEBHOOK_SECRET ?? "",
    /** Shared secret the shop sends (X-DD-Order-Secret) to create photo orders. Empty = order API off. */
    ORDER_API_SECRET: e.ORDER_API_SECRET ?? "",
    SUPABASE_URL: e.SUPABASE_URL ?? "",
    SUPABASE_SERVICE_KEY: e.SUPABASE_SERVICE_KEY ?? "",
    MOCK_MODE: bool(e.MOCK_MODE, true),
    MAX_PARALLEL_JOBS: num(e.MAX_PARALLEL_JOBS, 3),
    JOB_SPACING_SECONDS: num(e.JOB_SPACING_SECONDS, 20),
    /** Site URL (set by Netlify). Used to invoke background functions. */
    SITE_URL: e.URL || e.DEPLOY_URL || "",
    /** Address the app uses to call its own background handlers (self-hosted: http://127.0.0.1:<port>). */
    INTERNAL_URL: (e.INTERNAL_URL || e.URL || e.DEPLOY_URL || "").replace(/\/+$/, ""),
    /** Address users open. Decides whether the session cookie gets the Secure flag. */
    PUBLIC_URL: (e.PUBLIC_URL || e.URL || e.DEPLOY_URL || "").replace(/\/+$/, ""),
    /** Run advance() inline instead of via the background function (tests/scripts). */
    ADVANCE_INLINE: bool(e.ADVANCE_INLINE, false),
    /** Mock-only knobs (seconds), so the e2e script can run fast. */
    MOCK_N8N_MIN_S: num(e.MOCK_N8N_MIN_S, 5),
    MOCK_N8N_MAX_S: num(e.MOCK_N8N_MAX_S, 20),
    MOCK_N8N_ERROR_RATE: num(e.MOCK_N8N_ERROR_RATE, 0.1),
    /** Mock only: answer OpenAI's generic 400 to every dd-code job that still carries Claude's notes. */
    MOCK_N8N_REFUSE_NOTES: e.MOCK_N8N_REFUSE_NOTES === "true",
    /** Mock only: which credit has run out ("claude", "images", "coder", "forbidden"; comma-separated). */
    MOCK_CREDIT_OUT: e.MOCK_CREDIT_OUT ?? "",
    MOCK_CLAUDE_ACCEPT_RATE: num(e.MOCK_CLAUDE_ACCEPT_RATE, 0.8),
    MOCK_ROOT: e.MOCK_ROOT || process.cwd(),
  };
}

export const mockCreditOut = (what: "claude" | "images" | "coder" | "forbidden") => env().MOCK_CREDIT_OUT.split(",").includes(what);

/** Which Claude backend is configured: OpenRouter wins if both keys are set; none = mock. */
export function claudeProvider(): "openrouter" | "anthropic" | "mock" {
  const e = env();
  if (e.OPENROUTER_API_KEY) return "openrouter";
  if (e.ANTHROPIC_API_KEY) return "anthropic";
  return "mock";
}

/** Our model names (claude-opus-5-5) -> OpenRouter slugs (anthropic/claude-opus-5.5). Slugs pass through. */
export function openRouterModel(model: string): string {
  if (model.includes("/")) return model;
  return `anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;
}

export const SlugSchema = z
  .string()
  .min(2)
  .max(60)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase letters, digits and dashes only");
