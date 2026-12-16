import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { ErrorBox, Logo } from "../components/ui";
import { ArrowRight, Loader2 } from "lucide-react";

export default function Login() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api("auth-login", { json: { password } });
      await qc.invalidateQueries({ queryKey: ["auth"] });
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="brand-ground flex min-h-screen flex-col items-center justify-center px-5 py-12">
      <div className="mb-10"><Logo size={34} /></div>
      <form onSubmit={submit} className="w-full max-w-[380px] rounded-2xl border border-ink-700 bg-ink-900/90 p-8">
        <h1 className="text-[22px] font-semibold">Sign in to Book Studio</h1>
        <p className="mt-1.5 text-[14px] text-ink-300">Production dashboard for "The Well ___ Built" storybooks.</p>
        <div className="mt-7">
          <label className="label" htmlFor="pw">Team password</label>
          <input id="pw" type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="current-password" />
        </div>
        <div className="mt-4"><ErrorBox error={error} /></div>
        <button className="btn-primary mt-2 h-11 w-full" disabled={busy || !password}>
          {busy ? <><Loader2 className="size-4 animate-spin" aria-hidden="true" /> Signing in</> : <>Sign in <ArrowRight className="size-4" aria-hidden="true" /></>}
        </button>
      </form>
      <p className="mt-8 text-[12px] text-ink-400">Cleartwo · AI & Automation</p>
    </div>
  );
}
