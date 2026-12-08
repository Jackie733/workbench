import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api } from "./api.ts";
import { CenterStage } from "./components/v7/CenterStage.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./components/v7/Modals.tsx";
import { RightPanel } from "./components/v7/RightPanel.tsx";
import { Sidebar } from "./components/v7/Sidebar.tsx";
import { connectWorkbenchWs, queryClient, useAuthQuery, useHubStateQuery } from "./queries.ts";
import { useUiStore } from "./stores/uiStore.ts";

function LoginGate({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onLoggedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-dvh w-screen items-center justify-center bg-background p-4">
      <form onSubmit={(e) => void submit(e)} className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-border bg-card p-6 shadow-sm">
        <h1 className="text-base font-semibold text-foreground">Workbench 登录</h1>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="请输入局域网访问密码"
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-ring"
        />
        {error && <div className="text-xs text-red-500">{error}</div>}
        <button
          type="submit"
          disabled={busy || !password}
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {busy ? "验证中..." : "登录"}
        </button>
      </form>
    </div>
  );
}

function WorkbenchShell() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const toast = useUiStore((s) => s.toast);
  const clearToast = useUiStore((s) => s.clearToast);

  const { data: auth, refetch: refetchAuth } = useAuthQuery();
  const authed = !auth || !auth.required || auth.authenticated;
  const { data: hub } = useHubStateQuery(authed);

  useEffect(() => {
    if (!authed) return;
    return connectWorkbenchWs();
  }, [authed]);

  useEffect(() => {
    if (hub?.hubMode && !activeProjectId && hub.activeProjectId) {
      setActiveProjectId(hub.activeProjectId);
    }
  }, [activeProjectId, hub?.activeProjectId, hub?.hubMode, setActiveProjectId]);

  if (auth?.required && !auth.authenticated) {
    return <LoginGate onLoggedIn={() => void refetchAuth()} />;
  }

  return (
    <div className="flex h-dvh w-screen overflow-hidden bg-background text-foreground">
      <Sidebar />
      <CenterStage />
      <RightPanel />
      <AddProjectModal />
      <ProjectSettingsModal />

      {toast && (
        <div
          role="status"
          onClick={clearToast}
          className={`fixed right-5 bottom-5 z-50 cursor-pointer rounded-xl border px-3.5 py-2 text-xs font-medium shadow-lg ${
            toast.tone === "error"
              ? "border-red-500/40 bg-red-600 text-white"
              : toast.tone === "success"
                ? "border-emerald-500/40 bg-emerald-600 text-white"
                : "border-border bg-popover text-foreground"
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <WorkbenchShell />
    </QueryClientProvider>
  );
}

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
