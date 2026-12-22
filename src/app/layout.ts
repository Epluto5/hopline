import type { Def, Edge } from "../core/model";
import { affectedBy } from "./journeys";
import { plural } from "./dom";
import type { Folder, ProjectView } from "./state";

export type Point = [x: number, y: number];

export interface Box {
  id: string;
  file: string;
  kind: "focus" | "near" | "far" | "file" | "folder" | "more";
  title: string;
  subtitle?: string;
  /** On the map of what a change affects: the changed file, the affected ones, and the rest. */
  light?: "source" | "lit" | "dim";
  /** For "more" boxes: the column that a click expands. */
  column: number;
  /** Center and size. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Link {
  id: string;
  from: string;
  to: string;
  /** Lines with the same net leave together and branch near their stations. */
  net: string;
  /** The file whose color the line has. */
  file: string;
  /** "main" lines are thick and colored, "quiet" ones thin and gray until traced. */
  style: "main" | "quiet";
  certain: boolean;
  /** Handed over to be called later. */
  handoff?: boolean;
  /** Always shown, even when quiet. */
  lit?: boolean;
  /** Corners of the route, from the caller to the callee. */
  points: Point[];
}

export interface Layout {
  boxes: Box[];
  links: Link[];
  /** Files on the map, most important first. */
  files: string[];
}

export type Measure = (text: string, size: "title" | "subtitle" | "focus") => number;

const NEAR_LIMIT = 10;
const ROW_GAP = 12;
const TRACK = 10;

export const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** Evenly spaced offsets around zero that fit in `room`. */
function slots(count: number, spacing: number, room: number): number[] {
  const step = count > 1 ? Math.min(spacing, room / (count - 1)) : 0;
  return Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) * step);
}

/** Puts spans that would overlap on separate tracks. Returns a track number for each span. */
export function assignTracks(spans: [number, number][], margin = 16): number[] {
  const tracks: [number, number][][] = [];
  const result = new Array<number>(spans.length).fill(0);
  // Short spans first: they hug their stations, and long ones go around them.
  const order = spans.map((_, i) => i).sort((a, b) => spans[a][1] - spans[a][0] - (spans[b][1] - spans[b][0]) || a - b);
  for (const i of order) {
    const [low, high] = spans[i];
    let track = tracks.findIndex((used) => used.every(([a, b]) => high + margin < a || low - margin > b));
    if (track < 0) track = tracks.push([]) - 1;
    tracks[track].push([low, high]);
    result[i] = track;
  }
  return result;
}

/**
 * Moves items in a row as close as possible to where they want to be, without overlap and without changing their order.
 * This is isotonic regression by pooling neighbours that push against each other.
 */
export function settleRow(wanted: number[], widths: number[], gap: number): number[] {
  const offset: number[] = [];
  widths.forEach((w, i) => offset.push(i ? offset[i - 1] + widths[i - 1] / 2 + gap + w / 2 : 0));
  const pools: { sum: number; count: number }[] = [];
  wanted.forEach((want, i) => {
    pools.push({ sum: want - offset[i], count: 1 });
    while (pools.length > 1) {
      const [a, b] = pools.slice(-2);
      if (a.sum / a.count <= b.sum / b.count) break;
      pools.splice(-2, 2, { sum: a.sum + b.sum, count: a.count + b.count });
    }
  });
  return pools.flatMap((p) => new Array<number>(p.count).fill(p.sum / p.count)).map((x, i) => x + offset[i]);
}

interface FocusOptions {
  depth: number;
  expanded: ReadonlySet<number>;
  title: (def: Def) => string;
  measure: Measure;
  /** On a narrow screen, callers go above and callees below, joined by lines along the left edge. */
  narrow: boolean;
}

