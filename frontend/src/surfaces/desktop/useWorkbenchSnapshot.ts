import { useCallback, useEffect, useRef, useState } from "react";
import {
  getSnapshot,
  getWindowState,
  onWorkbenchChange,
  WorkbenchError,
  type ChangeReason,
  type Snapshot,
} from "./desktopWorkbenchApi";

export function useWorkbenchSnapshot() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [windowState, setWindowState] = useState<Awaited<ReturnType<typeof getWindowState>> | null>(null);
  const [error, setError] = useState("");
  const [subscriptionAttempt, setSubscriptionAttempt] = useState(0);
  const disconnected = useRef(false);
  const version = useRef(0);
  const live = useRef(false);
  const accept = useCallback((next: Snapshot) => {
    if (!live.current) return;
    version.current++;
    setSnapshot((current) => (current?.scope === next.scope && current.revision > next.revision ? current : next));
    setError("");
  }, []);
  const refresh = useCallback(
    async (reason: ChangeReason = "refresh") => {
      const id = ++version.current;
      if (reason === "scope") {
        setSnapshot(null);
        setError("");
      }
      if (disconnected.current) {
        disconnected.current = false;
        setSubscriptionAttempt((n) => n + 1);
        return;
      }
      try {
        const window = await getWindowState();
        if (!live.current || id !== version.current) return;
        const visible = window.visible && !document.hidden;
        setWindowState({ ...window, visible });
        if (!visible) return;
        const next = await getSnapshot();
        if (live.current && id === version.current) accept(next);
      } catch (cause) {
        if (!live.current || id !== version.current) return;
        if (cause instanceof WorkbenchError && [401, 403, 409].includes(cause.status)) setSnapshot(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [accept],
  );
  useEffect(() => {
    live.current = true;
    let active = true;
    let dispose: (() => void) | undefined;
    const retry = () => {
      if (disconnected.current && !document.hidden) void refresh();
    };
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    // Registration publishes initial native visibility, which starts the first snapshot read.
    void onWorkbenchChange((reason) => {
      if (active) void refresh(reason);
    })
      .then((stop) => {
        if (active) dispose = stop;
        else stop();
      })
      .catch((cause) => {
        if (!active) return;
        disconnected.current = true;
        setSnapshot(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
      live.current = false;
      version.current++;
      dispose?.();
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [refresh, subscriptionAttempt]);
  return { snapshot, accept, refresh, windowState, error };
}
