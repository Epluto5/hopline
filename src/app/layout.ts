import type { Def, Edge } from "../core/model";
import { basename } from "./dom";
import type { ProjectView } from "./state";

export interface Box {
  id: string;
  file: string;
  kind: "focus" | "near" | "far" | "file" | "more";
  title: string;
  subtitle?: string;
  /** For "more" boxes: the column that a click expands. */
  column: number;
  /** Center and size. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One end of a link: which side of the box it leaves from, and how far along that side. */
export interface Port {
  side: 1 | -1;
  offset: number;
}

export interface Link {
  id: string;
  from: string;
  to: string;
  width: number;
  certain: boolean;
  title: string;
  start: Port;
  end: Port;
}

export interface Layout {
  /** "x" when calls run left to right, "y" when they run top to bottom. */
  axis: "x" | "y";
  boxes: Box[];
  links: Link[];
}

export type Measure = (text: string, size: "title" | "subtitle" | "focus") => number;

const COLUMN_LIMIT = 10;
const COLUMN_GAP = 125;
const ROW_GAP = 16;
const LINE = 7;
/** Room for the colored bullet, plus padding. */
const BULLET_SPACE = 58;

const shorten = (text: string, max = 28) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Spreads the links that share a side of a box, in the order of where they lead, so they don't cross. */
function assignPorts(boxes: Box[], links: Link[], axis: "x" | "y") {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const cross = axis === "x" ? "y" : "x";
  const groups = new Map<string, { port: Port; at: number; width: number }[]>();
  const add = (box: string, port: Port, other: string, width: number) => {
    const key = `${box}\n${port.side}`;
    groups.set(key, [...(groups.get(key) ?? []), { port, at: byId.get(other)![cross], width }]);
  };
  for (const link of links) {
    if (link.from === link.to) continue;
    add(link.from, link.start, link.to, link.width);
    add(link.to, link.end, link.from, link.width);
  }
  for (const [key, ports] of groups) {
    const box = byId.get(key.slice(0, key.lastIndexOf("\n")))!;
    const room = (axis === "x" ? box.h : box.w) - 22;
    const wanted = ports.reduce((sum, p) => sum + p.width + 2, 0);
    const scale = Math.min(1, room / wanted);
    ports.sort((a, b) => a.at - b.at);
    let at = (-wanted * scale) / 2;
    for (const p of ports) {
      p.port.offset = at + ((p.width + 2) * scale) / 2;
      at += (p.width + 2) * scale;
    }
  }
}

function sides(from: number, to: number): { start: Port; end: Port } {
  if (to > from) return { start: { side: 1, offset: 0 }, end: { side: -1, offset: 0 } };
  if (to < from) return { start: { side: -1, offset: 0 }, end: { side: 1, offset: 0 } };
  const side = from < 0 ? -1 : 1;
  return { start: { side, offset: 0 }, end: { side, offset: 0 } };
}

/** The chosen function in the middle, its callers to the left, and what it calls to the right. */
export function focusLayout(view: ProjectView, id: string, depth: number, expanded: ReadonlySet<number>, measure: Measure): Layout {
  const { defs } = view.graph;
  const columnOf = new Map<string, number>([[id, 0]]);
  const columns = new Map<number, { ids: string[]; hidden: number }>([[0, { ids: [id], hidden: 0 }]]);
  const edges = new Map<string, Edge>();

  const grow = (direction: 1 | -1) => {
    let frontier = [id];
    for (let step = 1; step <= depth && frontier.length; step++) {
      const column = step * direction;
      const found = frontier.flatMap((n) => (direction === 1 ? view.callees(n) : view.callers(n)));
      const other = (e: Edge) => (direction === 1 ? e.to : e.from);
      // `found` follows the order of the previous column, which keeps neighbours together.
      const fresh = [...new Set(found.map(other))].filter((n) => !columnOf.has(n));
      const limit = expanded.has(column) ? Infinity : COLUMN_LIMIT;
      const kept = fresh.length > limit + 1 ? fresh.slice(0, limit) : fresh;
      if (step === 1) kept.sort((a, b) => a.localeCompare(b));
      for (const n of kept) columnOf.set(n, column);
      if (kept.length) columns.set(column, { ids: kept, hidden: fresh.length - kept.length });
      for (const e of found) if (columnOf.has(other(e))) edges.set(`${e.from}\n${e.to}`, e);
      frontier = kept;
    }
  };
  grow(1);
  grow(-1);

  const touching = [...edges.values()].filter((e) => e.from !== e.to && (e.from === id || e.to === id));
  const busiest = Math.max(touching.filter((e) => e.to === id).length, touching.filter((e) => e.from === id).length);

  const box = (def: Def, column: number): Box => {
    const focus = column === 0;
    const title = shorten(def.kind === "module" ? def.name : def.qualname, focus ? 34 : 28);
    const subtitle = def.kind === "module" ? "top-level code" : shorten(basename(def.file));
    const text = Math.max(measure(title, focus ? "focus" : "title"), measure(subtitle, "subtitle"));
    return {
      id: def.id, file: def.file, title, subtitle, column, x: 0, y: 0,
      kind: focus ? "focus" : Math.abs(column) === 1 ? "near" : "far",
      w: text + (focus ? 86 : BULLET_SPACE), h: focus ? Math.max(72, busiest * (LINE + 2) + 28) : 46,
    };
  };

  const byColumn = new Map([...columns].map(([column, { ids, hidden }]) => {
    const boxes = ids.map((n) => box(defs.get(n)!, column));
    if (hidden) {
      const title = `${hidden} more`;
      boxes.push({ id: `more:${column}`, file: "", kind: "more", title, column, x: 0, y: 0, w: measure(title, "title") + 32, h: 34 });
    }
    return [column, boxes] as const;
  }));
  const widest = (column: number) => Math.max(...byColumn.get(column)!.map((b) => b.w));
  for (const direction of [1, -1]) {
    let edge = widest(0) / 2;
    for (let column = direction; byColumn.has(column); column += direction) {
      const boxes = byColumn.get(column)!;
      let y = -(boxes.reduce((sum, b) => sum + b.h + ROW_GAP, -ROW_GAP)) / 2;
      for (const b of boxes) {
        // Boxes in a column line up on the side that faces the chosen function.
        b.x = direction * (edge + COLUMN_GAP + b.w / 2);
        b.y = y + b.h / 2;
        y += b.h + ROW_GAP;
      }
      edge += COLUMN_GAP + widest(column);
    }
  }

  const boxes = [...byColumn.values()].flat();
  const links = [...edges].map(([key, e]): Link => ({
    id: key, from: e.from, to: e.to, certain: e.certain,
    width: e.from === id || e.to === id ? LINE : 4,
    title: `${defs.get(e.from)!.name} calls ${defs.get(e.to)!.name}${e.certain ? "" : " (likely)"}`,
    ...sides(columnOf.get(e.from)!, columnOf.get(e.to)!),
  }));
  assignPorts(boxes, links, "x");
  return { axis: "x", boxes, links };
}

/** File names, with as many folders as it takes to tell them apart. */
export function uniqueLabels(files: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const file of files) {
    const parts = file.split("/");
    // `index.ts` and `__init__.py` say nothing without their folder.
    let take = /^(index|__init__)\./.test(basename(file)) ? 2 : 1;
    const tail = (path: string) => path.split("/").slice(-take).join("/");
    while (take < parts.length && files.some((f) => f !== file && tail(f) === tail(file))) take++;
    labels.set(file, tail(file));
  }
  return labels;
}