/** The chosen function in the middle, its callers on one side, and what it calls on the other. */
export function focusLayout(view: ProjectView, id: string, options: FocusOptions): Layout {
  const { expanded, title, measure, narrow } = options;
  const { defs } = view.graph;
  const depth = narrow ? 1 : options.depth;
  const nearLimit = narrow ? 5 : NEAR_LIMIT;
  const columnOf = new Map<string, number>([[id, 0]]);
  const columns = new Map<number, { ids: string[]; hidden: number }>([[0, { ids: [id], hidden: 0 }]]);
  const edges = new Map<string, Edge>();

  for (const direction of [1, -1] as const) {
    let frontier = [id];
    for (let step = 1; step <= depth && frontier.length; step++) {
      const column = step * direction;
      const found = frontier.flatMap((n) => (direction === 1 ? view.callees(n) : view.callers(n)));
      const other = (e: Edge) => (direction === 1 ? e.to : e.from);
      // `found` follows the order of the previous column, which keeps neighbours together.
      const fresh = [...new Set(found.map(other))].filter((n) => !columnOf.has(n));
      const limit = expanded.has(column) ? Infinity : nearLimit;
      const kept = fresh.length > limit + 1 ? fresh.slice(0, limit) : fresh;
      if (step === 1) {
        const file = (n: string) => defs.get(n)!.file;
        const size = (n: string) => kept.filter((k) => file(k) === file(n)).length;
        kept.sort((a, b) => size(b) - size(a) || file(a).localeCompare(file(b)) || defs.get(a)!.startLine - defs.get(b)!.startLine);
      }
      for (const n of kept) columnOf.set(n, column);
      if (kept.length) columns.set(column, { ids: kept, hidden: fresh.length - kept.length });
      for (const e of found) if (columnOf.has(other(e))) edges.set(`${e.from}\n${e.to}`, e);
      frontier = kept;
    }
  }

  const makeBox = (def: Def, column: number): Box => {
    const kind = column === 0 ? "focus" : Math.abs(column) === 1 ? "near" : "far";
    const label = shorten(title(def), kind === "focus" ? 32 : kind === "near" ? 28 : 18);
    const subtitle = shorten(view.labelOf(def.file), kind === "focus" ? 40 : 30);
    const text = Math.max(measure(label, kind === "focus" ? "focus" : "title"), measure(subtitle, "subtitle"));
    return {
      id: def.id, file: def.file, kind, title: label, subtitle, column, x: 0, y: 0,
      w: text + (kind === "focus" ? 56 : 32), h: kind === "focus" ? 74 : 46,
    };
  };
  const byColumn = new Map([...columns].map(([column, { ids, hidden }]) => {
    const boxes = ids.map((n) => makeBox(defs.get(n)!, column));
    if (hidden) {
      const more = `${hidden} more`;
      boxes.push({ id: `more:${column}`, file: "", kind: "more", title: more, column, x: 0, y: 0, w: measure(more, "title") + 32, h: 34 });
    }
    return [column, boxes] as const;
  }));
  const boxes = [...byColumn.values()].flat();
  const boxOf = new Map(boxes.map((b) => [b.id, b]));

  // Files on the map, by how many lines they have next to the chosen function.
  const weight = new Map<string, number>([[defs.get(id)!.file, Infinity]]);
  for (const b of boxes) if (b.file) weight.set(b.file, (weight.get(b.file) ?? 0) + (b.kind === "near" ? 10 : 1));
  const files = [...weight].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([f]) => f);

  const links: Link[] = [];
  const link = (e: Edge, extra: Pick<Link, "net" | "style" | "points">, file: string) =>
    links.push({ id: `${e.from}\n${e.to}`, from: e.from, to: e.to, certain: e.certain, handoff: e.handoff, file, ...extra });

  if (narrow) {
    const rail = 24;
    const gap = 26;
    const focus = byColumn.get(0)![0];
    focus.x = focus.w / 2 - 20;
    for (const direction of [-1, 1] as const) {
      let y = direction * (focus.h / 2 + gap);
      const side = byColumn.get(direction) ?? [];
      for (const b of direction === -1 ? [...side].reverse() : side) {
        b.y = y + (direction * b.h) / 2;
        b.x = rail + b.w / 2;
        y += direction * (b.h + ROW_GAP);
      }
      const groups = new Map<string, Box[]>();
      for (const b of side) if (b.kind !== "more") push(groups, b.file, b);
      // The file furthest from the focus gets the outermost rail, so that lines never cross.
      const ordered = [...groups].sort((a, b) => Math.abs(mean(b[1].map((x) => x.y))) - Math.abs(mean(a[1].map((x) => x.y))));
      const step = Math.min(TRACK, rail / Math.max(1, ordered.length));
      ordered.forEach(([file, group], i) => {
        const x = i * step;
        for (const b of group) {
          const e = edges.get(direction === 1 ? `${id}\n${b.id}` : `${b.id}\n${id}`)!;
          const points: Point[] = [[x, focus.y + (direction * focus.h) / 2], [x, b.y], [b.x - b.w / 2, b.y]];
          link(e, { net: `${direction}\n${file}`, style: "main", points: direction === 1 ? points : points.reverse() }, file);
        }
      });
    }
    return { boxes, links, files };
  }

  for (const [column, column_] of byColumn) {
    let y = 0;
    column_.forEach((b, i) => {
      if (i) y += ROW_GAP + (Math.abs(column) === 1 && b.file !== column_[i - 1].file ? 10 : 0);
      b.y = y + b.h / 2;
      y += b.h;
    });
    for (const b of column_) b.y -= y / 2;
  }

  // Group the lines between neighbouring columns into nets: one per station and file it connects to.
  interface Net { hub: Box; file: string; side: 1 | -1; children: { box: Box; edge: Edge }[]; port: number; track: number }
  const nets = new Map<string, Net>();
  const rest: Edge[] = [];
  for (const e of edges.values()) {
    const [a, b] = [columnOf.get(e.from)!, columnOf.get(e.to)!];
    if (b - a !== 1) {
      rest.push(e);
      continue;
    }
    const side = b > 0 ? 1 : -1;
    const [hub, child] = side === 1 ? [e.from, e.to] : [e.to, e.from];
    const { file } = defs.get(child)!;
    const key = `${hub}\n${file}\n${side}`;
    if (!nets.has(key)) nets.set(key, { hub: boxOf.get(hub)!, file, side, children: [], port: 0, track: 0 });
    nets.get(key)!.children.push({ box: boxOf.get(child)!, edge: e });
  }
  const ports = new Map<string, Net[]>();
  const entries = new Map<Box, Net[]>();
  for (const net of nets.values()) {
    push(ports, `${net.hub.id}\n${net.side}`, net);
    for (const { box } of net.children) push(entries, box, net);
  }
  const middle = (net: Net) => mean(net.children.map((c) => c.box.y));
  for (const group of ports.values()) {
    group.sort((a, b) => middle(a) - middle(b));
    const at = slots(group.length, 12, group[0].hub.h - 26);
    group.forEach((net, i) => (net.port = net.hub.y + at[i]));
  }
  const entryAt = (box: Box, net: Net) => {
    const all = entries.get(box)!.sort((a, b) => a.port - b.port);
    return box.y + slots(all.length, 8, box.h - 20)[all.indexOf(net)];
  };

  for (const side of [1, -1] as const) {
    let edge = byColumn.get(0)![0].w / 2;
    for (let column = side; byColumn.has(column); column += side) {
      const channel = [...nets.values()].filter((n) => n.side === side && n.hub.column === column - side);
      if (column === side) {
        // From one station, lines never cross if the outermost branch turns first.
        const up = channel.filter((n) => middle(n) < n.port).sort((a, b) => a.port - b.port);
        const down = channel.filter((n) => middle(n) >= n.port).sort((a, b) => b.port - a.port);
        for (const group of [up, down]) group.forEach((n, i) => (n.track = i));
      } else {
        const tracks = assignTracks(channel.map((n) => {
          const ys = [n.port, ...n.children.map((c) => c.box.y)];
          return [Math.min(...ys), Math.max(...ys)];
        }), 6);
        channel.forEach((n, i) => (n.track = tracks[i]));
      }
      const width = (column === side ? 72 : 60) + Math.max(0, ...channel.map((n) => n.track)) * TRACK;
      const inside = byColumn.get(column)!;
      for (const b of inside) b.x = side * (edge + width + b.w / 2);
      for (const net of channel) {
        const start = net.hub.x + (side * net.hub.w) / 2;
        const bus = side * (edge + 28 + net.track * TRACK);
        for (const { box, edge: e } of net.children) {
          const end = entryAt(box, net);
          const points: Point[] = [[start, net.port], [bus, net.port], [bus, end], [box.x - (side * box.w) / 2, end]];
          link(e, {
            net: `${net.hub.id}\n${net.file}\n${side}`, style: "main", points: side === 1 ? points : points.reverse(),
          }, net.file);
        }
      }
      edge += width + Math.max(...inside.map((b) => b.w));
    }
  }

  // Calls that go back or stay within a column: drawn quietly, over the top or around the side.
  for (const e of rest) {
    const a = boxOf.get(e.from)!;
    const b = boxOf.get(e.to)!;
    let points: Point[];
    if (a === b) {
      const top = a.y - a.h / 2;
      points = [[a.x + 40, top], [a.x + 40, top - 26], [a.x - 40, top - 26], [a.x - 40, top]];
    } else if (a.column === b.column) {
      const side = a.column < 0 ? -1 : 1;
      const out = side * (Math.max((side * a.x) + a.w / 2, (side * b.x) + b.w / 2) + 18);
      points = [[a.x + (side * a.w) / 2, a.y + 8], [out, a.y + 8], [out, b.y - 8], [b.x + (side * b.w) / 2, b.y - 8]];
    } else {
      const side = b.x > a.x ? 1 : -1;
      const [from, to] = [a.x + (side * a.w) / 2, b.x - (side * b.w) / 2];
      const x = to - side * 16;
      points = [[from, a.y + a.h / 2 - 12], [x, a.y + a.h / 2 - 12], [x, b.y + b.h / 2 - 12], [to, b.y + b.h / 2 - 12]];
    }
    link(e, { net: `quiet\n${e.from}\n${e.to}`, style: "quiet", points }, a.file);
  }
  return { boxes, links, files };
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

