import { useEffect } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./lib/api";
import Login from "./pages/Login";
import Characters from "./pages/Characters";
import Runs from "./pages/Runs";
import RunDetail from "./pages/RunDetail";
import Compare from "./pages/Compare";
import Settings from "./pages/Settings";

export interface AuthInfo { authed: boolean; mock?: boolean; claude_mock?: boolean }

export function useAuth() {
  return useQuery<AuthInfo>({
    queryKey: ["auth"],
    queryFn: () => api<AuthInfo>("auth-check").catch(() => ({ authed: false })),
    staleTime: 60_000,
  });
}

export default function App() {
  const auth = useAuth();
  const qc = useQueryClient();
  useEffect(() => {
    const h = () => qc.setQueryData(["auth"], { authed: false });
    window.addEventListener("dd:unauthorized", h);
    return () => window.removeEventListener("dd:unauthorized", h);
  }, [qc]);

  if (auth.isLoading) return <div className="p-10 text-slate-500">Loading…</div>;
  if (!auth.data?.authed) return <Login />;

  const link = ({ isActive }: { isActive: boolean }) =>
    `rounded-md px-3 py-1.5 text-sm font-medium ${isActive ? "bg-blue-50 text-blue-700" : "text-slate-600 hover:bg-slate-100"}`;
  const logout = async () => {
    await api("auth-login", { method: "DELETE" });
    qc.setQueryData(["auth"], { authed: false });
  };
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-[1600px] items-center gap-2 px-6 py-3">
          <span className="mr-4 font-semibold text-slate-900">DD Book Studio</span>
          <NavLink to="/runs" className={link}>Runs</NavLink>
          <NavLink to="/characters" className={link}>Characters</NavLink>
          <NavLink to="/compare" className={link}>Compare</NavLink>
          <NavLink to="/settings" className={link}>Settings</NavLink>
          <div className="ml-auto flex items-center gap-2">
            {auth.data.mock && <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">MOCK MODE</span>}
            {auth.data.claude_mock && <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">Claude mocked (no API key)</span>}
            <button className="btn-xs" onClick={logout}>Log out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1600px] px-6 py-6">
        <Routes>
          <Route path="/" element={<Navigate to="/runs" replace />} />
          <Route path="/runs" element={<Runs />} />
          <Route path="/runs/:id" element={<RunDetail mock={!!auth.data.mock} />} />
          <Route path="/characters" element={<Characters />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/runs" replace />} />
        </Routes>
      </main>
    </div>
  );
}
