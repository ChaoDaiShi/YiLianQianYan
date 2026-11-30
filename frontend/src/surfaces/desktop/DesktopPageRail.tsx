import { useEffect, useRef } from "react";
import { Plus } from "lucide-react";
import type { DesktopPage } from "./desktopWorkbenchApi";

interface DesktopPageRailProps {
  pages: DesktopPage[];
  selected?: string;
  addDisabled: boolean;
  onSelect: (id: string) => void;
  onAdd: () => void;
}

export default function DesktopPageRail({ pages, selected, addDisabled, onSelect, onAdd }: DesktopPageRailProps) {
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);

  return (
    <nav className="dw-page-rail" aria-label="桌面分页" data-desktop-region="">
      <div className="dw-page-list">
        {pages.map((page) => (
          <button
            type="button"
            key={page.id}
            ref={page.id === selected ? active : undefined}
            aria-current={page.id === selected ? "page" : undefined}
            title={page.name}
            onClick={() => onSelect(page.id)}
          >
            {page.name}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="dw-add-page"
        aria-label="新建桌面页"
        title="新建桌面页"
        disabled={addDisabled}
        onClick={onAdd}
      >
        <Plus size={17} aria-hidden="true" />
      </button>
    </nav>
  );
}