interface FilesOptions {
  limit: number;
  width: number;
  measure: Measure;
  /** Light up what a change to these functions could affect. */
  changed?: string[];
  /** Show what is in this folder, instead of all files. */
  folder?: Folder;
  /** What to call the functions that a file holds. */
  unit?: string;
}

/** What a change affects, by file: how many functions, and the links that it travels along. */
function impactByFile(view: ProjectView, ids: string[]) {
  const { defs, edges } = view.graph;
  const affected = affectedBy(ids, view);
  const sources = new Set(ids.map((id) => defs.get(id)!.file));
  const counts = new Map([...sources].map((file) => [file, 0]));
  const reached = (n: string) => ids.includes(n) || affected.has(n);
  for (const n of affected.keys()) {
    const def = defs.get(n)!;
    if (view.shows(def)) counts.set(def.file, (counts.get(def.file) ?? 0) + 1);
  }
  const links = new Set(edges.filter((e) => reached(e.from) && reached(e.to)).map((e) => `${defs.get(e.from)!.file}\n${defs.get(e.to)!.file}`));
  return { sources, counts, links };
}

/** All files, with calls running from the top to the bottom. */
export function overviewLayout(view: ProjectView, { limit, width, measure, changed, folder, unit = "function" }: FilesOptions): Layout & { total: number } {
  const impact = changed ? impactByFile(view, changed) : null;
  const { files, total, links: found } = folder ? view.folderLinks(folder, limit) : view.fileLinks(limit, impact ? [...impact.counts.keys()] : []);
  const HEIGHT = folder ? 46 : 36;
  const calls = [...found.values()];
  const order = new Map(forwardOrder(files, calls).map((f, i) => [f, i]));
  // A call that closes a cycle runs upward. For placing files, only who is above whom matters.
  const pairs = calls.map((l) => (order.get(l.from)! < order.get(l.to)! ? { top: l.from, bottom: l.to, call: l } : { top: l.to, bottom: l.from, call: l }));
  const strong = impact ? new Set(calls.filter((l) => impact.links.has(`${l.from}\n${l.to}`))) : new Set([...calls].sort((a, b) => b.calls - a.calls).slice(0, Math.ceil(files.length * 1.5)));

  const layer = new Map<string, number>();
  for (const file of order.keys()) {
    layer.set(file, Math.max(0, ...pairs.filter((l) => l.bottom === file).map((l) => layer.get(l.top)! + 1)));
  }
  // Pull files down to just above the first one they connect to, so lines stay short.
  for (const file of [...order.keys()].reverse()) {
    const below = pairs.filter((l) => l.top === file).map((l) => layer.get(l.bottom)! - 1);
    if (below.length) layer.set(file, Math.max(layer.get(file)!, Math.min(...below)));
  }

  // What has no links goes below the rest, where it isn't in the way.
  const linked = new Set(pairs.flatMap((l) => [l.top, l.bottom]));
  const deepest = Math.max(0, ...[...linked].map((f) => layer.get(f)!));
  for (const file of files) if (!linked.has(file)) layer.set(file, deepest + 1);

  const boxes = new Map(files.map((file): [string, Box] => {
    const count = impact?.counts.get(file);
    const inner = folder?.folders.find((f) => f.path === file);
    if (folder) {
      const title = shorten(inner ? file.slice(folder.path.length, -1) : file.slice(folder.path.length), 30);
      const subtitle = inner ? plural(inner.size, "file") : plural(view.defsIn(file).length, unit);
      const w = Math.max(measure(title, "title"), measure(subtitle, "subtitle")) + (inner ? 58 : 32);
      return [file, { id: file, file, kind: inner ? "folder" : "file", title, subtitle, column: 0, x: 0, y: 0, w, h: HEIGHT }];
    }
    const title = `${shorten(view.labelOf(file), 30)}${count ? ` · ${count}` : ""}`;
    const light = !impact ? undefined : impact.sources.has(file) ? "source" : count ? "lit" : "dim";
    return [file, { light, id: file, file, kind: "file", title, column: 0, x: 0, y: 0, w: measure(title, "title") + 32, h: HEIGHT }];
  }));
  const layers: Box[][] = [];
  for (const [file, b] of boxes) (layers[layer.get(file)!] ??= []).push(b);
  // A layer that is too wide for the screen becomes several rows.
  const rows = layers.filter(Boolean).flatMap((all) => {
    const parts: Box[][] = [[]];
    let used = 0;
    for (const b of all) {
      if (used && used + b.w > width) {
        parts.push([]);
        used = 0;
      }
      parts[parts.length - 1].push(b);
      used += b.w + 24;
    }
    return parts;
  });
  rows.forEach((row, i) => row.forEach((b) => (b.column = i)));

  // One net per calling file, for its strong and its weak links. Where a net passes a row without stopping,
  // it reserves a narrow slot, so lines run between stations and never behind them.
  interface Spot { x: number; w: number; near: Spot[]; box?: Box }
  interface Net { file: string; style: Link["style"]; top: Box; ends: { box: Box; call: (typeof calls)[number]; up: boolean }[]; slots: Map<number, Spot> }
  const nets = new Map<string, Net>();
  for (const { top, bottom, call } of pairs) {
    const up = call.from === bottom;
    const style = strong.has(call) && !up ? "main" : "quiet";
    const key = up ? `up\n${call.from}\n${call.to}` : `${call.from}\n${style}`;
    if (!nets.has(key)) nets.set(key, { file: call.from, style, top: boxes.get(top)!, ends: [], slots: new Map() });
    nets.get(key)!.ends.push({ box: boxes.get(bottom)!, call, up });
  }
  const spots: Spot[][] = rows.map((row) => row.map((box) => ({ x: 0, w: box.w + 16, near: [], box })));
  const spotOf = new Map(spots.flat().map((s) => [s.box!, s]));
  const join = (a: Spot, b: Spot) => {
    a.near.push(b);
    b.near.push(a);
  };
  for (const net of nets.values()) {
    const last = Math.max(...net.ends.map((e) => e.box.column));
    let above = spotOf.get(net.top)!;
    for (let r = net.top.column + 1; r <= last; r++) {
      for (const end of net.ends) if (end.box.column === r) join(above, spotOf.get(end.box)!);
      if (r === last) break;
      const slot: Spot = { x: 0, w: net.style === "main" ? 20 : 3, near: [] };
      join(above, slot);
      net.slots.set(r, slot);
      spots[r].push(slot);
      above = slot;
    }
  }
  for (const row of spots) settleRow(row.map(() => 0), row.map((s) => s.w), 0).forEach((x, i) => (row[i].x = x));
  for (let sweep = 0; sweep < 24; sweep++) {
    for (const row of sweep % 2 ? [...spots].reverse() : spots) {
      const wanted = new Map(row.map((s) => [s, s.near.length ? mean(s.near.map((n) => n.x)) : s.x]));
      if (sweep < 16) row.sort((a, b) => wanted.get(a)! - wanted.get(b)!);
      settleRow(row.map((s) => wanted.get(s)!), row.map((s) => s.w), 0).forEach((x, i) => (row[i].x = x));
    }
  }
  for (const [box, spot] of spotOf) box.x = spot.x;

  // Where each net touches each station.
  const out = new Map<Box, Net[]>();
  const into = new Map<Box, Net[]>();
  for (const net of nets.values()) {
    push(out, net.top, net);
    for (const { box } of net.ends) push(into, box, net);
  }
  const reach = (net: Net) => mean([...net.ends.map((e) => e.box.x)]);
  const portOf = (map: Map<Box, Net[]>, box: Box, net: Net, at: (n: Net) => number) => {
    const all = [...map.get(box)!].sort((a, b) => at(a) - at(b));
    return box.x + slots(all.length, 9, box.w - 34)[all.indexOf(net)];
  };
  const leave = (net: Net) => portOf(out, net.top, net, reach);
  const arrive = (box: Box, net: Net) => portOf(into, box, net, (n) => n.slots.get(box.column - 1)?.x ?? n.top.x);

  // Straighten small wobbles, where the row has room for it.
  const straighten = (spot: Spot, row: Spot[], x: number) => {
    const free = row.every((s) => s === spot || Math.abs(s.x - x) >= (s.w + spot.w) / 2 - 6);
    if (Math.abs(spot.x - x) < 24 && free) spot.x = x;
  };
  for (const net of nets.values()) {
    const passed = [...net.slots];
    let x = leave(net);
    for (const [r, slot] of passed) {
      straighten(slot, spots[r], x);
      x = slot.x;
    }
    if (net.ends.length !== 1) continue;
    x = arrive(net.ends[0].box, net);
    for (const [r, slot] of passed.reverse()) {
      straighten(slot, spots[r], x);
      x = slot.x;
    }
  }

  // Sideways moves between two rows get their own height, so parallel lines stay apart.
  const heights = new Map<Net, Map<number, number>>();
  let y = 0;
  rows.forEach((row, r) => {
    for (const b of row) b.y = y;
    const passing = [...nets.values()].filter((n) => n.top.column <= r && Math.max(...n.ends.map((e) => e.box.column)) > r);
    const spans = passing.map((n): [number, number] => {
      const xs = [n.slots.get(r)?.x ?? leave(n), ...n.ends.filter((e) => e.box.column === r + 1).map((e) => arrive(e.box, n))];
      const next = n.slots.get(r + 1);
      if (next) xs.push(next.x);
      return [Math.min(...xs), Math.max(...xs)];
    });
    const isMain = passing.map((n) => n.style === "main");
    const tracks = assignTracks(spans.filter((_, i) => isMain[i]));
    const count = Math.max(1, ...tracks.map((t) => t + 1));
    let main = 0;
    let quiet = 0;
    passing.forEach((n, i) => {
      if (!heights.has(n)) heights.set(n, new Map());
      // Quiet lines show one file at a time, so they can share the space between the main ones.
      const track = isMain[i] ? tracks[main++] : (quiet++ % count) + 0.5;
      heights.get(n)!.set(r, y + HEIGHT / 2 + 20 + track * TRACK);
    });
    y += HEIGHT + 38 + count * TRACK;
  });

  const links: Link[] = [];
  for (const [key, net] of nets) {
    for (const { box, call, up } of net.ends) {
      let x = leave(net);
      const points: Point[] = [[x, net.top.y + HEIGHT / 2]];
      for (let r = net.top.column; r < box.column; r++) {
        const height = heights.get(net)!.get(r)!;
        const next = r + 1 === box.column ? arrive(box, net) : net.slots.get(r + 1)!.x;
        if (Math.abs(next - x) > 0.5) points.push([x, height], [next, height]);
        x = next;
      }
      points.push([x, box.y - HEIGHT / 2]);
      links.push({
        id: `${call.from}\n${call.to}`, from: call.from, to: call.to, net: key, file: net.file, style: net.style, certain: true, lit: !!impact && strong.has(call),
        points: up ? points.reverse() : points,
      });
    }
  }
  // Lines take the caller's color, so colors go to the files with the most calls drawn.
  const drawn = (file: string) => calls.filter((l) => l.from === file && strong.has(l)).reduce((sum, l) => sum + l.calls, 0);
  const important = [...files].sort((a, b) => drawn(b) - drawn(a));
  return { boxes: [...boxes.values()], links, files: important, total };
}

