
import { useEffect, useState } from "react";
import { AppWindow, Gamepad2 } from "lucide-react";
import { getCover, getDesktopShortcutIcon, type Card, type Snapshot } from "./desktopWorkbenchApi";

export default function ShortcutArtwork({ card, snapshot }: { card: Card; snapshot: Snapshot }) {
  const cover = card.cover_id && snapshot.catalog.covers.some(item => item.id === card.cover_id) ? card.cover_id : undefined;
  const icon = card.resource_id ?? undefined;
  const [art, setArt] = useState<{ key: string; url: string; cover: boolean }>();
  const key = JSON.stringify([snapshot.scope, cover, icon]);
  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    async function read() {
      if (cover) {
        try {
          return { url: await getCover(snapshot.scope, cover), cover: true };
        } catch {
          // Show the original shortcut icon when a selected cover becomes unavailable.
        }
      }
      if (!icon) return;
      const bytes = await getDesktopShortcutIcon(icon);
      return { url: URL.createObjectURL(new Blob([bytes], { type: "image/png" })), cover: false };
    }
    void read().then(result => {
      if (!result) return;
      if (active) {
        objectUrl = result.url;
        setArt({ ...result, key });
      } else URL.revokeObjectURL(result.url);
    }).catch(() => undefined);
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key, cover, icon, snapshot.scope]);
  if (art?.key === key) return <img className={art.cover ? "dw-game-cover" : "dw-shortcut-icon"} src={art.url} alt="" draggable={false} />;
  return card.kind === "game" ? <Gamepad2 className="dw-shortcut-icon" /> : <AppWindow className="dw-shortcut-icon" />;
}
