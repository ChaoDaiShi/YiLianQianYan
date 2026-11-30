import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, LayoutGrid, Settings2 } from "lucide-react";
import { getCover, type Card, type DesktopPage, type Group, type Snapshot } from "./desktopWorkbenchApi";
import { describeCard, MAX_COLUMNS } from "./workbenchGrid";
import WorkbenchGridView from "./WorkbenchGridView";

function PageCover({ scope, id }: { scope: string; id: string }) {
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let url: string | undefined;
    void getCover(scope, id)
      .then((value) => {
        if (alive) {
          url = value;
          setImage(value);
        } else URL.revokeObjectURL(value);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [scope, id]);
  if (failed) return <p className="dw-cover-status" data-desktop-region="">封面不可用</p>;
  return image ? <div className="dw-cover" data-desktop-region=""><img src={image} alt="" onError={() => setFailed(true)} /></div> : null;
}

interface PageViewProps {
  page: DesktopPage | undefined;
  snapshot: Snapshot;
  editing: boolean;
  visible: boolean;
  busy: boolean;
  offline: boolean;
  columns: number;
  onColumns: (columns: number) => void;
  onMove: (card: Card) => void;
  onConfigure: (card: Card) => void;
  onGroup: (group: Group) => void;
  onOpen: (card: Card) => void;
  onNotice: (message: string) => void;
}
export default function WorkbenchPageView({
  page,
  snapshot,
  editing,
  visible,
  busy,
  offline,
  columns,
  onColumns,
  onMove,
  onConfigure,
  onGroup,
  onOpen,
  onNotice,
}: PageViewProps) {
  const [closedGroups, setClosedGroups] = useState<Set<string>>(() => new Set());
  const [tooltip, setTooltip] = useState<string | null>(null);
  const [visibleRows, setVisibleRows] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const pageFocus = useRef(new Map<string, string>());
  const scrollPositions = useRef(new Map<string, number>());
  const id = page?.id;
  const density = page?.density;
  useLayoutEffect(() => {
    const panel = scroll.current;
    if (!panel) return;
    const measure = () => {
      const css = getComputedStyle(panel);
      const gap = parseFloat(css.getPropertyValue("--dw-gap"));
      const cell = parseFloat(css.getPropertyValue("--dw-column"));
      const row = parseFloat(css.getPropertyValue("--dw-row"));
      // The gutter stays reserved while scrolling so cards keep their columns.
      const width = panel.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
      const height = panel.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
      onColumns(Math.max(1, Math.min(MAX_COLUMNS, Math.floor((width + gap) / (cell + gap)))));
      setVisibleRows(Math.floor((height + gap) / (row + gap)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [id, density, onColumns]);
  useLayoutEffect(() => {
    const panel = scroll.current;
    if (!panel || !id) return;
    const top = scrollPositions.current.get(id) ?? 0;
    const focused = pageFocus.current.get(id);
    panel.scrollTop = top;
    const frame = requestAnimationFrame(() => {
      if (!panel.isConnected || panel.dataset.page !== id) return;
      panel.scrollTop = top;
      if (!focused) return;
      const card = [...panel.querySelectorAll<HTMLElement>("[data-card]")].find((el) => el.dataset.card === focused);
      card?.querySelector<HTMLElement>("button:not([disabled])")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [id]);
  const grid = (groupId: string | null) =>
    page && (
      <WorkbenchGridView
        key={page.id + ":" + (groupId ?? "") + ":" + editing}
        page={page}
        groupId={groupId}
        snapshot={snapshot}
        columns={columns}
        visibleRows={!groupId && !page.groups.length ? visibleRows : 0}
        editing={editing}
        visible={visible}
        busy={busy || offline}
        onMove={onMove}
        onConfigure={onConfigure}
        onOpen={onOpen}
        onNotice={onNotice}
      />
    );
  const focusedCard = page?.cards.find((c) => c.id === tooltip);
  const hasVisibleCards = Boolean(page && (page.cards.length || page.groups.length));
  return (
    <div
      key={id}
      ref={scroll}
      data-page={page?.id}
      data-desktop-scroll=""
      className="dw-scroll"
      onScroll={(e) => {
        if (page) scrollPositions.current.set(page.id, e.currentTarget.scrollTop);
      }}
      onFocusCapture={(e) => {
        const article = e.target.closest<HTMLElement>("[data-card]");
        const id = article?.dataset.card;
        if (page && id) pageFocus.current.set(page.id, id);
        const title = article?.querySelector<HTMLElement>(".dw-card-title");
        setTooltip(id && title && title.scrollWidth > title.clientWidth && e.target.matches(":focus-visible") ? id : null);
      }}
      onBlurCapture={() => setTooltip(null)}
    >
      {focusedCard && (
        <div className="dw-card-tooltip" role="tooltip" data-desktop-region="">
          {describeCard(focusedCard, snapshot).title}
        </div>
      )}
      {page?.cover_id && (snapshot.catalog.covers.some(cover => cover.id === page.cover_id)
        ? <PageCover key={snapshot.scope + ":" + page.cover_id} scope={snapshot.scope} id={page.cover_id} />
        : <p className="dw-cover-status" data-desktop-region="">封面不可用</p>)}
      {!hasVisibleCards && !editing && (
        <div className="dw-empty" data-desktop-region="">
          <LayoutGrid size={16} />
          <p>{page ? "此页尚未固定卡片" : "此显示器暂无桌面页"}</p>
        </div>
      )}
      {page && (
        <>
          {grid(null)}
          {page.groups.map((group) => {
            const collapsed = !editing && closedGroups.has(group.id);
            return (
              <section key={group.id} className="dw-group">
                <div className="dw-group-heading" data-desktop-region="">
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    disabled={editing}
                    onClick={() =>
                      setClosedGroups((previous) => {
                        const next = new Set(previous);
                        if (next.has(group.id)) next.delete(group.id);
                        else next.add(group.id);
                        return next;
                      })
                    }
                  >
                    <ChevronRight size={15} className={!collapsed ? "dw-chevron-open" : undefined} />
                    {group.name}
                  </button>
                  {editing && (
                    <button type="button" className="dw-icon" aria-label={`设置分组${group.name}`} onClick={() => onGroup(group)}>
                      <Settings2 size={14} />
                    </button>
                  )}
                </div>
                {!collapsed && grid(group.id)}
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
