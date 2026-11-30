import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  Clock3,
  FolderPlus,
  History,
  Layers,
  Pencil,
  Plus,
  RotateCcw,
  Settings2,
  X,
} from "lucide-react";
import { Button, ConfirmDialog, Modal } from "../../components/ui";
import {
  isConflict,
  openDesktopShortcut,
  openTarget,
  restoreLayout,
  saveLayout,
  setEditing,
  type Card,
  type DesktopPage,
  type Group,
  type Layout,
  type Monitor,
  type Snapshot,
} from "./desktopWorkbenchApi";
import { isShortcut, pageOnMonitor, updatePage, upsertCard } from "./workbenchGrid";
import WorkbenchShortcutPicker from "./WorkbenchShortcutPicker";
import { WorkbenchCardDialog, WorkbenchGroupDialog, WorkbenchPageDialog } from "./WorkbenchEditDialogs";
import WorkbenchPageView from "./WorkbenchPageView";
import WorkbenchLibraryDialog from "./WorkbenchLibraryDialog";
import { useDesktopRegions } from "./useDesktopRegions";
import { useWorkbenchSnapshot } from "./useWorkbenchSnapshot";
import DesktopPageRail from "./DesktopPageRail";
import { useDesktopShortcuts } from "./useDesktopShortcuts";
import "./desktopWorkbench.css";

type Dialog =
  | { kind: "card"; card?: Card }
  | { kind: "page"; create: boolean }
  | { kind: "group"; group?: Group }
  | { kind: "history" | "templates" | "approvals" | "shortcuts" | "deletePage" | "discard" | "close" };
type Draft = { base: number; original: Layout; layout: Layout };

