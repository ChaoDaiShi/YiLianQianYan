import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useRef, type RefObject } from "react";

const regionSelector = "[data-desktop-region]";
const scrollSelector = "[data-desktop-scroll]";

type Bounds = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;

function intersection(a: Bounds, b: Bounds): Bounds {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

function scrollBounds(panel: HTMLElement): Bounds {
  const rect = panel.getBoundingClientRect();
  const left = rect.left + panel.clientLeft;
  const top = rect.top + panel.clientTop;
  return { left, top, right: left + panel.clientWidth, bottom: top + panel.clientHeight };
}

function collectRegions(surface: HTMLElement, elements: HTMLElement[], width: number, height: number) {
  if (surface.querySelector('[data-desktop-fullscreen="true"]')) {
    return [{ x: 0, y: 0, width, height }];
  }
  const viewport = { left: 0, top: 0, right: width, bottom: height };
  const bounds = elements.map((el) => {
    const rect = el.getBoundingClientRect();
    const panel = el.closest<HTMLElement>(scrollSelector);
    if (!panel) return rect;
    const clip = scrollBounds(panel);
    if (el !== panel) return intersection(rect, clip);
    // Keep the actual scrollbar reachable when all cards are scrolled out of view.
    return { ...clip, left: clip.right, right: panel.scrollHeight > panel.clientHeight ? rect.right : clip.right };
  });
  return bounds.flatMap((rect) => {
    const { left, top, right, bottom } = intersection(rect, viewport);
    return right > left && bottom > top ? [{ x: left, y: top, width: right - left, height: bottom - top }] : [];
  });
}

type Measurement = {
  key: string;
  payload: { regions: ReturnType<typeof collectRegions>; viewportWidth: number; viewportHeight: number };
};

export function useDesktopRegions(ref: RefObject<HTMLElement>, visible: boolean) {
  const refresh = useRef<() => void>();
  useLayoutEffect(() => {
    const surface = ref.current;
    if (!surface || !window.__TAURI_INTERNALS__) return;
    let active = true;
    let scheduled = false;
    let visibility = 0;
    let applied: string | undefined;
    let inFlight: Measurement | undefined;
    let pending: Measurement | undefined;
    const observed = new Set<HTMLElement>();
    const resize = new ResizeObserver(schedule);

    function flush() {
      if (!active || inFlight || !pending) return;
      const measurement = pending;
      pending = undefined;
      if (measurement.key === applied) return;
      inFlight = measurement;
      void invoke("desktop_workbench_regions", measurement.payload)
        .then(
          () => { applied = measurement.key; },
          (error) => {
            applied = undefined;
            console.error("Failed to update desktop card regions", error);
          },
        )
        .finally(() => {
          inFlight = undefined;
          flush();
        });
    }

    const publish = () => {
      const elements = [...surface.querySelectorAll<HTMLElement>(`${regionSelector}, ${scrollSelector}`)];
      const current = new Set([surface, ...elements]);
      for (const element of observed) {
        if (!current.has(element)) {
          resize.unobserve(element);
          observed.delete(element);
        }
      }
      for (const element of current) {
        if (!observed.has(element)) {
          resize.observe(element);
          observed.add(element);
        }
      }
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      const regions = collectRegions(surface, elements, viewportWidth, viewportHeight);
      const payload = { regions, viewportWidth, viewportHeight };
      const key = `${visibility}:${JSON.stringify(payload)}`;
      pending = inFlight?.key === key ? undefined : { key, payload };
      flush();
    };
    function schedule() {
      if (scheduled) return;
      scheduled = true;
      // Occluded WebViews can stop requesting frames while their native region still needs to change.
      queueMicrotask(() => {
        scheduled = false;
        if (active) publish();
      });
    }

    const mutations = new MutationObserver(schedule);
    mutations.observe(surface, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style", "data-desktop-fullscreen", "data-desktop-region"],
    });
    window.addEventListener("resize", schedule);
    surface.addEventListener("scroll", schedule, true);
    refresh.current = () => {
      visibility++;
      schedule();
    };
    return () => {
      active = false;
      refresh.current = undefined;
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      surface.removeEventListener("scroll", schedule, true);
    };
  }, [ref]);
  useLayoutEffect(() => refresh.current?.(), [visible]);
}
