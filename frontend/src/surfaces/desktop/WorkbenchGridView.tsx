import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { AppWindow, ArrowUpRight, Bell, Clock3, FolderOpen, Gamepad2, GripVertical, MessageSquare, SlidersHorizontal } from "lucide-react";
import ShortcutArtwork from "./ShortcutArtwork";
import type { Card, DesktopPage, Snapshot } from "./desktopWorkbenchApi";
import { describeCard, isShortcut, MAX_ROWS, placementError, projectCards, widgets } from "./workbenchGrid";

const icons = { workspace: FolderOpen, conversation: MessageSquare, approval: Bell, clock: Clock3, application: AppWindow, game: Gamepad2 };
const cellStyle = (card: Pick<Card, "x" | "y" | "w" | "h">): CSSProperties => ({
  gridColumn: `${card.x + 1} / span ${card.w}`,
  gridRow: `${card.y + 1} / span ${card.h}`,
});

function MinuteClock({ visible }: { visible: boolean }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!visible) return;
    let timer = 0;
    const tick = () => {
      const date = new Date();
      setNow(date);
      timer = window.setTimeout(tick, 60_000 - date.getSeconds() * 1000 - date.getMilliseconds());
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [visible]);
  return <time dateTime={now.toISOString()}>{now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>;
}

interface Drag {
  card: Card;
  startX: number;
  startY: number;
  column: number;
  row: number;
  gridTop: number;
  x: number;
  y: number;
}
interface Props {
  page: DesktopPage;
  groupId: string | null;
  snapshot: Snapshot;
  columns: number;
  visibleRows: number;
  editing: boolean;
  visible: boolean;
  busy: boolean;
  onMove: (card: Card) => void;
  onConfigure: (card: Card) => void;
  onOpen: (card: Card) => void;
  onNotice: (notice: string) => void;
}

