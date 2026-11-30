
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummary } from "../../types";

export type HistorySource = "desktop" | "channel";

export function useConversationSidebarState(activeId: string | null, conversations: ConversationSummary[]) {
  const [source, setSource] = useState<HistorySource>("desktop");
  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const scrollPositions = useRef<Record<HistorySource, number>>({ desktop: 0, channel: 0 });
  const activeSource = useMemo(() => {
    const active = conversations.find(row => row.id === activeId);
    return active ? active.origin?.kind ?? "desktop" : undefined;
  }, [activeId, conversations]);

  useLayoutEffect(() => {
    if (activeId && activeSource) setSource(activeSource);
  }, [activeId, activeSource]);

  const updateQuery = (value: string) => {
    scrollPositions.current = { desktop: 0, channel: 0 };
    setQuery(value);
  };

  const toggleGroup = (key: string) => setCollapsedGroups(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return { source, setSource, query, updateQuery, collapsedGroups, toggleGroup, scrollPositions };
}
