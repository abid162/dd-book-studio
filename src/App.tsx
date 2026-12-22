import { useEffect } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./lib/api";
import Login from "./pages/Login";
import Characters from "./pages/Characters";
import PhotoBuilds, { PhotoBuildDetail } from "./pages/PhotoBuilds";
import Runs from "./pages/Runs";
import RunDetail from "./pages/RunDetail";
import Compare from "./pages/Compare";
import Settings from "./pages/Settings";
import { Logo } from "./components/ui";
import { CreditBanner } from "./components/credit";
import { BookOpen, Camera, Columns2, LogOut, SlidersHorizontal, Users } from "lucide-react";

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

  if (auth.isLoading) return <div className="flex min-h-screen items-center justify-center"><Logo /></div>;
  if (!auth.data?.authed) return <Login />;

  const logout = async () => {
    await api("auth-login", { method: "DELETE" });
    qc.setQueryData(["auth"], { authed: false });
  };
  const nav = [
    { to: "/runs", label: "Runs", icon: BookOpen },
    { to: "/characters", label: "Characters", icon: Users },
    { to: "/photo", label: "From photos", icon: Camera },
    { to: "/compare", label: "Compare", icon: Columns2 },
    { to: "/settings", label: "Settings", icon: SlidersHorizontal },
  ];
  const link = ({ isActive }: { isActive: boolean }) =>
    `flex h-10 items-center gap-3 rounded-lg px-3 text-[14px] font-medium transition-colors duration-150 ${isActive ? "bg-c2-500/10 text-c2-400" : "text-ink-300 hover:bg-ink-800 hover:text-ink-50"}`;
  const modeFlags = (
    <>
      {auth.data.mock && <span className="inline-flex h-6 items-center rounded-full bg-warn/10 px-2.5 text-[11px] font-semibold text-warn">Mock mode</span>}
      {auth.data.claude_mock && <span className="inline-flex h-6 items-center rounded-full bg-warn/10 px-2.5 text-[11px] font-semibold text-warn">Claude mocked</span>}
    </>
  );
  return (
    <div className="min-h-screen md:grid md:grid-cols-[248px_1fr]">
      <aside className="sticky top-0 z-30 flex items-center gap-2 border-b border-ink-700 bg-ink-900 px-4 py-3 md:h-screen md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:px-4 md:py-6">
        <div className="mr-auto md:mr-0 md:mb-10 md:px-2">
          <Logo />
          <p className="mt-1.5 hidden pl-[38px] text-[12px] text-ink-400 md:block">Book Studio</p>
        </div>
        <nav className="flex gap-1 md:flex-col" aria-label="Main">
          {nav.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} className={link} title={label}>
              <Icon className="size-[18px] shrink-0" aria-hidden="true" />
              <span className="hidden md:inline">{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="hidden flex-wrap gap-1.5 md:mt-auto md:mb-4 md:flex md:px-2">{modeFlags}</div>
        <button className="btn-ghost h-10 !justify-start !rounded-lg !px-3 font-medium md:w-full" onClick={logout}>
          <LogOut className="size-[18px]" aria-hidden="true" /><span className="hidden md:inline">Log out</span>
        </button>
      </aside>
      <main className="min-w-0 px-5 py-8 md:px-10 md:py-10">
        <div className="mb-4 flex gap-1.5 md:hidden">{modeFlags}</div>
        <div className="mx-auto max-w-[1480px]">
        <CreditBanner />
        <Routes>
          <Route path="/" element={<Navigate to="/runs" replace />} />
          <Route path="/runs" element={<Runs />} />
          <Route path="/runs/:id" element={<RunDetail mock={!!auth.data.mock} />} />
          <Route path="/characters" element={<Characters />} />
          <Route path="/photo" element={<PhotoBuilds />} />
          <Route path="/photo/:id" element={<PhotoBuildDetail />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/runs" replace />} />
        </Routes>
        </div>
      </main>
    </div>
  );
}
