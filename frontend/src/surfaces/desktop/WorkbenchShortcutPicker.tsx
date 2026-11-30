
import { useMemo, useState } from "react";
import { Button, Input, Modal } from "../../components/ui";
import type { Card, DesktopPage, Entry } from "./desktopWorkbenchApi";
import { firstVacancy, widgets } from "./workbenchGrid";

export function placeShortcuts(page: DesktopPage, kind: "application" | "game", ids: string[], columns: number, groupId: string) {
  const cards = [...page.cards];
  const { w, h } = widgets[kind];
  for (const resource_id of ids) {
    const card: Card = { id: crypto.randomUUID(), kind, resource_id, group_id: groupId || null, x: 0, y: 0, w, h };
    const cell = firstVacancy({ ...page, cards }, card, columns);
    if (!cell) return null;
    cards.push({ ...card, ...cell });
  }
  return cards;
}

export default function WorkbenchShortcutPicker({ page, entries, columns, onSave, onClose, onReload, error }: {
  page: DesktopPage;
  entries?: Entry[];
  columns: number;
  onSave: (cards: Card[]) => void;
  onClose: () => void;
  onReload: () => void;
  error: string;
}) {
  const [kind, setKind] = useState<"application" | "game">("application");
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [placementError, setPlacementError] = useState("");
  const already = useMemo(() => new Set(page.cards.filter(card => card.kind === kind).map(card => card.resource_id)), [page.cards, kind]);
  const filtered = entries?.filter(entry => entry.title.toLowerCase().includes(query.trim().toLowerCase()));

  function submit() {
    const cards = placeShortcuts(page, kind, selected, columns, group);
    if (!cards || cards.length > 256) {
      setPlacementError("本页空间不足，请减少选择的快捷方式或新建一页。");
      return;
    }
    onSave(cards);
  }

  return <Modal open title="添加快捷方式" onClose={onClose} footer={<>
    <Button variant="secondary" onClick={onClose}>取消</Button>
    <Button disabled={!selected.length} onClick={submit}>{selected.length ? `添加 ${selected.length} 个` : "添加"}</Button>
  </>}>
    <div className="dw-fields">
      <div className="dw-field-pair">
        <label>显示方式<select value={kind} onChange={event => {
          setKind(event.target.value === "game" ? "game" : "application");
          setSelected([]);
          setPlacementError("");
        }}><option value="application">应用图标</option><option value="game">游戏封面</option></select></label>
        <label>所属分组<select value={group} onChange={event => setGroup(event.target.value)}>
          <option value="">页面根目录</option>{page.groups.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
      </div>
      <Input label="搜索桌面与开始菜单快捷方式" value={query} onChange={event => setQuery(event.target.value)} />
      {error && <p role="alert">{error} <Button size="sm" variant="secondary" onClick={onReload}>重新读取</Button></p>}
      {filtered && <div className="dw-shortcut-list">{filtered.map(entry => (
        <label key={entry.id} title={entry.title}>
          <input type="checkbox" checked={selected.includes(entry.id)} disabled={already.has(entry.id)} onChange={event => {
            const checked = event.target.checked;
            setSelected(old => checked ? [...old, entry.id] : old.filter(id => id !== entry.id));
            setPlacementError("");
          }} />
          <span>{entry.title}</span><small>{already.has(entry.id) ? "已添加" : entry.status}</small>
        </label>
      ))}</div>}
      {filtered?.length === 0 && <p>{query.trim() ? "没有匹配的快捷方式。" : "桌面和开始菜单中暂无快捷方式。"}</p>}
      {!entries && !error && <p role="status">正在读取快捷方式…</p>}
      {placementError && <p role="alert">{placementError}</p>}
    </div>
  </Modal>;
}