function Workbench({
  snapshot,
  visible,
  monitors,
  monitorId,
  transportError,
  accept,
  refresh,
  loadShortcuts,
  shortcutError,
}: {
  snapshot: Snapshot;
  visible: boolean;
  monitors: Monitor[];
  monitorId: string | null;
  transportError: string;
  accept: (next: Snapshot) => void;
  refresh: () => Promise<void>;
  loadShortcuts: () => void;
  shortcutError: string;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const pageStorageKey = `yilian.desktop.page.${snapshot.scope}`;
  const [selected, setSelected] = useState(() => localStorage.getItem(pageStorageKey) ?? "");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [columns, setColumns] = useState(1);
  const alive = useRef(false);
  const operation = useRef(false);
  const layout = draft?.layout ?? snapshot.layout;
  const pages = draft
    ? layout.pages
    : pageOnMonitor(
        layout.pages,
        monitorId,
        monitors.map((m) => m.id),
      );
  const page = pages.find((p) => p.id === selected) ?? pages[0];
  const dirty = useMemo(
    () => !!draft && draft.original !== draft.layout && JSON.stringify(draft.original) !== JSON.stringify(draft.layout),
    [draft],
  );
  const conflict = !!draft && draft.base !== snapshot.revision;
  const editing = !!draft;
  const currentStatus = useRef({ dirty, busy });
  currentStatus.current = { dirty, busy };
  const layer = useRef(false);
  useEffect(() => {
    if (!editing && page) localStorage.setItem(pageStorageKey, page.id);
  }, [editing, page?.id, pageStorageKey]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (layer.current) void setEditing(false).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested((event) => {
        event.preventDefault();
        if (!active) return;
        if (currentStatus.current.busy) {
          setNotice("操作进行中，请稍后关闭");
          return;
        }
        if (currentStatus.current.dirty) {
          setDialog({ kind: "close" });
          return;
        }
        void invoke("desktop_workbench_close").catch((cause) => {
          if (active) setError(String(cause));
        });
      })
      .then((stop) => {
        if (active) unsubscribe = stop;
        else stop();
      })
      .catch((cause) => {
        if (active) setError(String(cause));
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  function selectPage(id: string) {
    setSelected(id);
    setNotice("");
    setError("");
  }

  async function action(fn: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (cause) {
      if (alive.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        if (isConflict(cause)) await refresh();
      }
    } finally {
      operation.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function begin(createPage = false) {
    await action(async () => {
      await setEditing(true);
      if (!alive.current) {
        await setEditing(false);
        return;
      }
      layer.current = true;
      setDraft({ base: snapshot.revision, original: snapshot.layout, layout: snapshot.layout });
      if (createPage) setDialog({ kind: "page", create: true });
    });
  }
  const leaveLayer = useCallback(async () => {
    try {
      await setEditing(false);
      layer.current = false;
    } catch {
      if (alive.current) setError("布局已退出编辑，窗口层级暂未恢复。重新打开工作台可重试。");
    }
  }, []);
  async function leave() {
    setDialog(null);
    setDraft(null);
    setNotice("");
    setError("");
    await leaveLayer();
  }
  function cancel() {
    if (dirty) setDialog({ kind: "discard" });
    else void leave();
  }
  async function closeWindow(discard = false) {
    if (dirty && !discard) {
      setDialog({ kind: "close" });
      return;
    }
    try {
      await invoke("desktop_workbench_close");
    } catch (cause) {
      if (alive.current) setError(String(cause));
    }
  }
  useEffect(() => {
    if (!draft || dialog || busy) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      if (dirty) setDialog({ kind: "discard" });
      else {
        setDraft(null);
        setNotice("");
        void leaveLayer();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [draft, dirty, dialog, busy, leaveLayer]);

  function modify(fn: (layout: Layout) => Layout) {
    setDraft((old) => old && { ...old, layout: fn(old.layout) });
    setError("");
  }
  function changePage(fn: (page: DesktopPage) => DesktopPage) {
    if (page) modify((value) => updatePage(value, page.id, fn));
  }
  async function finish(next: Snapshot, message: string) {
    if (!alive.current || next.scope !== snapshot.scope) return;
    accept(next);
    setDraft(null);
    setDialog(null);
    setNotice(message);
    await leaveLayer();
  }
  async function save() {
    if (!draft) return;
    await action(async () => {
      await finish(await saveLayout(snapshot.scope, draft.base, draft.layout), "布局已保存");
    });
  }
  async function apply(scope: string, expected: number, value: Layout, revision?: number) {
    if (operation.current) throw new Error("请等待当前操作完成");
    operation.current = true;
    setBusy(true);
    try {
      const next = revision !== undefined ? await restoreLayout(scope, expected, revision) : await saveLayout(scope, expected, value);
      await finish(next, revision !== undefined ? "历史布局已恢复" : "模板已应用");
    } catch (cause) {
      if (isConflict(cause)) await refresh();
      throw cause;
    } finally {
      operation.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function openCard(card: Card) {
    if (card.kind === "approval" && !card.resource_id) {
      setDialog({ kind: "approvals" });
      void refresh();
      return;
    }
    if (!card.resource_id || card.kind === "clock") return;
    await action(async () => {
      try {
        if (isShortcut(card.kind)) await openDesktopShortcut(snapshot.scope, card.resource_id!);
        else await openTarget(snapshot.scope, card.kind, card.resource_id!);
      } finally {
        if (alive.current) void refresh();
      }
    });
  }
  const offline = !!transportError;
  function addPage() {
    if (editing) setDialog({ kind: "page", create: true });
    else void begin(true);
  }
  return (
    <main
      className="dw-workbench"
      data-density={page?.density ?? "comfortable"}
      data-pressure={snapshot.low_memory}
      data-editing={editing}

      data-desktop-fullscreen={editing || !!dialog}
    >
      <div className="dw-top">
        <header className="dw-header" data-desktop-region="">
          <div className="dw-heading">
            <label>
              <select aria-label="切换桌面页" value={page?.id ?? ""} onChange={(e) => selectPage(e.target.value)}>
                {!page && <option value="">本屏暂无页面</option>}
                {pages.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} aria-hidden="true" />
            </label>
          </div>
          <div className="dw-main-actions">
            {editing ? (
              <>
                <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>
                  取消
                </Button>
                <Button size="sm" disabled={busy || !dirty || conflict || offline} onClick={() => void save()}>
                  保存
                </Button>
              </>
            ) : (
              <Button size="sm" variant="secondary" disabled={busy || offline} onClick={() => void begin()}>
                <Pencil size={14} />
                编辑布局
              </Button>
            )}
            <button
              type="button"
              aria-label="打开主窗口"
              title="打开主窗口"
              className="dw-icon"
              disabled={busy}
              onClick={() => void action(() => invoke<void>("show_main_from_desktop_pet"))}
            >
              <ArrowUpRight size={17} />
            </button>
            <button
              type="button"
              aria-label="关闭桌面工作台"
              title="关闭桌面工作台"
              className="dw-icon"
              disabled={busy}
              onClick={() => void closeWindow()}
            >
              <X size={17} />
            </button>
          </div>
        </header>
        {editing && (
          <nav className="dw-editbar" aria-label="布局编辑工具">
            <button disabled={!page || busy} onClick={() => setDialog({ kind: "card" })}>
              <Plus size={14} />
              添加卡片
            </button>
            {navigator.userAgent.includes("Windows") && <button disabled={!page || busy} onClick={() => { loadShortcuts(); setDialog({ kind: "shortcuts" }); }}>
              <Plus size={14} /> 添加快捷方式
            </button>}

            <button disabled={!page || busy} onClick={() => setDialog({ kind: "group" })}>
              <FolderPlus size={14} />
              新建分组
            </button>
            <button disabled={busy || offline} onClick={addPage}>
              <Layers size={14} />
              添加页面
            </button>
            <button disabled={!page || busy} onClick={() => setDialog({ kind: "page", create: false })}>
              <Settings2 size={14} />
              页面设置
            </button>
            <button disabled={busy || offline} onClick={() => setDialog({ kind: "history" })}>
              <History size={14} />
              布局历史
            </button>
            <button disabled={busy || offline} onClick={() => setDialog({ kind: "templates" })}>
              <BookOpen size={14} />
              本地模板
            </button>
          </nav>
        )}
      </div>
      {(error || transportError) && (
        <div role="alert" className="dw-alert" data-desktop-region="">
          {error || transportError}
          {transportError && <button onClick={() => void refresh()}>重试</button>}
        </div>
      )}
      {conflict && (
        <div className="dw-alert" role="alert">
          其他窗口已保存新版本。
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setDraft({ base: snapshot.revision, layout: snapshot.layout, original: snapshot.layout });
              setNotice("已载入最新布局");
              setError("");
            }}
          >
            <RotateCcw size={13} />
            舍弃草稿并载入
          </button>
        </div>
      )}
      <WorkbenchPageView
        page={page}
        snapshot={snapshot}
        editing={editing}
        visible={visible}
        busy={busy}
        offline={offline}
        columns={columns}
        onColumns={setColumns}
        onMove={(card) => changePage((p) => upsertCard(p, card))}
        onConfigure={(card) => setDialog({ kind: "card", card })}
        onGroup={(group) => setDialog({ kind: "group", group })}
        onOpen={openCard}
        onNotice={setNotice}
      />
      <div className="dw-status" data-desktop-region={notice || editing ? "" : undefined}>
        <span role="status">{notice || (editing ? (dirty ? "有未保存的布局调整" : "拖动手柄或用方向键移动卡片") : "")}</span>
        {editing && <small>版本 {draft.base}</small>}
      </div>
      {dialog?.kind === "card" && page && (
        <WorkbenchCardDialog
          page={page}
          existing={dialog.card}
          snapshot={snapshot}
          columns={columns}
          onClose={() => setDialog(null)}
          onSave={(card) => {
            changePage((p) => upsertCard(p, card));
            setDialog(null);
          }}
          onRemove={(id) => {
            changePage((p) => ({ ...p, cards: p.cards.filter((c) => c.id !== id) }));
            setDialog(null);
          }}
        />
      )}
      <DesktopPageRail pages={pages} selected={page?.id} onSelect={selectPage} onAdd={addPage} addDisabled={busy || offline} />
      {dialog?.kind === "shortcuts" && page && <WorkbenchShortcutPicker page={page} columns={columns}
        entries={snapshot.catalog.shortcuts} error={shortcutError} onReload={loadShortcuts} onClose={() => setDialog(null)}
        onSave={cards => { changePage(current => ({ ...current, cards })); setDialog(null); }} />}
      {dialog?.kind === "page" && (
        <WorkbenchPageDialog
          existing={dialog.create ? undefined : page}
          snapshot={snapshot}
          monitors={monitors}
          canRemove={layout.pages.length > 1}
          onClose={() => setDialog(null)}
          onRemove={() => setDialog({ kind: "deletePage" })}
          onSave={(p) => {
            modify((value) => ({
              ...value,
              pages: dialog.create ? [...value.pages, p] : value.pages.map((old) => (old.id === p.id ? p : old)),
            }));
            selectPage(p.id);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "group" && page && (
        <WorkbenchGroupDialog
          existing={dialog.group}
          hasCards={!!dialog.group && page.cards.some((c) => c.group_id === dialog.group?.id)}
          onClose={() => setDialog(null)}
          onSave={(group) => {
            changePage((p) => ({
              ...p,
              groups: dialog.group ? p.groups.map((old) => (old.id === group.id ? group : old)) : [...p.groups, group],
            }));
            setDialog(null);
          }}
          onRemove={() => {
            changePage((p) => ({ ...p, groups: p.groups.filter((g) => g.id !== dialog.group?.id) }));
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "deletePage" && page && (
        <ConfirmDialog
          open
          title="移除页面"
          description={`从布局草稿移除「${page.name}」及其中的卡片。工作空间、对话和审批会保留。`}
          confirmLabel="移除"
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            modify((value) => ({ ...value, pages: value.pages.filter((p) => p.id !== page.id) }));
            setDialog(null);
          }}
        />
      )}
      {(dialog?.kind === "discard" || dialog?.kind === "close") && (
        <ConfirmDialog
          open
          title="放弃未保存的布局？"
          description="本次调整仍在草稿中。"
          confirmLabel={dialog.kind === "close" ? "放弃并关闭" : "放弃修改"}
          cancelLabel="继续编辑"
          onCancel={() => setDialog(null)}
          onConfirm={async () => {
            const close = dialog.kind === "close";
            await leave();
            if (close) await closeWindow(true);
          }}
        />
      )}
      {(dialog?.kind === "history" || dialog?.kind === "templates") && (
        <WorkbenchLibraryDialog
          mode={dialog.kind}
          snapshot={snapshot}
          draft={layout}
          dirty={dirty}
          onApply={apply}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "approvals" && (
        <Modal open title="待确认任务" onClose={() => setDialog(null)}>
          <div className="dw-library-list">
            {snapshot.catalog.approvals.length === 0 ? (
              <p>当前没有待确认任务</p>
            ) : (
              snapshot.catalog.approvals.map((item) => (
                <button
                  key={item.id}
                  disabled={busy || offline}
                  onClick={() =>
                    void action(async () => {
                      try {
                        await openTarget(snapshot.scope, "approval", item.id);
                        if (alive.current) setDialog(null);
                      } finally {
                        if (alive.current) void refresh();
                      }
                    })
                  }
                >
                  <strong>{item.title}</strong>
                  <span>打开审批详情</span>
                </button>
              ))
            )}
            {error && <p role="alert">{error}</p>}
          </div>
        </Modal>
      )}
    </main>
  );
}

export default function DesktopWidget() {
  const { snapshot, windowState, accept, refresh, error } = useWorkbenchSnapshot();
  const { shortcuts, shortcutError, loadShortcuts } = useDesktopShortcuts(!!windowState?.visible);
  const surface = useRef<HTMLDivElement>(null);
  useDesktopRegions(surface, !!windowState?.visible);
  return (
    <div className="dw-desktop-surface" ref={surface}>
      {snapshot && windowState ? (
        <Workbench
          key={snapshot.scope}
          snapshot={{ ...snapshot, catalog: { ...snapshot.catalog, shortcuts } }}
          loadShortcuts={loadShortcuts}
          shortcutError={shortcutError}
          visible={windowState.visible}
          monitorId={windowState.monitor_id}
          monitors={windowState.monitors}
          transportError={error}
          accept={accept}
          refresh={refresh}
        />
      ) : (
        <main className="dw-bootstrap" data-desktop-region="">
          <Clock3 size={16} />
          <p role={error ? "alert" : "status"}>{error || "正在读取桌面卡片…"}</p>
          {error && (
            <Button variant="secondary" size="sm" onClick={() => void refresh()}>
              重新读取
            </Button>
          )}
        </main>
      )}
    </div>
  );
}