/**
 * Orders items so that most links point forward, even when there are cycles.
 * This is the greedy heuristic of Eades, Lin and Smyth: peel off sinks and sources, then the best remaining item.
 */
export function forwardOrder(items: string[], links: { from: string; to: string }[]): string[] {
  const left = new Set(items);
  const head: string[] = [];
  const tail: string[] = [];
  const degree = (n: string, end: "from" | "to") => {
    const other = end === "from" ? "to" : "from";
    return links.filter((l) => l[end] === n && l[other] !== n && left.has(l[other])).length;
  };
  while (left.size) {
    const all = [...left];
    const sink = all.find((n) => !degree(n, "from"));
    const next = sink ?? all.find((n) => !degree(n, "to"))
      ?? all.reduce((best, n) => (degree(n, "from") - degree(n, "to") > degree(best, "from") - degree(best, "to") ? n : best));
    if (sink) tail.unshift(next);
    else head.push(next);
    left.delete(next);
  }
  return [...head, ...tail];
}

/** All files, with calls running from the top to the bottom. */
export function overviewLayout(view: ProjectView, limit: number, width: number, measure: Measure): Layout & { total: number } {
  const { files, total, links: found } = view.fileLinks(limit);
  const calls = [...found.values()];
  const label = uniqueLabels(files);
  const order = new Map(forwardOrder(files, calls).map((f, i) => [f, i]));
  const forward = calls.filter((l) => order.get(l.from)! < order.get(l.to)!);

  const layer = new Map<string, number>();
  for (const file of order.keys()) {
    layer.set(file, Math.max(0, ...forward.filter((l) => l.to === file).map((l) => layer.get(l.from)! + 1)));
  }
  // Pull callers down to just above the first file they call, so links stay short.
  for (const file of [...order.keys()].reverse()) {
    const below = forward.filter((l) => l.from === file).map((l) => layer.get(l.to)! - 1);
    if (below.length) layer.set(file, Math.max(layer.get(file)!, Math.min(...below)));
  }

  const boxes = new Map(files.map((file): [string, Box] => {
    const title = shorten(label.get(file)!, 30);
    return [file, { id: file, file, kind: "file", title, column: layer.get(file)!, x: 0, y: 0, w: measure(title, "title") + 50, h: 36 }];
  }));
  let rows: Box[][] = [];
  for (const b of boxes.values()) (rows[b.column] ??= []).push(b);
  rows = rows.filter(Boolean);

  const spread = (row: Box[]) => {
    const gap = 30;
    let x = -(row.reduce((sum, b) => sum + b.w + gap, -gap)) / 2;
    for (const b of row) {
      b.x = x + b.w / 2;
      x += b.w + gap;
    }
  };
  const pull = new Map(files.map((f) => [f, calls.flatMap((l) => (l.from === f ? [l.to] : l.to === f ? [l.from] : []))]));
  const settle = () => {
    for (let sweep = 0; sweep < 12; sweep++) {
      for (const row of sweep % 2 ? [...rows].reverse() : rows) {
        const mean = (b: Box) => {
          const near = pull.get(b.id)!;
          return near.length ? near.reduce((sum, n) => sum + boxes.get(n)!.x, 0) / near.length : b.x;
        };
        const at = new Map(row.map((b) => [b, mean(b)]));
        row.sort((a, b) => at.get(a)! - at.get(b)!);
        spread(row);
      }
    }
  };
  rows.forEach(spread);
  settle();
  // A row that is too wide for the screen becomes several.
  rows = rows.flatMap((row) => {
    const parts = Math.ceil(row.reduce((sum, b) => sum + b.w + 30, 0) / width);
    return Array.from({ length: parts }, (_, i) => row.filter((_, j) => j % parts === i));
  });
  rows.forEach(spread);
  settle();
  rows.forEach((row, i) => row.forEach((b) => {
    b.column = i + 1;
    b.y = i * 104;
  }));

  const links = calls.map((l): Link => ({
    id: `${l.from}\n${l.to}`, from: l.from, to: l.to, certain: true,
    width: Math.min(9, 2.5 + Math.log2(l.calls) * 1.4),
    title: `${basename(l.from)} calls ${basename(l.to)}: ${l.calls === 1 ? "1 place" : `${l.calls} places`}`,
    ...sides(boxes.get(l.from)!.column, boxes.get(l.to)!.column),
  }));
  assignPorts([...boxes.values()], links, "y");
  return { axis: "y", boxes: [...boxes.values()], links, total };
}
