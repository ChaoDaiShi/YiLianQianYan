import { describe, expect, it } from "vitest";
import type { Card, DesktopPage, Snapshot } from "./desktopWorkbenchApi";
import { describeCard, firstVacancy, MAX_ROWS, pageOnMonitor, placementError, projectCards, upsertCard } from "./workbenchGrid";
import { portableLayout } from "./WorkbenchLibraryDialog";

function card(id: string, props: Partial<Card> = {}): Card {
  return { id, kind: "conversation", resource_id: "thread-1", x: 0, y: 0, w: 3, h: 2, ...props };
}
function page(id: string, cards: Card[] = [], monitor_id?: string): DesktopPage {
  return { id, name: id, cards, groups: [], monitor_id };
}
const snapshot: Snapshot = {
  scope: "profile",
  revision: 2,
  low_memory: false,
  layout: { version: 1, pages: [page("day")] },
  catalog: {
    workspaces: [],
    conversations: [{ id: "thread-1", title: "继续实验", status: "idle" }],
    covers: [],
    approvals: [{ id: "task-pending", title: "审批请求", status: "pending" }],
    settled_approvals: [{ id: "task-finished", title: "审批请求", status: "rejected" }],
  },
};
describe("desktop workbench grid", () => {
  it("preserves neighbors and rejects overlaps or out-of-range movement", () => {
    const left = card("left");
    const right = card("right", { x: 3 });
    const day = page("day", [left, right]);
    expect(placementError(day, left, { x: 1, y: 1 })).toBe("这个位置已有卡片");
    expect(placementError(day, left, { x: 1, y: 2 })).toBe("");
    expect(placementError(day, left, { x: 0, y: 0 })).toBe("");
    expect(placementError(day, left, { x: -1, y: 0 })).toBe("已到布局边界");
    expect(placementError(day, left, { x: 4, y: 0 }, 6)).toBe("已到布局边界");
    expect(placementError(day, left, { x: 0, y: MAX_ROWS - 1 })).toBe("已到布局边界");
    expect(day.cards).toEqual([left, right]);
  });
  it("finds the first vacant rectangle within each group and reports a full grid", () => {
    const group = card("group", { group_id: "weekly", w: 2, h: 3 });
    const day = page("day", [card("root", { w: 6, h: MAX_ROWS }), group]);
    expect(firstVacancy(day, card("extra"), 6)).toBeNull();
    expect(firstVacancy(day, card("extra", { group_id: "weekly" }), 6)).toEqual({ x: 2, y: 0 });
    expect(firstVacancy(day, card("extra", { group_id: "other" }), 6)).toEqual({ x: 0, y: 0 });
  });
  it("uses the desktop width for placement and takes a card's width into account at the edge", () => {
    const day = page("day", [card("left", { w: 6 })]);
    const right = card("right");
    expect(firstVacancy(day, right, 36)).toEqual({ x: 6, y: 0 });
    expect(placementError(day, right, { x: 33, y: 5 }, 36)).toBe("");
    expect(placementError(day, right, { x: 34, y: 5 }, 36)).toBe("已到布局边界");
  });
  it("updates independent instances even when they share one business binding", () => {
    const a = card("a"),
      b = card("b", { x: 3 });
    const old = page("day", [a, b]);
    const next = upsertCard(old, { ...b, y: 3, resource_id: "thread-2" });
    expect(next.cards[0]).toBe(a);
    expect(next.cards[1].resource_id).toBe("thread-2");
    expect(next.cards[1].y).toBe(3);
    expect(old.cards[1]).toBe(b);
  });
  it("reflows narrow screens without losing, overlapping or rewriting logical cards", () => {
    const cards = [card("a", { x: 0, w: 2 }), card("b", { x: 2, w: 4 }), card("c", { y: 2, w: 6, h: 1 })];
    const original = structuredClone(cards);
    for (const columns of [2, 4]) {
      const projection = projectCards(cards, columns);
      expect(projection.map((item) => item.id)).toEqual(["a", "b", "c"]);
      const occupied = new Set<string>();
      for (const item of projection) {
        expect(item.x + item.w).toBeLessThanOrEqual(columns);
        for (let x = item.x; x < item.x + item.w; x++)
          for (let y = item.y; y < item.y + item.h; y++) {
            const cell = [x, y].join(",");
            expect(occupied.has(cell)).toBe(false);
            occupied.add(cell);
          }
      }
    }
    expect(projectCards(cards, 6)).toBe(cards);
    expect(cards).toEqual(original);
  });
  it("projects only cards outside the display without shifting cards that still fit", () => {
    const cards = [card("left", { x: 2 }), card("right", { x: 35 })];
    const projection = projectCards(cards, 14);
    expect(projection[0]).toBe(cards[0]);
    expect(projection[1].id).toBe("right");
    expect(projection[1].x + projection[1].w).toBeLessThanOrEqual(14);
    expect(cards[1].x).toBe(35);
    expect(projectCards(cards, 40)).toBe(cards);
  });
  it("temporarily exposes pages from disconnected displays and restores affinity on reconnect", () => {
    const all = [page("all"), page("desk", [], "primary"), page("projector", [], "secondary")];
    expect(pageOnMonitor(all, "primary", ["primary"])).toEqual(all);
    expect(pageOnMonitor(all, "primary", ["primary", "secondary"])).toEqual(all.slice(0, 2));
    expect(pageOnMonitor(all, "secondary", ["primary", "secondary"])).toEqual([all[0], all[2]]);
    expect(all[2].monitor_id).toBe("secondary");
  });
});

describe("desktop card data", () => {
  it("disables unresolved and already-processed references while keeping their state visible", () => {
    const approval = card("a", { kind: "approval", resource_id: "task-pending" });
    expect(describeCard(approval, snapshot).target?.id).toBe("task-pending");
    expect(describeCard({ ...approval, resource_id: "task-finished" }, snapshot)).toEqual({
      title: "审批请求",
      status: "已拒绝",
      target: undefined,
    });
    expect(describeCard({ ...approval, resource_id: "missing" }, snapshot).target).toBeUndefined();
    expect(describeCard({ ...approval, resource_id: null }, snapshot).title).toBe("1 项待确认任务");
    expect(describeCard(card("missing", { resource_id: null }), snapshot).title).toBe("尚未绑定");
  });
  it("exports geometry and user labels without profile bindings, cover, monitor or catalog data", () => {
    const day = {
      ...page("day", [card("cloned", { group_id: "weekly" })], "desk-monitor"),
      groups: [{ id: "weekly", name: "本周" }],
      cover_id: "private-cover",
      density: "compact" as const,
    };
    const layout = portableLayout({ version: 1, pages: [day] });
    expect(layout.pages[0]).toMatchObject({
      id: "day",
      density: "compact",
      groups: day.groups,
      cards: [{ id: "cloned", kind: "conversation", group_id: "weekly", x: 0, y: 0, w: 3, h: 2 }],
    });
    expect(layout.pages[0]).not.toHaveProperty("cover_id");
    expect(layout.pages[0]).not.toHaveProperty("monitor_id");
    expect(layout.pages[0].cards[0]).not.toHaveProperty("resource_id");
    expect(day.cards[0].resource_id).toBe("thread-1");
  });
});
