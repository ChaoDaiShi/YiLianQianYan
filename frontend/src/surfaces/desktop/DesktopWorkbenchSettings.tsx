import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { AppWindow, Monitor, RotateCcw } from "lucide-react";
import { Button, ConfirmDialog } from "../../components/ui";
import {
  getSnapshot,
  getWindowState,
  resetLayout,
  setWorkbenchMonitor,
  setWorkbenchOpen,
  WORKBENCH_SIGNALS,
  type Snapshot,
  type WindowState,
} from "./desktopWorkbenchApi";

export default function DesktopWorkbenchSettings() {
  const [state, setState] = useState<WindowState | null>(null);
  const [layout, setLayout] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [epoch, setEpoch] = useState(0);
  const current = useRef(true);
  useEffect(() => {
    current.current = true;
    let alive = true;
    let sequence = 0;
    async function sync() {
      const n = ++sequence;
      try {
        const [windowState, snapshot] = await Promise.all([getWindowState(), getSnapshot()]);
        if (alive && n === sequence) {
          setState(windowState);
          setLayout(snapshot);
          setError("");
        }
      } catch (e) {
        if (alive && n === sequence) setError(String(e));
      }
    }
    void sync();
    const unsubscribe = listen("desktop-workbench:changed", () => void sync());
    const channel = new BroadcastChannel(WORKBENCH_SIGNALS);
    channel.onmessage = ({ data }) => {
      if (data?.kind === "scope") {
        setLayout(null);
        setNotice("");
        setConfirm(false);
        void sync();
      } else if (data?.kind === "saved") void sync();
    };
    window.addEventListener("focus", sync);
    return () => {
      alive = false;
      current.current = false;
      channel.close();
      window.removeEventListener("focus", sync);
      void unsubscribe.then((fn) => fn()).catch(() => undefined);
    };
  }, [epoch]);
  async function update(action: () => Promise<unknown>, success?: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (current.current) {
        if (success) setNotice(success);
        setEpoch((n) => n + 1);
      }
    } catch (e) {
      if (current.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current.current) setBusy(false);
    }
  }
  return (
    <section aria-label="桌面布局" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 font-semibold">
            <AppWindow size={18} />
            桌面工作台
          </h3>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            {state ? (state.open ? "桌面卡片已显示" : "桌面卡片已关闭") : "正在读取桌面卡片状态"}
            {layout && ` · ${layout.layout.pages.length} 个桌面页`}
          </p>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            按 <kbd>Win+D</kbd> 查看并切换桌面页。
          </p>
        </div>
        {!state?.open && (
          <Button size="sm" disabled={busy || !state} onClick={() => void update(() => setWorkbenchOpen(true))}>
            显示桌面卡片
          </Button>
        )}
      </div>
      <label className="block text-sm">
        <span className="flex items-center gap-2">
          <Monitor size={15} />
          工作台显示器
        </span>
        <select
          className="ui-input mt-2 w-full"
          aria-label="工作台显示器"
          value={state?.preferredMonitorId ?? ""}
          disabled={!state || busy}
          onChange={(e) => {
            const id = e.target.value;
            void update(() => setWorkbenchMonitor(id || null));
          }}
        >
          <option value="">自动选择</option>
          {state?.preferredMonitorId && !state.monitors.some((m) => m.id === state.preferredMonitorId) && (
            <option value={state.preferredMonitorId}>原显示器已断开</option>
          )}
          {state?.monitors.map((m) => (
            <option value={m.id} key={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        {state?.open && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void update(() => setWorkbenchOpen(false))}
          >
            关闭桌面卡片
          </Button>
        )}
        <Button variant="secondary" size="sm" disabled={busy || !layout} onClick={() => setConfirm(true)}>
          <RotateCcw size={14} />
          恢复默认布局
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEpoch((n) => n + 1)}>
          刷新
        </Button>
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-[var(--danger-fg)]">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={confirm}
        title="恢复默认桌面布局"
        description="当前布局可在工作台的布局历史中找回。"
        confirmLabel="恢复默认布局"
        loading={busy}
        onCancel={() => setConfirm(false)}
        onConfirm={async () => {
          setConfirm(false);
          if (!layout) return;
          await update(() => resetLayout(layout.scope, layout.revision), "已恢复默认布局");
        }}
      />
    </section>
  );
}
