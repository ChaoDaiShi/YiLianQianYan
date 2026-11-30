import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import "./surfaceMotion.css";

export function useContentTransition<T extends HTMLElement>(view: string) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const content = ref.current;
    if (!content || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = content.animate([{ opacity: .68 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    return () => animation.cancel();
  }, [view]);
  return ref;
}

export function usePanelScroll<T extends HTMLElement>(view: string, ready = true) {
  const ref = useRef<T>(null);
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || !ready) return;
    panel.scrollTop = positions.current.get(view) ?? 0;
    const save = () => positions.current.set(view, panel.scrollTop);
    panel.addEventListener("scroll", save, { passive: true });
    return () => panel.removeEventListener("scroll", save);
  }, [view, ready]);
  return {
    ref,
    remember() {
      if (ready && ref.current) positions.current.set(view, ref.current.scrollTop);
    },
  };
}

export function closeDetailsOnEscape(event: KeyboardEvent<HTMLDetailsElement>) {
  if (event.key !== "Escape" || !event.currentTarget.open) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.open = false;
  event.currentTarget.querySelector("summary")?.focus();
}
