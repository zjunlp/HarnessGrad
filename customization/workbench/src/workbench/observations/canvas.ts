import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";

export type Point = { x: number; y: number };

export function pointerPosition(event: PointerEvent<HTMLCanvasElement>): Point {
  const bounds = event.currentTarget.getBoundingClientRect();
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
}

export function useCanvas(
  draw: (context: CanvasRenderingContext2D, width: number, height: number, dark: boolean) => void,
) {
  const ref = useRef<HTMLCanvasElement>(null);
  const render = useRef(draw);
  render.current = draw;
  const [size, setSize] = useState({ width: 0, height: 0 });

  const paint = () => {
    const canvas = ref.current;
    if (!canvas) return;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(width * ratio);
    const h = Math.round(height * ratio);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    render.current(ctx, width, height, document.documentElement.dataset.theme === "dark");
  };

  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const bounds = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ width, height });
      paint();
    });
    bounds.observe(canvas);
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      bounds.disconnect();
      theme.disconnect();
    };
  }, []);

  useLayoutEffect(paint);
  return { ref, ...size };
}
