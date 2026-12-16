import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { ErrorBox } from "../components/ui";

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
    <div className="flex min-h-screen items-center justify-center">
      <form onSubmit={submit} className="card w-80 space-y-4 p-6">
        <div>
          <h1 className="text-lg font-semibold">DD Book Studio</h1>
          <p className="text-sm text-slate-500">"The Well ___ Built" production dashboard</p>
        </div>
        <div>
          <label className="label" htmlFor="pw">Password</label>
          <input id="pw" type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        </div>
        <ErrorBox error={error} />
        <button className="btn-primary w-full justify-center" disabled={busy || !password}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}
