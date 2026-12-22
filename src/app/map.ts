import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import type { Def, Edge } from "../core/model";
import { basename } from "./dom";
import type { ProjectView } from "./state";

const COLUMN_GAP = 110;
const ROW_HEIGHT = 58;
const COLUMN_LIMIT = 12;
const MAX_OVERVIEW_FILES = 60;
const FONT = '12px ui-monospace, "SF Mono", Menlo, Consolas, monospace';

const measure = document.createElement("canvas").getContext("2d")!;

function labelWidth(label: string): number {
  measure.font = FONT;
  return Math.max(...label.split("\n").map((line) => measure.measureText(line).width)) + 24;
}

const shorten = (text: string, max = 32) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** File names, with as many folders as it takes to tell them apart. */
function uniqueLabels(files: string[]): Map<string, string> {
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

interface Column {
  ids: string[];
  hidden: number;
}

/** Callers fan out to the left of the chosen function, and the functions it calls to the right. */
export class CallMap {
  private readonly cy: Core;
  private readonly expanded = new Set<number>();
  private current: { view: ProjectView; id: string; depth: number } | null = null;

  constructor(container: HTMLElement, onSelect: (id: string) => void) {
    this.cy = cytoscape({ container, minZoom: 0.15, maxZoom: 2, autoungrabify: false, boxSelectionEnabled: false });
    this.cy.on("tap", "node", (event) => {
      const column = event.target.data("more") as number | undefined;
      if (column !== undefined && this.current) {
        this.expanded.add(column);
        this.drawFocus();
      } else onSelect(event.target.id());
    });
    this.cy.on("mouseover", "node", () => (container.style.cursor = "pointer"));
    this.cy.on("mouseout", "node", () => (container.style.cursor = ""));
    new ResizeObserver(() => {
      this.cy.resize();
      this.frame();
    }).observe(container);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.applyStyle());
    this.applyStyle();
  }

  showFocus(view: ProjectView, id: string, depth: number) {
    this.expanded.clear();
    this.current = { view, id, depth };
    this.drawFocus();
  }

  /** Draws files that call each other. Returns how many are drawn, out of how many. */
  showOverview(view: ProjectView): { shown: number; total: number } {
    this.current = null;
    const { files, total, links } = view.fileLinks(MAX_OVERVIEW_FILES);
    const label = uniqueLabels(files);
    const radius = 60 + files.length * 16;
    const elements: ElementDefinition[] = [...files].sort().map((file, i) => {
      const angle = (i / files.length) * 2 * Math.PI;
      const text = shorten(label.get(file)!);
      return {
        data: { id: file, label: text, width: labelWidth(text), height: 28 },
        classes: "file",
        position: { x: radius * Math.cos(angle), y: radius * Math.sin(angle) },
      };
    });
    for (const [key, link] of links) {
      elements.push({
        data: { id: key, source: link.from, target: link.to, weight: Math.min(5, 1 + Math.log2(link.calls)) },
        classes: "file-link",
      });
    }
    this.replace(elements);
    this.cy.layout({
      name: "cose", animate: false, randomize: false, fit: false,
      nodeRepulsion: () => 60_000, idealEdgeLength: () => 110, nodeOverlap: 24, componentSpacing: 60, numIter: 1500,
    }).run();
    this.separate();
    this.frame();
    return { shown: files.length, total };
  }

  /** The layout leaves some boxes overlapping; push those apart along the shorter way out. */
  private separate() {
    const boxes = this.cy.nodes().map((node) => ({ node, ...node.position(), w: node.data("width") + 18, h: 28 + 18 }));
    for (let round = 0; round < 200; round++) {
      let moved = false;
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i];
          const b = boxes[j];
          const overlapX = (a.w + b.w) / 2 - Math.abs(a.x - b.x);
          const overlapY = (a.h + b.h) / 2 - Math.abs(a.y - b.y);
          if (overlapX <= 0 || overlapY <= 0) continue;
          moved = true;
          const axis = overlapX < overlapY ? "x" : "y";
          const push = (Math.min(overlapX, overlapY) / 2 + 0.5) * (a[axis] < b[axis] ? -1 : 1);
          a[axis] += push;
          b[axis] -= push;
        }
      }
      if (!moved) break;
    }
    for (const { node, x, y } of boxes) node.position({ x, y });
  }

  private replace(elements: ElementDefinition[]) {
    this.cy.elements().remove();
    this.cy.add(elements);
  }

  private frame() {
    this.cy.fit(undefined, 40);
    if (this.cy.zoom() > 1.1) this.cy.zoom(1.1);
    // A long column would shrink labels until nobody can read them; stay on the chosen function instead.
    const focus = this.cy.$(".focus");
    const tooSmall = focus.length > 0 && this.cy.zoom() < 0.6;
    if (tooSmall) this.cy.zoom(0.7);
    this.cy.center(tooSmall ? focus : undefined);
  }

  private drawFocus() {
    const { view, id, depth } = this.current!;
    const { defs } = view.graph;
    const columnOf = new Map<string, number>([[id, 0]]);
    const columns = new Map<number, Column>([[0, { ids: [id], hidden: 0 }]]);
    const edges = new Map<string, Edge>();

    const grow = (direction: 1 | -1) => {
      let frontier = [id];
      for (let step = 1; step <= depth && frontier.length; step++) {
        const column = step * direction;
        const found: Edge[] = frontier.flatMap((n) => (direction === 1 ? view.callees(n) : view.callers(n)));
        const other = (e: Edge) => (direction === 1 ? e.to : e.from);
        const fresh = [...new Set(found.map(other))].filter((n) => !columnOf.has(n));
        const limit = this.expanded.has(column) ? Infinity : COLUMN_LIMIT;
        const kept = fresh.length > limit + 1 ? fresh.slice(0, limit) : fresh;
        kept.sort((a, b) => a.localeCompare(b));
        for (const n of kept) columnOf.set(n, column);
        if (kept.length) columns.set(column, { ids: kept, hidden: fresh.length - kept.length });
        for (const e of found) if (columnOf.has(other(e))) edges.set(`${e.from}\n${e.to}`, e);
        frontier = kept;
      }
    };
    grow(1);
    grow(-1);

    const elements: ElementDefinition[] = [];
    const label = (def: Def) =>
      def.kind === "module" ? `${shorten(def.name)}\ntop-level code` : `${shorten(def.qualname)}\n${shorten(basename(def.file))}`;
    const width = (column: number) => Math.max(...columns.get(column)!.ids.map((n) => labelWidth(label(defs.get(n)!))));

    for (const direction of [1, -1]) {
      let x = 0;
      for (let step = 0; columns.has(step * direction); step++) {
        const index = step * direction;
        if (step > 0) x += direction * (width(index - direction) / 2 + COLUMN_GAP + width(index) / 2);
        if (index === 0 && direction === -1) continue;
        const { ids, hidden } = columns.get(index)!;
        const rows = ids.length + (hidden ? 1 : 0);
        const y = (row: number) => (row - (rows - 1) / 2) * ROW_HEIGHT;
        ids.forEach((n, row) => {
          const def = defs.get(n)!;
          elements.push({
            data: { id: n, label: label(def), width: labelWidth(label(def)), height: 42 },
            classes: index === 0 ? "focus" : direction === 1 ? "callee" : "caller",
            position: { x, y: y(row) },
          });
        });
        if (hidden) {
          const text = `Show ${hidden} more`;
          elements.push({
            data: { id: `more:${index}`, more: index, label: text, width: labelWidth(text), height: 28 },
            classes: "more",
            position: { x, y: y(ids.length) },
          });
        }
      }
    }
    for (const [key, e] of edges) {
      const side = columnOf.get(e.to)! > 0 && columnOf.get(e.from)! >= 0 ? "out" : "in";
      const sameColumn = e.from !== e.to && columnOf.get(e.from) === columnOf.get(e.to);
      elements.push({ data: { id: key, source: e.from, target: e.to }, classes: `${side}${e.certain ? "" : " guess"}${sameColumn ? " bowed" : ""}` });
    }
    this.replace(elements);
    this.frame();
  }

  private applyStyle() {
    const css = getComputedStyle(document.documentElement);
    const color = (name: string) => css.getPropertyValue(`--${name}`).trim();
    const node = (name: string) => ({ "background-color": color(`${name}-soft`), "border-color": color(name) });
    this.cy.style([
      {
        selector: "node",
        style: {
          shape: "round-rectangle", width: "data(width)", height: "data(height)", label: "data(label)",
          "text-valign": "center", "text-halign": "center", "text-wrap": "wrap", "text-max-width": "400px",
          "font-family": "ui-monospace, SF Mono, Menlo, Consolas, monospace", "font-size": 12, "line-height": 1.25,
          color: color("ink"), "background-color": color("surface"), "border-width": 1, "border-color": color("line-strong"),
        },
      },
      { selector: ".caller", style: node("in") },
      { selector: ".callee", style: node("out") },
      {
        selector: ".focus",
        style: { "background-color": color("ink"), "border-color": color("ink"), color: color("surface"), "font-weight": "bold" },
      },
      { selector: ".more", style: { "border-style": "dashed", color: color("muted") } },
      {
        selector: "edge",
        style: {
          width: 1.5, "curve-style": "bezier", "target-arrow-shape": "triangle", "arrow-scale": 0.9,
          "line-color": color("line-strong"), "target-arrow-color": color("line-strong"),
        },
      },
      { selector: ".in", style: { "line-color": color("in"), "target-arrow-color": color("in") } },
      { selector: ".out", style: { "line-color": color("out"), "target-arrow-color": color("out") } },
      { selector: ".guess", style: { "line-style": "dashed" } },
      // Bend around the boxes between two functions in the same column.
      {
        selector: ".bowed",
        style: { "curve-style": "unbundled-bezier", "control-point-distances": [110], "control-point-weights": [0.5], opacity: 0.6 },
      },
      { selector: ".file-link", style: { width: "data(weight)", opacity: 0.7 } },
    ]);
  }
}
