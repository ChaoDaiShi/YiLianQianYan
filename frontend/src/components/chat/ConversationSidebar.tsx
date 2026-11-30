import { useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChevronRight, Ellipsis, GitBranch, MessageSquare, Monitor, PanelLeftClose, Pencil, Plus, Radio, Search, Trash2, X } from "lucide-react";
import { buildHistoryEntries, originDescription } from "./conversationHistoryModel";
import "./conversationSidebar.css";
import { deleteConversation, renameConversation } from "../../api/conversations";
import type { ConversationSummary } from "../../types";
import { Button, ConfirmDialog, EmptyState, Input, Modal, Tabs } from "../ui";
import { placeFloatingPanel } from "../ui/floatingPanelPosition";
import { notifyConversationHistoryChanged } from "./conversationHistoryEvents";
import { deriveTaskDisplayTitle, looksLikeCommand } from "./taskTitle";
import type { ConversationFamily } from "../../features/connectors/messages/messageForest";
import type { HistorySource, useConversationSidebarState } from "./useConversationSidebarState";

interface Props {
  activeId: string | null;
  visible: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
  closeOnSelect?: boolean;
  families: ConversationFamily[];
  onShowBranches: (id: string) => void;
  conversations: ConversationSummary[];
  historyError: string;
  historyLoading: boolean;
  history: ReturnType<typeof useConversationSidebarState>;
}

const groupLabels = { today: "今天", recent: "近7天", earlier: "更早", undated: "其他" };

function groupByDate(entries: ConversationSummary[]) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const startOfToday = start.getTime();
  start.setDate(start.getDate() - 6);
  const sevenDaysAgo = start.getTime();
  const groups: Record<keyof typeof groupLabels, ConversationSummary[]> = { today: [], recent: [], earlier: [], undated: [] };
  for (const row of entries) {
    const timestamp = row.updated_at || row.created_at;
    const ms = timestamp < 1e11 ? timestamp * 1000 : timestamp;
    const group = !Number.isFinite(ms) || ms <= 0 ? "undated"
      : ms >= startOfToday ? "today" : ms >= sevenDaysAgo ? "recent" : "earlier";
    groups[group].push(row);
  }
  return (Object.keys(groupLabels) as (keyof typeof groupLabels)[]).map(key => ({
    key, label: groupLabels[key], rows: groups[key],
  }));
}

