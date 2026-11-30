import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, Download, Upload } from "lucide-react";
import { Button, Input, Modal } from "../../components/ui";
import { getHistory, getTemplate, listHistory, listTemplates, saveTemplate, type Layout, type Snapshot } from "./desktopWorkbenchApi";
import { choices, describeCard, widgets } from "./workbenchGrid";

export function portableLayout(layout: Layout): Layout {
  return {
    version: 1,
    pages: layout.pages.map((page) => ({
      id: page.id,
      name: page.name,
      density: page.density ?? "comfortable",
      groups: page.groups.map(({ id, name }) => ({ id, name })),
      cards: page.cards.map(({ id, kind, group_id, x, y, w, h }) => ({ id, kind, group_id: group_id ?? null, x, y, w, h })),
    })),
  };
}

function historyDescription(reason:string) {
  const [operation, version] = reason.split(":");
  switch (operation) {
    case "restore": return version ? `从版本 ${version} 恢复` : "从历史恢复";
    case "upgrade": return version ? `升级为布局格式 v${version}` : "升级布局格式";
    case "reset": return "恢复默认";
    case "initial": return "初始布局";
    default: return "保存布局";
  }
}

function LayoutPreview({
  layout,
  snapshot,
  onBind,
}: {
  layout: Layout;
  snapshot: Snapshot;
  onBind?: (id: string, resource: string) => void;
}) {
  const [selected, setSelected] = useState(layout.pages[0]?.id);
  const page = layout.pages.find((item) => item.id === selected) ?? layout.pages[0];
  if (!page) return null;
  const columns = Math.max(6, ...page.cards.map((card) => card.x + card.w));
  function cards(groupId: string | null) {
    return (
      <div className="dw-preview-grid" style={{ "--dw-preview-columns": columns } as CSSProperties}>
        {page.cards
          .filter((card) => (card.group_id ?? null) === groupId)
          .map((card) => (
            <div
              key={card.id}
              data-kind={card.kind}
              style={{
                gridColumn: `${card.x + 1} / span ${card.w}`,
                gridRow: `${card.y + 1} / span ${card.h}`,
              }}
              title={describeCard(card, snapshot).title}
            >
              {widgets[card.kind].name}
            </div>
          ))}
      </div>
    );
  }
  const unbound = layout.pages.flatMap((item) =>
    item.cards.filter((card) => card.kind !== "clock").map((card) => ({ name: item.name, card })),
  );
  return (
    <>
      <label className="dw-field">
        预览页面
        <select value={page.id} onChange={(e) => setSelected(e.target.value)}>
          {layout.pages.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <div className="dw-preview" aria-label="布局预览">
        {cards(null)}
        {page.groups.map((group) => (
          <section key={group.id}>
            <h4>{group.name}</h4>
            {cards(group.id)}
          </section>
        ))}
        {!page.cards.length && <p>此页为空</p>}
      </div>
      {onBind && unbound.length > 0 && (
        <fieldset className="dw-fields">
          <legend>绑定本档案对象</legend>
          {unbound.map(({ name, card }, index) => (
            <label key={card.id}>
              {name} · {widgets[card.kind].name} {index + 1}
              <select value={card.resource_id ?? ""} onChange={(e) => onBind(card.id, e.target.value)}>
                <option value="">{card.kind === "approval" ? "全部待确认任务" : "稍后绑定"}</option>
                {choices(card.kind, snapshot).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.title}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </fieldset>
      )}
      {!onBind && (
        <ul className="dw-preview-items">
          {page.cards.map((card) => (
            <li key={card.id}>
              <span>{widgets[card.kind].name}</span>
              {describeCard(card, snapshot).title}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

type Choice = { id: string; label: string; description: string };
type Preview = { id: string; label: string; layout: Layout };
export default function WorkbenchLibraryDialog({
  mode,
  snapshot,
  draft,
  dirty,
  onApply,
  onClose,
}: {
  mode: "history" | "templates";
  snapshot: Snapshot;
  draft: Layout;
  dirty: boolean;
  onApply: (scope: string, expected: number, layout: Layout, restore?: number) => Promise<void>;
  onClose: () => void;
}) {
  const [expected] = useState(snapshot.revision);
  const [items, setItems] = useState<Choice[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const alive = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const scope = snapshot.scope;
  const history = mode === "history";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const request = history
      ? listHistory(scope).then((rows) =>
          rows.map((row) => ({
            id: String(row.revision),
            label: `版本 ${row.revision} · ${new Date(row.created_at).toLocaleString()}`,
            description: historyDescription(row.reason),
          })),
        )
      : listTemplates(scope).then((rows) =>
          rows.map((row) => ({ id: row.id, label: row.name, description: new Date(row.created_at).toLocaleString() })),
        );
    void request
      .then((value) => {
        if (active) setItems(value);
      })
      .catch((cause) => {
        if (active) setError(String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [mode, reload, scope, history]);

  async function action(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function show(item: Choice) {
    const data = history ? await getHistory(Number(item.id), scope) : await getTemplate(item.id, scope);
    if (alive.current) setPreview({ id: item.id, label: item.label, layout: data.layout });
  }
  async function saveNamed(templateName: string, layout: Layout) {
    const saved = await saveTemplate(scope, templateName, layout);
    if (!alive.current) return;
    setName("");
    setReload((value) => value + 1);
    setPreview({ id: saved.id, label: saved.name, layout: saved.layout });
    setNotice("模板已保存到当前档案。");
  }
  async function importFile(file: File) {
    if (file.size > 1024 * 1024) throw new Error("模板文件请控制在 1 MiB 以内。");
    const data = JSON.parse(await file.text());
    if (
      data?.format !== "yilian.desktop.template" ||
      data.layout?.version !== 1 ||
      !Array.isArray(data.layout.pages) ||
      typeof data.name !== "string" ||
      !data.name.trim()
    ) {
      throw new Error("无法识别此桌面模板，请选择从工作台导出的 JSON 文件。");
    }
    await saveNamed(data.name, portableLayout(data.layout));
  }
  function exportFile(item: Preview) {
    const blob = new Blob(
      [JSON.stringify({ format: "yilian.desktop.template", name: item.label, layout: portableLayout(item.layout) }, null, 2)],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = item.label.replace(/[<>:"/\\|?*]/g, "_") + ".desktop.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  function bind(cardId: string, value: string) {
    setPreview(
      (old) =>
        old && {
          ...old,
          layout: {
            ...old.layout,
            pages: old.layout.pages.map((page) => ({
              ...page,
              cards: page.cards.map((card) => (card.id === cardId ? { ...card, resource_id: value || null } : card)),
            })),
          },
        },
    );
  }
  const stale = snapshot.revision !== expected;
  return (
    <Modal
      open
      title={history ? "布局历史" : "本地模板"}
      onClose={onClose}
      closeDisabled={busy}
      size="md"
      footer={
        <>
          {preview && (
            <Button
              variant="ghost"
              className="mr-auto"
              size="sm"
              disabled={busy}
              onClick={() => {
                setPreview(null);
                setError("");
                setNotice("");
              }}
            >
              <ArrowLeft size={14} />
              返回列表
            </Button>
          )}
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            关闭
          </Button>
          {preview && (
            <Button
              loading={busy}
              disabled={stale || (history && Number(preview.id) === snapshot.revision)}
              onClick={() =>
                void action(async () => {
                  await onApply(scope, expected, preview.layout, history ? Number(preview.id) : undefined);
                })
              }
            >
              {history ? "恢复此版本" : "应用模板"}
            </Button>
          )}
        </>
      }
    >
      <div className="dw-library">
        {preview ? (
          <>
            <div className="dw-library-title">
              <strong>{preview.label}</strong>
              {!history && (
                <Button size="sm" variant="ghost" onClick={() => exportFile(preview)}>
                  <Download size={14} />
                  导出
                </Button>
              )}
            </div>
            <LayoutPreview key={preview.id} layout={preview.layout} snapshot={snapshot} onBind={history ? undefined : bind} />
            <p className="dw-hint">
              {dirty && "应用后将替换未保存的调整。"}
              {history ? "恢复会生成新的布局版本。" : "应用会替换当前桌面布局，可以从布局历史恢复。"}
            </p>
          </>
        ) : (
          <>
            {!history && (
              <div className="dw-template-actions">
                <Input label="模板名称" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
                <div>
                  <Button size="sm" disabled={!name.trim() || busy} onClick={() => void action(() => saveNamed(name.trim(), draft))}>
                    保存当前布局为模板
                  </Button>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => fileInput.current?.click()}>
                    <Upload size={14} />
                    导入模板
                  </Button>
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  accept=".json,application/json"
                  aria-label="选择桌面模板文件"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void action(() => importFile(file));
                  }}
                />
              </div>
            )}
            {loading ? (
              <p role="status">正在读取…</p>
            ) : items.length ? (
              <div className="dw-library-list">
                {items.map((item) => (
                  <button type="button" key={item.id} disabled={busy} onClick={() => void action(() => show(item))}>
                    <strong>{item.label}</strong>
                    <span>
                      {history && item.id === String(snapshot.revision) ? "当前版本 · " : ""}
                      {item.description}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              !error && <p>{history ? "暂无布局历史" : "尚未保存模板"}</p>
            )}
          </>
        )}
        {stale && <p role="alert">布局已在其他窗口更新。请关闭并重新打开预览。</p>}
        {error && (
          <p role="alert">
            {error}{" "}
            {!preview && (
              <button type="button" onClick={() => setReload((v) => v + 1)}>
                重新读取
              </button>
            )}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
      </div>
    </Modal>
  );
}
