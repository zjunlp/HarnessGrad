const isPoint = (value) =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((n) => Number.isFinite(n) && Math.abs(n) <= 1e9);
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const isRadius = (value) => Number.isFinite(value) && value > 0 && value <= 1e9;

export function objectHandle(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{1,16}$/i.test(value))
    throw new Error("对象 handle 无效。请先读取图纸并确认目标对象。");
  return value.toUpperCase();
}

async function readCircle(editor, handle) {
  const result = await editor.execute("properties", { handle });
  const object = result.objects?.[0];
  if (object?.type !== "Circle") throw new Error("当前图纸中找不到这个圆。");
  const { center, radius } = object.geometry ?? {};
  const point = [center?.x, center?.y];
  if (!isPoint(point) || !isRadius(radius)) throw new Error("读取圆的几何失败。");
  return { handle: object.handle, layer: object.layer, center: point, radius };
}

export async function prepareCircleEdit(editor, { handle, radius, center }) {
  const before = await readCircle(editor, objectHandle(handle));
  if ((radius !== undefined && !isRadius(radius)) || (center !== undefined && !isPoint(center)))
    throw new Error("圆心或半径无效。");
  const after = { center: center ?? before.center, radius: radius ?? before.radius };
  if (before.radius === after.radius && samePoint(before.center, after.center))
    throw new Error("这个圆已经是请求的尺寸和位置。");
  return { before, after };
}

export async function applyCircleEdit(editor, edit, baseline, getDrawing, beforeWrite) {
  if (!sameDrawing(baseline, await getDrawing()))
    throw new Error("图纸、空间或图层已变化，请重新生成方案。");
  const { before, after } = edit;
  const current = await readCircle(editor, before.handle);
  if (
    current.radius !== before.radius ||
    !samePoint(current.center, before.center) ||
    current.layer !== before.layer
  )
    throw new Error("原圆已变化，请重新读取对象。");
  beforeWrite();
  const result = await editor.execute("properties.set", {
    handle: before.handle,
    ...(before.radius !== after.radius && { radius: after.radius }),
    ...(!samePoint(before.center, after.center) && { center: after.center }),
  });
  if (result?.changed !== 1) throw new Error(result?.message || "CADCraft 未能修改这个圆。");
  const updated = await readCircle(editor, before.handle);
  if (updated.radius !== after.radius || !samePoint(updated.center, after.center))
    throw new Error("CADCraft 返回的尺寸与预览不一致，请检查当前图纸。");
  return { before, after: updated };
}

export function parsePlan(value, request) {
  if (
    !value ||
    typeof value !== "object" ||
    (request !== undefined && value.request !== request) ||
    typeof value.summary !== "string" ||
    !value.summary.trim() ||
    value.summary.length > 240 ||
    !Array.isArray(value.operations) ||
    value.operations.length < 1 ||
    value.operations.length > 24
  ) {
    throw new Error("绘图方案无效或不属于当前请求。");
  }
  const operations = value.operations.map((operation) => {
    const { kind, points, center, radius } = operation || {};
    if (kind === "circle" && isPoint(center) && isRadius(radius)) {
      return { kind, center, radius };
    }
    if (kind === "line" || kind === "rectangle" || kind === "polyline") {
      const max = kind === "polyline" ? 24 : 2;
      if (
        Array.isArray(points) &&
        points.length >= 2 &&
        points.length <= max &&
        points.every(isPoint) &&
        points.every((point, index) => index === 0 || !samePoint(points[index - 1], point)) &&
        (kind !== "rectangle" || (points[0][0] !== points[1][0] && points[0][1] !== points[1][1]))
      ) {
        if (kind === "polyline") return { kind, points, closed: operation.closed === true };
        return { kind, points };
      }
    }
    throw new Error("方案含不支持的操作或无效的几何参数。");
  });
  return { summary: value.summary.trim(), operations };
}

export function toCommand(operation) {
  switch (operation.kind) {
    case "line":
      return ["line", { points: operation.points }];
    case "rectangle":
      return ["rectang", { p1: operation.points[0], p2: operation.points[1] }];
    case "circle":
      return ["circle", { center: operation.center, radius: operation.radius }];
    case "polyline":
      return ["pline", { vertices: operation.points, closed: operation.closed }];
  }
  throw new Error("不支持的绘图操作");
}