interface RouteOptions {
  width: number;
  title: (def: Def) => string;
  measure: Measure;
  narrow: boolean;
}

/** One line from stop to stop. It turns back at the edge, as a road down a hill does. */
export function routeLayout(view: ProjectView, route: Edge[], { width, title, measure, narrow }: RouteOptions): Layout {
  const ids = [route[0].from, ...route.map((e) => e.to)];
  const boxes = ids.map((id, i): Box => {
    const def = view.graph.defs.get(id)!;
    const isEnd = i === 0 || i === ids.length - 1;
    const label = shorten(title(def), 28);
    const subtitle = shorten(view.labelOf(def.file), 30);
    return {
      id, file: def.file, kind: isEnd ? "focus" : "near", title: label, subtitle, column: 0, x: 0, y: 0,
      w: Math.max(measure(label, isEnd ? "focus" : "title"), measure(subtitle, "subtitle")) + (isEnd ? 56 : 32), h: isEnd ? 74 : 46,
    };
  });
  const GAP = 72;
  const ROW = narrow ? 100 : 130;
  const rowOf: number[] = [];
  let side = 1;
  let row = 0;
  // The edge that the next station starts from, in the direction of travel.
  let edge = 0;
  let used = 0;
  boxes.forEach((b, i) => {
    if (i && (narrow || used + GAP + b.w > width)) {
      row++;
      side = -side;
      used = 0; // The new row starts below the end of the last one.
    } else if (i) {
      edge += side * GAP;
      used += GAP;
    }
    b.x = narrow ? 0 : edge + (side * b.w) / 2;
    b.y = row * ROW;
    edge += side * b.w;
    used += b.w;
    rowOf.push(row);
  });
  const links = route.map((e, i): Link => {
    const [a, b] = [boxes[i], boxes[i + 1]];
    const direction = rowOf[i] % 2 ? -1 : 1;
    let points: Point[];
    if (narrow) points = [[0, a.y + a.h / 2], [0, b.y - b.h / 2]];
    else if (rowOf[i] === rowOf[i + 1]) points = [[a.x + (direction * a.w) / 2, a.y], [b.x - (direction * b.w) / 2, b.y]];
    else {
      const out = a.x + direction * (a.w / 2 + 36);
      points = [[a.x + (direction * a.w) / 2, a.y], [out, a.y], [out, b.y], [b.x + (direction * b.w) / 2, b.y]];
    }
    return {
      id: `${e.from}\n${e.to}`, from: e.from, to: e.to, net: `${i}`, file: b.file, style: "main", certain: e.certain, handoff: e.handoff, points,
    };
  });
  return { boxes, links, files: [...new Set(boxes.map((b) => b.file))] };
}

/** An SVG path through `points`, with rounded corners. */
export function roundedPath(points: Point[], radius: number): string {
  let d = `M${points[0]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
    const before = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const after = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const r = Math.min(radius, before / 2, after / 2);
    if (r < 0.5) {
      d += `L${b}`;
      continue;
    }
    const toward = (p: Point, length: number): Point => [b[0] + ((p[0] - b[0]) / length) * r, b[1] + ((p[1] - b[1]) / length) * r];
    d += `L${toward(a, before)}Q${b} ${toward(c, after)}`;
  }
  return `${d}L${points[points.length - 1]}`;
}
