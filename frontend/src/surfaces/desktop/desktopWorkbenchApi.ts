import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type CardKind = "workspace" | "conversation" | "approval" | "clock" | "application" | "game";
export type Card = {
  id: string;
  kind: CardKind;
  resource_id?: string | null;
  group_id?: string | null;
  cover_id?: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
};
export interface Group {
  id: string;
  name: string;
}
export interface DesktopPage {
  id: string;
  name: string;
  monitor_id?: string | null;
  cover_id?: string | null;
  density?: "comfortable" | "compact" | null;
  groups: Group[];
  cards: Card[];
}
export interface Layout {
  version: 1;
  pages: DesktopPage[];
}
export interface Entry {
  id: string;
  title: string;
  status: string;
}
export interface Snapshot {
  scope: string;
  revision: number;
  layout: Layout;
  low_memory: boolean;
  catalog: {
    workspaces: Entry[];
    conversations: Entry[];
    approvals: Entry[];
    settled_approvals?: Entry[];
    covers: Entry[];
    shortcuts?: Entry[];
  };
}
export interface HistoryItem {
  revision: number;
  created_at: number;
  reason: string;
}
export interface TemplateItem {
  id: string;
  name: string;
  created_at: number;
}
export interface Monitor {
  id: string;
  label: string;
  scale: number;
}
export interface WindowState {
  open: boolean;
  visible: boolean;
  activeMonitorId: string | null;
  preferredMonitorId: string | null;
  monitors: Monitor[];
}
export class WorkbenchError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function isConflict(error: unknown) {
  return error instanceof WorkbenchError && error.status === 409;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (typeof error === "object" && error !== null && "message" in error) {
      throw new WorkbenchError("status" in error ? Number(error.status) : 0, String(error.message));
    }
    throw new WorkbenchError(0, String(error));
  }
}

type Operation =
  | "snapshot"
  | "save"
  | "history"
  | "revision"
  | "restore"
  | "templates"
  | "save_template"
  | "template"
  | "open"
  | "reset";
async function request<T>(
  operation: Operation,
  payload?: Record<string, unknown>,
  target?: { id?: string; revision?: number },
) {
  const result = await call<T>("desktop_workbench_request", { operation, payload, ...target });
  if (["save", "restore", "reset", "save_template"].includes(operation)) {
    const channel = new BroadcastChannel(WORKBENCH_SIGNALS);
    channel.postMessage({ kind: "saved" });
    channel.close();
  }
  return result;
}
export const getSnapshot = () => request<Snapshot>("snapshot");
export const saveLayout = (scope: string, expected_revision: number, layout: Layout) =>
  request<Snapshot>("save", { scope, expected_revision, layout });
export const resetLayout = (scope: string, expected_revision: number) =>
  request<Snapshot>("reset", { scope, expected_revision });
export const listHistory = (scope: string) => request<HistoryItem[]>("history", { scope });
export const getHistory = (revision: number, scope: string) =>
  request<HistoryItem & { layout: Layout }>("revision", { scope }, { revision });
export const restoreLayout = (scope: string, expected_revision: number, revision: number) =>
  request<Snapshot>("restore", { scope, expected_revision, revision });
export const listTemplates = (scope: string) => request<TemplateItem[]>("templates", { scope });
export const saveTemplate = (scope: string, name: string, layout: Layout) =>
  request<TemplateItem & { layout: Layout }>("save_template", { scope, name, layout });
export const getTemplate = (id: string, scope: string) =>
  request<TemplateItem & { layout: Layout }>("template", { scope }, { id });
export const openTarget = (scope: string, kind: CardKind, resource_id: string) =>
  request<{ route: string }>("open", { scope, kind, resource_id });
export async function getCover(scope: string, id: string): Promise<string> {
  const bytes = await call<ArrayBuffer>("desktop_workbench_cover", { scope, id });
  return URL.createObjectURL(new Blob([bytes]));
}
export const listDesktopShortcuts = () => call<Entry[]>("desktop_shortcuts");
export const openDesktopShortcut = (scope: string, id: string) => call<void>("desktop_shortcut_open", { scope, id });
export const getDesktopShortcutIcon = (id: string) => call<ArrayBuffer>("desktop_shortcut_icon", { id });
export const setEditing = (editing: boolean) => call<void>("desktop_workbench_edit", { editing });
export const setWorkbenchOpen = (open: boolean) => call<void>("desktop_widget_set", { open });
export const setWorkbenchMonitor = (monitorId: string | null) =>
  call<WindowState>("desktop_workbench_monitor_set", { monitorId });
export async function getWindowState() {
  const state = await call<WindowState>("desktop_workbench_monitors");
  return { ...state, monitor_id: state.activeMonitorId };
}

export type ChangeReason = "refresh" | "scope" | "visibility";
export const WORKBENCH_SIGNALS = "yilian:desktop-workbench-signals";
export async function onWorkbenchChange(callback: (reason: ChangeReason) => void): Promise<() => void> {
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(WORKBENCH_SIGNALS);
  let nativeVisible = true;
  let visibilityGeneration = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  function refresh() {
    if (!nativeVisible || document.hidden || later !== undefined) return;
    later = setTimeout(() => {
      later = undefined;
      callback("refresh");
    }, 100);
  }
  function visibility() {
    clearInterval(timer);
    timer = undefined;
    clearTimeout(later);
    later = undefined;
    const visible = nativeVisible && !document.hidden;
    channel.postMessage({ kind: visible ? "watch" : "unwatch", id });
    callback("visibility");
    if (visible) {
      // Reconcile sources that do not publish product events, including legacy approvals.
      timer = setInterval(refresh, 15_000);
    }
  }
  channel.onmessage = ({ data }) => {
    if (data?.kind === "scope") callback("scope");
    else if (data?.kind === "refresh" || data?.kind === "saved") refresh();
    else if (data?.kind === "sync")
      channel.postMessage({ kind: nativeVisible && !document.hidden ? "watch" : "unwatch", id });
  };
  const dispose = () => {
    clearInterval(timer);
    clearTimeout(later);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("online", refresh);
    window.removeEventListener("pagehide", pageHide);
    channel.postMessage({ kind: "unwatch", id });
    channel.close();
  };
  const pageHide = () => channel.postMessage({ kind: "unwatch", id });
  const listeners: Array<() => void> = [];
  const stop = () => listeners.splice(0).forEach((unlisten) => unlisten());
  try {
    listeners.push(await listen("desktop-workbench:invalidate", refresh));
    listeners.push(
      await listen<boolean>("desktop-workbench:visibility", (event) => {
        visibilityGeneration++;
        nativeVisible = event.payload;
        visibility();
      }),
    );
    const generation = visibilityGeneration;
    const state = await getWindowState();
    if (generation === visibilityGeneration) nativeVisible = state.visible;
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("pagehide", pageHide);
    visibility();
    return () => {
      stop();
      dispose();
    };
  } catch (error) {
    stop();
    dispose();
    throw error;
  }
}
