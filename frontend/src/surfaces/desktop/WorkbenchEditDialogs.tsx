import { useState } from "react";
import { Button, Input, Modal } from "../../components/ui";
import type { Card, CardKind, DesktopPage, Group, Monitor, Snapshot } from "./desktopWorkbenchApi";
import { choices, firstVacancy, MAX_CARD_WIDTH, placementError, widgets } from "./workbenchGrid";

interface CardProps {
  page: DesktopPage;
  existing?: Card;
  snapshot: Snapshot;
  columns: number;
  onSave: (card: Card) => void;
  onRemove: (id: string) => void;
  onClose: () => void;
}

export function WorkbenchCardDialog({ page, existing, snapshot, columns, onSave, onRemove, onClose }: CardProps) {
  const [kind, setKind] = useState<CardKind>(existing?.kind ?? "workspace");
  const [resource, setResource] = useState(existing?.resource_id ?? "");
  const [group, setGroup] = useState(existing?.group_id ?? "");
  const [cover, setCover] = useState(existing?.cover_id ?? "");
  const [width, setWidth] = useState(existing?.w ?? Math.min(columns, widgets.workspace.w));
  const [height, setHeight] = useState(existing?.h ?? widgets.workspace.h);
  const [error, setError] = useState("");
  const options = choices(kind, snapshot);
  const oldMissing = resource && !options.some((item) => item.id === resource);
  const widthLimit = Math.min(columns, MAX_CARD_WIDTH);
  const widths = Array.from({ length: widthLimit }, (_, index) => index + 1);
  if (width > widthLimit) widths.push(width);
  function submit() {
    const card: Card = {
      id: existing?.id ?? crypto.randomUUID(),
      kind,
      resource_id: resource || null,
      group_id: group || null,
      ...(kind === "game" && cover ? { cover_id: cover } : {}),
      x: existing?.x ?? 0,
      y: existing?.y ?? 0,
      w: width,
      h: height,
    };
    const position = !existing || group !== (existing.group_id ?? "")
      ? firstVacancy(page, card, columns)
      : { x: card.x, y: card.y };
    if (!position) {
      setError("本组没有足够的连续空位");
      return;
    }
    const issue = placementError(page, card, position);
    if (issue) {
      setError(issue);
      return;
    }
    onSave({ ...card, ...position });
  }
  return (
    <Modal
      open
      title={existing ? "卡片设置" : "添加卡片"}
      onClose={onClose}
      footer={
        <>
          {existing && (
            <Button className="mr-auto" variant="ghost" size="sm" onClick={() => onRemove(existing.id)}>
              移除卡片
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={!existing && ["workspace", "conversation", "application", "game"].includes(kind) && !resource}>
            {existing ? "确定" : "添加"}
          </Button>
        </>
      }
    >
      <div className="dw-fields">
        <label>
          组件类型
          <select
            value={kind}
            disabled={!!existing}
            onChange={(e) => {
              const next = e.target.value as CardKind;
              setKind(next);
              setResource("");
              setWidth(Math.min(columns, widgets[next].w));
              setHeight(widgets[next].h);
              setError("");
            }}
          >
            {Object.entries(widgets).map(([value, item]) => (
              <option key={value} value={value}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        {kind !== "clock" && (
          <label>
            {kind === "approval" ? "审批范围" : "绑定对象"}
            <select value={resource} onChange={(e) => setResource(e.target.value)}>
              <option value="">{kind === "approval" ? "全部待确认任务" : "请选择"}</option>
              {oldMissing && <option value={resource}>原对象不可用</option>}
              {options.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                  {item.status === "archived" ? "（已归档）" : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === "game" && <label>
          游戏封面<select value={cover} onChange={event => setCover(event.target.value)}>
            <option value="">使用快捷方式图标</option>
            {cover && !snapshot.catalog.covers.some(item => item.id === cover) && <option value={cover}>原封面不可用</option>}
            {snapshot.catalog.covers.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
        <label>
          所属分组
          <select value={group} onChange={(e) => setGroup(e.target.value)}>
            <option value="">页面根目录</option>
            {page.groups.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <div className="dw-field-pair">
          <label>
            宽度
            <select value={width} onChange={(e) => setWidth(Number(e.target.value))}>
              {widths.map((n) => (
                <option key={n} value={n}>
                  {n} 格
                </option>
              ))}
            </select>
          </label>
          <label>
            高度
            <select value={height} onChange={(e) => setHeight(Number(e.target.value))}>
              {Array.from(new Set([1, 2, 3, 4, height]))
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {n} 格
                  </option>
                ))}
            </select>
          </label>
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

interface PageProps {
  existing?: DesktopPage;
  snapshot: Snapshot;
  monitors: Monitor[];
  canRemove: boolean;
  onSave: (page: DesktopPage) => void;
  onRemove: () => void;
  onClose: () => void;
}

export function WorkbenchPageDialog({ existing, snapshot, monitors, canRemove, onSave, onRemove, onClose }: PageProps) {
  const [name, setName] = useState(existing?.name ?? "");
  const [monitor, setMonitor] = useState(existing?.monitor_id ?? "");
  const [cover, setCover] = useState(existing?.cover_id ?? "");
  const [density, setDensity] = useState<"comfortable" | "compact">(existing?.density ?? "comfortable");
  function submit() {
    if (!name.trim()) return;
    onSave({
      id: existing?.id ?? crypto.randomUUID(),
      name: name.trim(),
      monitor_id: monitor || null,
      cover_id: cover || null,
      density,
      cards: existing?.cards ?? [],
      groups: existing?.groups ?? [],
    });
  }
  return (
    <Modal
      open
      title={existing ? "页面设置" : "添加页面"}
      onClose={onClose}
      footer={
        <>
          {existing && canRemove && (
            <Button variant="ghost" size="sm" className="mr-auto" onClick={onRemove}>
              移除页面
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={!name.trim()}>
            {existing ? "确定" : "添加"}
          </Button>
        </>
      }
    >
      <div className="dw-fields">
        <Input
          label="页面名称"
          maxLength={64}
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
          }}
        />
        <label>
          显示位置
          <select value={monitor} onChange={(e) => setMonitor(e.target.value)}>
            <option value="">所有显示器</option>
            {monitor && !monitors.some((m) => m.id === monitor) && <option value={monitor}>原显示器暂未连接</option>}
            {monitors.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          卡片密度
          <select value={density} onChange={(e) => setDensity(e.target.value as typeof density)}>
            <option value="comfortable">舒展</option>
            <option value="compact">紧凑</option>
          </select>
        </label>
        <label>
          封面
          <select value={cover} onChange={(e) => setCover(e.target.value)}>
            <option value="">使用主题背景</option>
            {cover && !snapshot.catalog.covers.some((item) => item.id === cover) && <option value={cover}>原封面不可用</option>}
            {snapshot.catalog.covers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        </label>
      </div>
    </Modal>
  );
}

export function WorkbenchGroupDialog({
  existing,
  hasCards,
  onSave,
  onRemove,
  onClose,
}: {
  existing?: Group;
  hasCards: boolean;
  onSave: (group: Group) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(existing?.name ?? "");
  function submit() {
    if (name.trim()) onSave({ id: existing?.id ?? crypto.randomUUID(), name: name.trim() });
  }
  return (
    <Modal
      open
      title={existing ? "分组设置" : "新建分组"}
      onClose={onClose}
      footer={
        <>
          {existing && (
            <Button
              variant="ghost"
              className="mr-auto"
              disabled={hasCards}
              title={hasCards ? "请先移动分组中的卡片" : undefined}
              onClick={onRemove}
            >
              移除空分组
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!name.trim()} onClick={submit}>
            确定
          </Button>
        </>
      }
    >
      <Input
        label="分组名称"
        autoFocus
        maxLength={64}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
        }}
      />
    </Modal>
  );
}