export default function WorkbenchGridView({
  page,
  groupId,
  snapshot,
  columns,
  visibleRows,
  editing,
  visible,
  busy,
  onMove,
  onConfigure,
  onOpen,
  onNotice,
}: Props) {
  const grid = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const pointer = useRef<{ id: number; handle: HTMLButtonElement } | null>(null);

  const endDrag = () => {
    const active = pointer.current;
    pointer.current = null;
    setDrag(null);
    if (active?.handle.hasPointerCapture(active.id)) active.handle.releasePointerCapture(active.id);
  };
  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) return;
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      endDrag();
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [dragging]);

  const groupCards = page.cards.filter((card) => (card.group_id ?? null) === groupId);
  const cards = projectCards(groupCards, columns);

  const locate = (event: PointerEvent<HTMLButtonElement>, start: Drag) => {
    const element = grid.current!;
    const css = getComputedStyle(element);
    const colGap = parseFloat(css.columnGap);
    const colStride = (element.clientWidth + colGap) / columns;
    const rowStride = parseFloat(css.gridAutoRows) + parseFloat(css.rowGap);
    return {
      ...start,
      x: start.column + Math.round((event.clientX - start.startX) / colStride),
      y: start.row + Math.round((event.clientY - start.startY + start.gridTop - element.getBoundingClientRect().top) / rowStride),
    };
  };
  function move(card: Card, x: number, y: number) {
    const error = placementError(page, card, { x, y }, columns);
    if (error) {
      onNotice(error);
      return;
    }
    onMove({ ...card, x, y });
    onNotice(`已移到第 ${y + 1} 行、第 ${x + 1} 列`);
  }
  function keyboardMove(event: KeyboardEvent<HTMLButtonElement>, card: Card, position: Card) {
    const offsets: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const delta = offsets[event.key];
    if (!delta) return;
    event.preventDefault();
    move(card, position.x + delta[0], position.y + delta[1]);
  }
  const lastRow = Math.max(0, ...cards.map((card) => card.y + card.h));
  const reason = drag ? placementError(page, drag.card, drag, columns) : "";
  return (
    <div
      ref={grid}
      className="dw-grid"
      role="list"
      aria-label={groupId ? "分组卡片" : "桌面卡片"}
      data-editing={editing}
      style={
        {
          "--dw-columns": columns,
          "--dw-rows": Math.min(MAX_ROWS, Math.max(3, visibleRows, lastRow + 2, (drag?.y ?? 0) + (drag?.card.h ?? 0))),
        } as CSSProperties
      }
    >
      {cards.map((card, index) => {
        const storedCard = groupCards[index];
        const { title, status, target } = describeCard(card, snapshot);
        const Icon = icons[card.kind];
        const canOpen = !!target || (card.kind === "approval" && !card.resource_id && snapshot.catalog.approvals.length > 0);
        return (
          <article
            data-short={card.h === 1}
            data-narrow={card.w === 1}
            key={card.id}
            role="listitem"
            className="dw-card"
            data-card={card.id}
            data-desktop-region=""
            data-kind={card.kind}
            data-dragging={drag?.card.id === card.id}
            style={cellStyle(card)}
          >
            {isShortcut(card.kind) && <ShortcutArtwork card={card} snapshot={snapshot} />}
            <div className="dw-card-top">
              <span className="dw-card-kind">
                <Icon size={15} />
                {widgets[card.kind].name}
              </span>
              {editing ? (
                <button
                  type="button"
                  className="dw-icon dw-grip"
                  aria-label={`移动${title}`}
                  title="拖动或用方向键逐格移动"
                  disabled={busy}
                  onKeyDown={(event) => keyboardMove(event, storedCard, card)}
                  onPointerDown={(event) => {
                    if (!event.isPrimary || event.button !== 0 || pointer.current) return;
                    event.currentTarget.focus({ preventScroll: true });
                    event.currentTarget.setPointerCapture(event.pointerId);
                    pointer.current = { id: event.pointerId, handle: event.currentTarget };
                    setDrag({
                      card: storedCard,
                      startX: event.clientX,
                      startY: event.clientY,
                      column: card.x,
                      row: card.y,
                      gridTop: grid.current!.getBoundingClientRect().top,
                      x: card.x,
                      y: card.y,
                    });
                  }}
                  onPointerMove={(event) => {
                    if (drag && pointer.current?.id === event.pointerId) setDrag(locate(event, drag));
                  }}
                  onPointerUp={(event) => {
                    if (!drag || pointer.current?.id !== event.pointerId) return;
                    const at = locate(event, drag);
                    endDrag();
                    if (at.x !== drag.column || at.y !== drag.row) move(storedCard, at.x, at.y);
                  }}
                  onPointerCancel={endDrag}
                  onLostPointerCapture={() => {
                    if (pointer.current) endDrag();
                  }}
                >
                  <GripVertical size={16} />
                </button>
              ) : (
                canOpen && <ArrowUpRight size={15} aria-hidden="true" />
              )}
            </div>
            <strong className="dw-card-title" title={title}>
              {card.kind === "clock" ? <MinuteClock visible={visible} /> : title}
            </strong>
            <div className="dw-card-bottom">
              <span title={status}>{status}</span>
              {editing && (
                <button
                  type="button"
                  className="dw-icon"
                  aria-label={`设置${title}`}
                  title="卡片设置"
                  disabled={busy}
                  onClick={() => onConfigure(storedCard)}
                >
                  <SlidersHorizontal size={14} />
                </button>
              )}
            </div>
            {!editing && canOpen && (
              <button
                type="button"
                disabled={busy}
                className="dw-open-card"
                aria-label={`打开${title}`}
                title={title}
                onClick={() => onOpen(storedCard)}
              />
            )}
          </article>
        );
      })}
      {drag && (
        <div
          aria-hidden="true"
          className="dw-placement"
          data-invalid={!!reason}
          style={cellStyle({
            ...drag.card,
            w: Math.min(columns, drag.card.w),
            x: Math.max(0, Math.min(columns - drag.card.w, drag.x)),
            y: Math.max(0, Math.min(MAX_ROWS - drag.card.h, drag.y)),
          })}
        >
          <span>{reason || `第 ${drag.y + 1} 行 · 第 ${drag.x + 1} 列`}</span>
        </div>
      )}
    </div>
  );
}
