import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleDollarSign } from "lucide-react";
import { age, api } from "../lib/api";
import { ErrorBox } from "./ui";

interface Hold { since: string; needs: string[]; reason: string; last_check_at: string | null; next_check_at: string; testing: boolean }
interface CreditInfo { hold: Hold | null }

export function useCreditHold(): Hold | null {
  const q = useQuery({ queryKey: ["credit"], queryFn: () => api<CreditInfo>("credit"), refetchInterval: 15_000 });
  return q.data?.hold ?? null;
}

/** A running book or build shows "Waiting for credit" while the hold is on. */
export function useRunBadge(): (status: string) => string {
  const hold = useCreditHold();
  return (status) => (hold && status === "running" ? "waiting_credit" : status);
}

export function CreditBanner() {
  const hold = useCreditHold();
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api<CreditInfo>("credit", { json: { action: "check" } }),
    onSuccess: (d) => { qc.setQueryData(["credit"], d); qc.invalidateQueries({ queryKey: ["runs"] }); },
  });
  if (!hold) return null;
  const openAiOnly = hold.needs.length === 1 && hold.needs[0] === "coder";
  const [name, url] = openAiOnly
    ? ["OpenAI", "https://platform.openai.com/settings/organization/billing"]
    : ["OpenRouter", "https://openrouter.ai/settings/credits"];
  return (
    <section role="status" className="mb-6 flex flex-wrap items-start gap-x-5 gap-y-3 rounded-lg border border-warn/40 bg-warn/10 p-4">
      <CircleDollarSign className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-72 text-[14px] leading-relaxed text-ink-200">
        <p className="font-semibold text-warn">Out of {name} credit. All books are paused.</p>
        <p>
          Top up at <a className="link" href={url} target="_blank" rel="noreferrer">{name}</a>{openAiOnly ? "" : <>, or raise the <a className="link" href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">key's limit</a></>}. The books then carry on by themselves within about 10 minutes. No tries are used up while they wait.
        </p>
        <p className="mt-1 text-[12px] break-words text-ink-400">
          Paused {age(hold.since)} ago. {hold.testing ? "Testing now with one job." : hold.last_check_at ? `Last checked ${age(hold.last_check_at)} ago.` : ""} Message: {hold.reason}
        </p>
        {check.error ? <div className="mt-2"><ErrorBox error={check.error} /></div> : null}
      </div>
      <button className="btn" disabled={check.isPending || hold.testing} onClick={() => check.mutate()}>{check.isPending ? "Checking" : hold.testing ? "Testing" : "Check now"}</button>
    </section>
  );
}
