import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

export const minWorkbenchWidth = 320;

const dimensions = {
  left: {
    storageKey: "codex-web:sidebar-width",
    defaultWidth: 272,
    minWidth: 240,
    ceiling: 480,
    direction: 1,
  },
  right: {
    storageKey: "codex-web:workbench-width",
    defaultWidth: 460,
    minWidth: minWorkbenchWidth,
    ceiling: Infinity,
    direction: -1,
  },
};

export function useSidebarResize(
  side: "left" | "right" = "left",
  reserved = 420,
  expanded = false,
  onResize?: () => void,
) {
  const { storageKey, defaultWidth, minWidth, ceiling, direction } = dimensions[side];
  const [savedWidth, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(saved) && saved >= minWidth) return Math.min(ceiling, saved);
    } catch {
      // Resizing still works when browser storage is unavailable.
    }
    return defaultWidth;
  });
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; width: number; moved: boolean } | null>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const limit = Math.max(minWidth, Math.min(ceiling, viewport - reserved));
  const width = expanded ? limit : Math.min(savedWidth, limit);
  const clamp = (value: number) => Math.max(minWidth, Math.min(limit, value));
  const resizeTo = (value: number) => {
    onResize?.();
    setWidth(clamp(value));
  };

  useEffect(() => {
    const resize = () => {
      setViewport(window.innerWidth);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  useEffect(() => {
    if (resizing) return;
    try {
      localStorage.setItem(storageKey, String(savedWidth));
    } catch {
      // Keep the current width even if it cannot be saved.
    }
  }, [savedWidth, resizing, storageKey]);

  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setResizing(false);
  };

  return {
    width,
    resizing,
    handleProps: {
      role: "separator",
      tabIndex: 0,
      "aria-label": side === "right" ? "Resize workbench" : "Resize sidebar",
      "aria-orientation": "vertical" as const,
      "aria-valuemin": minWidth,
      "aria-valuemax": limit,
      "aria-valuenow": width,
      title: "Drag to resize · Double-click to reset",
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, x: event.clientX, width, moved: false };
        setResizing(true);
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        const start = drag.current;
        if (start?.pointerId !== event.pointerId || (!start.moved && event.clientX === start.x))
          return;
        start.moved = true;
        resizeTo(start.width + (event.clientX - start.x) * direction);
      },
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onDoubleClick: () => resizeTo(defaultWidth),
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        const step = event.shiftKey ? 40 : 10;
        const next =
          event.key === "ArrowLeft"
            ? width - step * direction
            : event.key === "ArrowRight"
              ? width + step * direction
              : event.key === "Home"
                ? minWidth
                : event.key === "End"
                  ? limit
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        resizeTo(next);
      },
    },
  };
}