const pointText = (point) => point.map((value) => Number(value.toPrecision(7))).join(", ");

export function describeOperation(operation) {
  if (operation.kind === "circle")
    return `圆 · 圆心 (${pointText(operation.center)}) · 半径 ${operation.radius}`;
  if (operation.kind === "polyline")
    return `${operation.closed ? "闭合" : ""}多段线 · ${operation.points.length} 个顶点`;
  const [start, end] = operation.points;
  return `${operation.kind === "line" ? "直线" : "矩形"} · (${pointText(start)}) → (${pointText(end)})`;
}

export function sameDrawing(a, b) {
  return Boolean(
    a &&
    b &&
    a.index === b.index &&
    a.title === b.title &&
    a.path === b.path &&
    a.revision === b.revision &&
    a.space === b.space &&
    a.layer === b.layer,
  );
}

export async function applyPlan(editor, plan, baseline, getDrawing, beforeWrite, onResult) {
  if (!sameDrawing(baseline, await getDrawing()))
    throw new Error("图纸、空间或图层已变化，请重新生成方案。");
  const { value } = await editor.execute("getvar", { name: "UNDOCTL" });
  if ((value & 1) !== 1 || (value & (2 | 8)) !== 0)
    throw new Error("请结束当前 UNDO 组，并启用完整撤销后再应用方案。");
  beforeWrite?.();
  await editor.execute("undo", { mode: "begin" });
  let applied = 0;
  try {
    for (const operation of plan.operations) {
      const result = await editor.execute(...toCommand(operation));
      applied++;
      onResult?.(result);
    }
  } catch (error) {
    try {
      await editor.execute("undo", { mode: "end" });
      if (applied) await editor.execute("undo", { count: 1 });
    } catch {
      throw new Error("绘图中断且未能确认回滚，请检查当前图纸的撤销历史。");
    }
    throw error;
  }
  await editor.execute("undo", { mode: "end" });
  return applied;
}

export function drawPreview(canvas, plan) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  ctx.scale(ratio, ratio);
  const previous = plan.circleEdit && { kind: "circle", ...plan.circleEdit.before };
  const operations = previous ? [previous, ...plan.operations] : plan.operations;
  const points = operations.flatMap(({ kind, points, center, radius }) =>
    kind === "circle"
      ? [
          [center[0] - radius, center[1] - radius],
          [center[0] + radius, center[1] + radius],
        ]
      : points,
  );
  const minX = Math.min(...points.map(([x]) => x));
  const maxX = Math.max(...points.map(([x]) => x));
  const minY = Math.min(...points.map(([, y]) => y));
  const maxY = Math.max(...points.map(([, y]) => y));
  const padding = 16;
  const scale = Math.min(
    (width - 2 * padding) / Math.max(maxX - minX, Number.EPSILON),
    (height - 2 * padding) / Math.max(maxY - minY, Number.EPSILON),
  );
  const x = (value) => width / 2 + (value - (minX + maxX) / 2) * scale;
  const y = (value) => height / 2 - (value - (minY + maxY) / 2) * scale;
  ctx.strokeStyle = getComputedStyle(canvas).color;
  ctx.lineWidth = 1.8;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const operation of operations) {
    ctx.setLineDash(operation === previous ? [5, 4] : []);
    ctx.globalAlpha = operation === previous ? 0.55 : 1;
    ctx.beginPath();
    if (operation.kind === "circle") {
      ctx.arc(
        x(operation.center[0]),
        y(operation.center[1]),
        operation.radius * scale,
        0,
        2 * Math.PI,
      );
    } else if (operation.kind === "rectangle") {
      const [a, b] = operation.points;
      ctx.rect(x(a[0]), y(a[1]), x(b[0]) - x(a[0]), y(b[1]) - y(a[1]));
    } else {
      operation.points.forEach(([px, py], index) =>
        index ? ctx.lineTo(x(px), y(py)) : ctx.moveTo(x(px), y(py)),
      );
      if (operation.closed) ctx.closePath();
    }
    ctx.stroke();
  }
}
