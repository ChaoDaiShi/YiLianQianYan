import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import { managementRequest } from "../../api/productManagement";
import { subscribeToEvents } from "../../api/events";
import { showToast } from "../../components/ui";
import { WORKBENCH_SIGNALS } from "./desktopWorkbenchApi";

export function workbenchRouteTarget(route: string) {
  // A renderer event is only a hint. Resolve this object again in the current main profile.
  if (route === "/system?card=approvals") return { kind: "approval", resource_id: null };
  const page = /^\/(workspaces|chat)\/([^/?#]+)$/.exec(route);
  const approval = /^\/system\?card=approvals&approval=([^&#]+)$/.exec(route);
  if (!page && !approval) return null;
  try {
    const id = decodeURIComponent(page ? page[2] : approval![1].replace(/\+/g, " "));
    if (!id || id === "." || id === ".." || /[\\/\u0000-\u001f]/.test(id)) return null;
    return { kind: page ? (page[1] === "chat" ? "conversation" : "workspace") : "approval", resource_id: id };
  } catch {
    return null;
  }
}

export function useDesktopWorkbenchBridge(enabled: boolean) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!enabled || !window.__TAURI_INTERNALS__) return;
    const channel = new BroadcastChannel(WORKBENCH_SIGNALS);
    const watchers = new Set<string>();
    let events: AbortController | undefined;
    let alive = true;
    let navigationId = 0;
    const disposers: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise.then((stop) => (alive ? disposers.push(stop) : stop())).catch(() => undefined);
    };
    const refresh = () => {
      if (alive) channel.postMessage({ kind: "refresh" });
    };
    const scopeChanged = () => {
      navigationId++;
      channel.postMessage({ kind: "scope" });
    };
    const stopWatching = () => {
      watchers.clear();
      events?.abort();
      events = undefined;
    };
    channel.onmessage = ({ data }) => {
      if (typeof data?.id !== "string") return;
      if (data.kind === "watch") {
        watchers.add(data.id);
        events ??= subscribeToEvents(
          (event) => {
            if (event.type.startsWith("profile.") || event.type.startsWith("cloud.profile.")) {
              if (event.type.startsWith("cloud.profile.")) scopeChanged();
              else refresh();
            } else if (
              /^(task|automation|approval|workspace|conversation|desktop|resource)\./.test(event.type) ||
              event.type === "core.events.lagged"
            ) {
              refresh();
            }
          },
          undefined,
          (state) => {
            if (state === "connected") refresh();
          },
        );
      } else if (data.kind === "unwatch") {
        watchers.delete(data.id);
        if (!watchers.size) stopWatching();
      }
    };
    channel.postMessage({ kind: "sync" });
    register(
      listen<string>("floating:closed", (event) => {
        if (event.payload === "desktop-widget") stopWatching();
      }),
    );
    register(
      listen<{ scope: string; route: string }>("desktop-workbench:navigate", async (event) => {
        const sequence = ++navigationId;
        const target = event.payload;
        if (!target || typeof target.route !== "string" || typeof target.scope !== "string") return;
        try {
          const ref = workbenchRouteTarget(target.route);
          if (!ref) return;
          const result = await managementRequest<{ route: string }>("POST", "/api/desktop/workbench/open", {
            scope: target.scope,
            ...ref,
          });
          if (alive && sequence === navigationId && result.route === target.route) navigate(result.route);
        } catch {
          if (alive && sequence === navigationId) showToast("该桌面入口已不可用，请刷新工作台。", "error");
        }
      }),
    );
    window.addEventListener("yilian:profile-transition", scopeChanged);
    return () => {
      alive = false;
      window.removeEventListener("yilian:profile-transition", scopeChanged);
      stopWatching();
      disposers.forEach((stop) => stop());
      channel.close();
    };
  }, [enabled, navigate]);
}