export default function ConversationSidebar({
  activeId, visible, onSelect, onNew, onClose, closeOnSelect, families, onShowBranches,
  conversations, historyError, historyLoading, history,
}: Props) {
  const { source, setSource, query, updateQuery, collapsedGroups, toggleGroup, scrollPositions } = history;
  const uiId = useId();
  const panelId = uiId + "-panel";
  const menuId = uiId + "-menu";
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [menuTarget, setMenuTarget] = useState<ConversationSummary | null>(null);
  const [operation, setOperation] = useState<{ type: "rename" | "delete"; row: ConversationSummary } | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [operationError, setOperationError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const entries = useMemo(() => buildHistoryEntries(conversations, families, query), [conversations, families, query]);
  const desktop = entries.filter(row => row.origin?.kind !== "channel");
  const channel = entries.filter(row => row.origin?.kind === "channel");
  const groups = groupByDate(source === "desktop" ? desktop : channel);
  const familyById = new Map(families.map(family => [family.id, family]));
  const tabId = (kind: HistorySource) => uiId + "-" + kind;

  useLayoutEffect(() => {
    if (visible && listRef.current && !historyLoading) listRef.current.scrollTop = scrollPositions.current[source];
  }, [source, query, visible, historyLoading, scrollPositions]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const button = opener.current;
    if (!visible && menuTarget) setMenuTarget(null);
    if (!menuTarget || !menu || !button || !visible) return;

    function position() {
      if (!menu || !button || !listRef.current) return;
      const anchor = button.getBoundingClientRect();
      const list = listRef.current.getBoundingClientRect();
      if (anchor.bottom <= list.top || anchor.top >= list.bottom) {
        setMenuTarget(null);
        return;
      }
      const { left, top } = placeFloatingPanel(anchor, {
        width: menu.offsetWidth, height: menu.offsetHeight,
      }, { width: window.innerWidth, height: window.innerHeight });
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    }
    function sync() {
      if (!menu?.matches(":popover-open")) setMenuTarget(null);
    }
    menu.addEventListener("toggle", sync);
    menu.showPopover();
    position();
    menu.querySelector("button")?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      menu.removeEventListener("toggle", sync);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      if (menu.matches(":popover-open")) menu.hidePopover();
    };
  }, [menuTarget, visible]);

  function closeMenu(restoreFocus = false) {
    if (restoreFocus) opener.current?.focus({ preventScroll: true });
    setMenuTarget(null);
  }

  function openOperation(type: "rename" | "delete", row: ConversationSummary) {
    closeMenu(true);
    setOperationError("");
    setDeleteError("");
    setTitleDraft(row.title ?? "");
    setOperation({ type, row });
  }

  function selectConversation(id: string) {
    onSelect(id);
    if (closeOnSelect) onClose();
  }

  function createNew() {
    onNew();
    if (closeOnSelect) onClose();
  }

  async function saveTitle(event: FormEvent) {
    event.preventDefault();
    if (operation?.type !== "rename" || saving || !titleDraft.trim() || titleDraft.trim() === operation.row.title) return;
    setSaving(true);
    setOperationError("");
    try {
      await renameConversation(operation.row.id, titleDraft.trim());
      notifyConversationHistoryChanged();
      setOperation(null);
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : "重命名失败");
    } finally {
      setSaving(false);
    }
  }

  async function removeConversation(row: ConversationSummary) {
    try {
      await deleteConversation(row.id);
      setOperation(null);
      notifyConversationHistoryChanged();
      if (activeId === row.id) createNew();
    } catch (error) {
      setOperation(null);
      setDeleteError(error instanceof Error ? error.message : "删除对话失败");
    }
  }

  function renderRow(row: ConversationSummary) {
    const family = familyById.get(row.id);
    const active = activeId === row.id || !!activeId && !!family?.conversationIds.includes(activeId);
    const displayTitle = deriveTaskDisplayTitle(row.title);
    const pathCount = family?.conversationIds.length ?? 0;
    return (
      <div key={row.id} className={`conversation-row${active ? " conversation-row-active" : ""}`}>
        <button type="button" className="history-row-primary" aria-current={active ? "true" : undefined}
          title={looksLikeCommand(row.title ?? "") ? `命令：${row.title}` : row.title || "新任务"}
          onClick={() => selectConversation(active && activeId ? activeId : row.id)}>
          <span className="history-row-title" key={displayTitle}>{displayTitle}</span>
          {row.origin?.kind === "channel" && <span className="history-row-source" title={row.origin.channel_name}>
            {originDescription(row.origin)}
          </span>}
        </button>
        <div className="history-row-tools">
          {family && <button type="button" className="history-branch-button" data-single={pathCount === 1}
            aria-label={`查看${displayTitle}的${pathCount}条对话路径`} title={`${pathCount} 条对话路径`}
            onClick={() => onShowBranches(family.id)}>
            <GitBranch size={13} aria-hidden="true" />
            <span aria-hidden="true">{pathCount > 99 ? "99+" : pathCount > 1 ? pathCount : ""}</span>
          </button>}
          <button type="button" className="conversation-row-action"
            aria-label={`${displayTitle}的更多操作`} title="更多操作"
            aria-haspopup="menu" aria-expanded={menuTarget?.id === row.id}
            aria-controls={menuTarget?.id === row.id ? menuId : undefined}
            onClick={event => {
              opener.current = event.currentTarget;
              setMenuTarget(menuTarget?.id === row.id ? null : row);
            }}>
            <Ellipsis size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  const deleteTarget = operation?.type === "delete" ? operation.row : undefined;
  const hasRows = (source === "desktop" ? desktop : channel).length > 0;
  return (
    <aside aria-label="任务列表" className="glass-rail conversation-sidebar flex h-full min-h-0 min-w-0 flex-col bg-[var(--panel)]">
      <div className="conversation-sidebar-header flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
        <MessageSquare className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
        <h2 className="text-sm font-semibold">任务</h2>
        <span className="conversation-sidebar-motif" aria-hidden="true" />
        <button type="button" className="history-close-button" onClick={onClose} aria-label="关闭任务列表" title="收起任务列表">
          <PanelLeftClose size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="conversation-sidebar-actions space-y-2 border-b border-[var(--border)] p-3">
        <Button type="button" onClick={createNew} variant="secondary" className="conversation-create-button h-9 w-full" size="md">
          <Plus className="h-4 w-4" aria-hidden="true" />新建任务
        </Button>
        <div className="history-sources">
          <Tabs className="history-source-tabs" variant="segment" size="sm" aria-label="会话来源"
            activeId={tabId(source)}
            onChange={id => { closeMenu(); setSource(id === tabId("channel") ? "channel" : "desktop"); }}
            tabs={[
              { id: tabId("desktop"), label: "桌面", icon: Monitor, badge: <small title={String(desktop.length)}>{desktop.length > 999 ? "999+" : desktop.length}</small>, panelId },
              { id: tabId("channel"), label: "渠道", icon: Radio, badge: <small title={String(channel.length)}>{channel.length > 999 ? "999+" : channel.length}</small>, panelId },
            ]} />
        </div>
        <div className="history-search">
          <Search size={15} className="history-search-icon" aria-hidden="true" />
          <input ref={searchRef} type="search" aria-label="搜索任务" value={query}
            onChange={event => updateQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                updateQuery("");
              }
            }}
            placeholder="搜索任务" />
          <button type="button" className="history-search-clear" aria-label="清除搜索" hidden={!query}
            onClick={() => { updateQuery(""); searchRef.current?.focus(); }}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div ref={listRef} id={panelId} role="tabpanel" aria-labelledby={`tab-${tabId(source)}`}
        aria-busy={historyLoading} className="conversation-list scrollbar-thin min-h-0 flex-1 overflow-y-auto"
        onScroll={event => { if (visible) scrollPositions.current[source] = event.currentTarget.scrollTop; }}>
        {deleteError && <p className="history-status" role="alert">{deleteError}</p>}
        {historyError && <p className="history-status" role="alert">读取对话历史失败：{historyError}</p>}
        <div key={source} className="history-source-content">
          {historyLoading ? <p className="history-status" role="status">正在读取对话历史…</p>
            : !hasRows && !historyError ? <EmptyState
              title={query ? "没有匹配的对话" : source === "channel" ? "暂无渠道对话" : "暂无桌面对话"}
              description={query ? "尝试更换搜索词或来源" : source === "channel" ? "QQ、微信和飞书消息会记录在这里" : "从上方新建一个任务"}
              className="py-8" />
            : groups.map(({ key, label, rows }) => {
              if (!rows.length) return null;
              const groupKey = source + "-" + key;
              const expanded = !!query.trim() || !collapsedGroups.has(groupKey);
              const groupId = uiId + "-" + groupKey;
              return <section key={key} className="history-group" aria-label={label}>
                <h3 className="conversation-group-header">
                  <button type="button" aria-expanded={expanded} aria-controls={groupId}
                    disabled={!!query.trim()} onClick={() => toggleGroup(groupKey)}>
                    <ChevronRight size={13} aria-hidden="true" /><span>{label}</span><small>{rows.length}</small>
                  </button>
                </h3>
                <div id={groupId} className="history-group-content" data-expanded={expanded}
                  aria-hidden={!expanded} ref={element => { if (element) element.inert = !expanded; }}>
                  <div>{rows.map(renderRow)}</div>
                </div>
              </section>;
            })}
        </div>
      </div>
      {menuTarget && visible && <div ref={menuRef} id={menuId} {...{ popover: "auto" }} role="menu"
        aria-label="对话操作" className="history-row-menu"
        onKeyDown={event => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeMenu(true);
          }
          if (event.key === "Tab") closeMenu(true);
          if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const items = [...event.currentTarget.querySelectorAll("button")];
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + 1) % items.length]?.focus();
          }
        }}>
        <button type="button" role="menuitem" onClick={() => openOperation("rename", menuTarget)}><Pencil size={14} />重命名</button>
        <button type="button" role="menuitem" onClick={() => openOperation("delete", menuTarget)}><Trash2 size={14} />删除对话</button>
      </div>}
      {operation?.type === "rename" && <Modal open title="重命名对话" size="sm" closeDisabled={saving} returnFocusRef={opener}
        onClose={() => setOperation(null)}>
        <form className="space-y-4" onSubmit={saveTitle}>
          <Input label="对话名称" value={titleDraft} onChange={event => setTitleDraft(event.target.value)} autoFocus disabled={saving} />
          {operationError && <p className="history-status" role="alert">{operationError}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" disabled={saving} onClick={() => setOperation(null)}>取消</Button>
            <Button type="submit" loading={saving} disabled={!titleDraft.trim() || titleDraft.trim() === operation.row.title}>保存</Button>
          </div>
        </form>
      </Modal>}
      <ConfirmDialog open={!!deleteTarget} title="删除对话" tone="danger" confirmLabel="删除对话"
        description={deleteTarget && (familyById.get(deleteTarget.id)?.conversationIds.length ?? 0) > 1
          ? `将删除“${deriveTaskDisplayTitle(deleteTarget.title)}”这条主线、其消息及其并行运行，其他分支会保留。`
          : `将删除“${deriveTaskDisplayTitle(deleteTarget?.title)}”这条对话、其消息及其并行运行。`}
        onConfirm={() => deleteTarget ? removeConversation(deleteTarget) : undefined} onCancel={() => setOperation(null)}>
        <p className="text-sm text-[var(--text-secondary)]">已保存的记忆和底层记忆记录会保留，并显示对话来源已移除。可在记忆页单独清除。</p>
      </ConfirmDialog>
    </aside>
  );
}
