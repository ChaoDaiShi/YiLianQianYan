import { useEffect, useRef, useState } from "react";
import { listDesktopShortcuts, type Snapshot } from "./desktopWorkbenchApi";

export function useDesktopShortcuts(visible: boolean) {
  const [shortcuts, setShortcuts] = useState<Snapshot["catalog"]["shortcuts"]>();
  const [shortcutError, setShortcutError] = useState("");
  const shortcutRequest = useRef(0);
  function loadShortcuts() {
    const version = ++shortcutRequest.current;
    setShortcutError("");
    void listDesktopShortcuts().then((items) => {
      if (version === shortcutRequest.current) setShortcuts(items);
    }).catch((cause) => {
      if (version === shortcutRequest.current) setShortcutError(String(cause));
    });
  }
  useEffect(() => {
    if (!visible || !navigator.userAgent.includes("Windows")) return;
    loadShortcuts();
    window.addEventListener("focus", loadShortcuts);
    return () => {
      shortcutRequest.current++;
      window.removeEventListener("focus", loadShortcuts);
    };
  }, [visible]);
  return { shortcuts, shortcutError, loadShortcuts };
}
