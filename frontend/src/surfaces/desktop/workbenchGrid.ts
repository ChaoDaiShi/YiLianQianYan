import type { Card, CardKind, DesktopPage, Entry, Layout, Snapshot } from "./desktopWorkbenchApi";

export const MAX_COLUMNS = 48;
export const MAX_CARD_WIDTH = 6;
export const MAX_ROWS = 256;

export const widgets: Record<CardKind, { name: string; w: number; h: number }> = {
  workspace: { name: "工作空间", w: 3, h: 2 },
  conversation: { name: "继续对话", w: 3, h: 2 },
  approval: { name: "待确认任务", w: 3, h: 2 },
  clock: { name: "时钟", w: 2, h: 2 },
  application: { name: "应用图标", w: 1, h: 2 },
  game: { name: "游戏封面", w: 1, h: 3 },
};

export function isShortcut(kind: CardKind): kind is "application" | "game" {
  return kind === "application" || kind === "game";
}

type Cell = Pick<Card, "x" | "y">;
type Rect = Pick<Card, "x" | "y" | "w" | "h">;

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function placementError(page: DesktopPage, card: Card, position: Cell, columns = MAX_COLUMNS) {
  const target = { ...card, ...position };
  if (target.x < 0 || target.y < 0 || target.x + target.w > columns || target.y + target.h > MAX_ROWS) {
    return "已到布局边界";
  }
  const blocked = page.cards.some(
    (other) => other.id !== card.id && (other.group_id ?? null) === (card.group_id ?? null) && overlaps(other, target),
  );
  return blocked ? "这个位置已有卡片" : "";
}

export function firstVacancy(page: DesktopPage, card: Card, columns: number): Cell | null {
  for (let y = 0; y + card.h <= MAX_ROWS; y++) {
    for (let x = 0; x + card.w <= columns; x++) {
      if (!placementError(page, card, { x, y }, columns)) return { x, y };
    }
  }
  return null;
}

/** Keep stored positions that fit and display outlying cards in vacant cells. */
export function projectCards(cards: Card[], columns: number): Card[] {
  const placed = cards.filter((card) => card.x + card.w <= columns);
  if (placed.length === cards.length) return cards;
  return cards.map((card) => {
    if (card.x + card.w <= columns) return card;
    const item = { ...card, w: Math.min(columns, card.w), x: 0, y: card.y };
    while (placed.some((other) => overlaps(other, item))) {
      item.x++;
      if (item.x + item.w > columns) {
        item.x = 0;
        item.y++;
      }
    }
    placed.push(item);
    return item;
  });
}

export function pageOnMonitor(pages: DesktopPage[], monitorId: string | null, available: string[]): DesktopPage[] {
  // A disconnected screen's pages remain reachable without changing their binding.
  return pages.filter((page) => !page.monitor_id || page.monitor_id === monitorId || !available.includes(page.monitor_id));
}

export function updatePage(layout: Layout, id: string, fn: (page: DesktopPage) => DesktopPage): Layout {
  return { ...layout, pages: layout.pages.map((page) => (page.id === id ? fn(page) : page)) };
}

export function upsertCard(page: DesktopPage, card: Card): DesktopPage {
  return {
    ...page,
    cards: page.cards.some((c) => c.id === card.id) ? page.cards.map((c) => (c.id === card.id ? card : c)) : [...page.cards, card],
  };
}

export function choices(kind: CardKind, snapshot: Snapshot): Entry[] {
  switch (kind) {
    case "workspace":
      return snapshot.catalog.workspaces;
    case "conversation":
      return snapshot.catalog.conversations;
    case "approval":
      return snapshot.catalog.approvals;
    case "application":
    case "game":
      return snapshot.catalog.shortcuts ?? [];
    case "clock":
      return [];
  }
}

export function describeCard(card: Card, snapshot: Snapshot) {
  if (card.kind === "clock") return { title: "当地时间", status: "", target: undefined };
  const entries = choices(card.kind, snapshot);
  if (card.kind === "approval" && !card.resource_id) {
    return {
      title: entries.length ? `${entries.length} 项待确认任务` : "当前没有待确认任务",
      status: entries.length ? "查看待确认列表" : "审批已同步",
      target: undefined,
    };
  }
  const target = entries.find((entry) => entry.id === card.resource_id);
  if (!target && card.kind === "approval") {
    const settled = snapshot.catalog.settled_approvals?.find((entry) => entry.id === card.resource_id);
    if (settled) {
      const terminal: Record<string, string> = { approved: "已同意", rejected: "已拒绝", expired: "已过期", cancelled: "已取消" };
      return { title: settled.title, status: terminal[settled.status] ?? "审批已结束", target: undefined };
    }
  }
  if (!target)
    return {
      title: card.resource_id ? (card.kind === "approval" ? "审批已结束或不可用" : "原对象不可用") : "尚未绑定",
      status: "可在编辑布局中重新选择",
      target: undefined,
    };
  if (isShortcut(card.kind)) return { title: target.title, status: target.status, target };
  const labels: Record<string, string> = {
    active: "打开工作空间",
    archived: "已归档",
    pending: "等待确认",
    running: "正在执行",
    waiting_input: "等待输入",
    waiting_approval: "等待确认",
    completed: "已完成",
    failed: "任务未完成",
    cancelled: "已取消",
    idle: "打开对话",
    interrupted: "已中断",
  };
  return { title: target.title, status: labels[target.status] ?? (card.kind === "conversation" ? "打开对话" : "查看详情"), target };
}
