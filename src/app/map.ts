import { focusLayout, overviewLayout, type Box, type Layout, type Link, type Measure, type Port } from "./layout";
import type { ProjectView } from "./state";

const MAX_OVERVIEW_FILES = 60;
const FONTS = {
  title: '600 14px "Hanken Grotesk Variable"',
  subtitle: '500 12px "Hanken Grotesk Variable"',
  focus: '700 21px "Hanken Grotesk Variable"',
};
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;

const context = document.createElement("canvas").getContext("2d")!;
const measure: Measure = (text, size) => {
  context.font = FONTS[size];
  return Math.ceil(context.measureText(text).width);
};

/** Text is measured before it is drawn, so the fonts have to be there first. */
export const fontsReady = () => Promise.all(Object.values(FONTS).map((font) => document.fonts.load(font)));

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number> = {}, ...children: Node[]) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  element.append(...children);
  return element;
}

function text(content: string, attributes: Record<string, string | number>) {
  const element = svg("text", attributes);
  element.textContent = content;
  return element;
}

type Point = [number, number];
interface Camera {
  x: number;
  y: number;
  zoom: number;
}

interface DrawnLink {
  link: Link;
  line: SVGPathElement;
  casing: SVGPathElement;
  train: SVGPathElement;
  arrow: SVGPathElement;
  group: SVGGElement;
}

const ease = (t: number) => 1 - (1 - t) ** 4;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export class CallMap {
  private readonly root = svg("svg", { class: "map-svg" });
  private readonly stage = svg("g");
  private layout: Layout | null = null;
  private view: ProjectView | null = null;
  private focus: { id: string; depth: number } | null = null;
  private readonly expanded = new Set<number>();
  private places = new Map<string, Point>();
  private nodes = new Map<string, SVGGElement>();
  private links: DrawnLink[] = [];
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private frame = 0;
  /** True once the person has moved the map, so a resize shouldn't move it back. */
  private moved = false;

  constructor(private readonly container: HTMLElement, private readonly onSelect: (id: string) => void) {
    this.root.append(this.stage);
    container.append(this.root);
    this.listen();
    new ResizeObserver(() => {
      if (this.layout && !this.moved) this.jump(this.fitted());
    }).observe(container);
  }

  showFocus(view: ProjectView, id: string, depth: number) {
    if (this.view !== view) this.places.clear();
    this.view = view;
    this.focus = { id, depth };
    this.expanded.clear();
    this.draw(focusLayout(view, id, depth, this.expanded, measure));
  }

  /** Returns how many files are drawn, out of how many. */
  showOverview(view: ProjectView): { shown: number; total: number } {
    if (this.view !== view) this.places.clear();
    this.view = view;
    this.focus = null;
    const layout = overviewLayout(view, MAX_OVERVIEW_FILES, Math.max(700, this.container.clientWidth * 1.15), measure);
    this.draw(layout);
    return { shown: layout.boxes.length, total: layout.total };
  }

  zoomBy(factor: number) {
    const { clientWidth, clientHeight } = this.container;
    this.moved = true;
    this.animate(this.zoomed(factor, clientWidth / 2, clientHeight / 2));
  }

  fit() {
    this.moved = false;
    this.animate(this.fitted(true));
  }

  private draw(layout: Layout) {
    const before = this.places;
    this.layout = layout;
    this.moved = false;
    const origin = this.focus ? before.get(this.focus.id) : undefined;
    this.places = new Map(layout.boxes.map((b) => [b.id, before.get(b.id) ?? origin ?? [b.x, b.y]]));

    this.links = layout.links.map((link) => this.drawLink(link));
    this.nodes = new Map(layout.boxes.map((box) => {
      const node = this.drawBox(box);
      if (before.size && !before.has(box.id)) node.classList.add("arriving");
      return [box.id, node];
    }));
    this.stage.classList.remove("tracing");
    this.stage.replaceChildren(
      svg("g", { class: `lines ${layout.axis === "y" ? "overview" : ""}` }, ...this.links.map((l) => l.group)),
      svg("g", {}, ...this.nodes.values()),
    );
    const camera = this.fitted();
    // The first drawing appears in place; later ones move from where things were.
    if (before.size) this.animate(camera, true);
    else {
      this.places = new Map(layout.boxes.map((b) => [b.id, [b.x, b.y]]));
      this.place();
      this.jump(camera);
    }
  }

  private drawBox(box: Box): SVGGElement {
    const { w, h } = box;
    const group = svg("g", { class: `station ${box.kind}`, tabindex: 0, role: "button" });
    group.append(svg("rect", { x: -w / 2, y: -h / 2, width: w, height: h, rx: box.kind === "focus" ? Math.min(h / 2, 36) : h / 2 }));
    if (box.kind === "more") {
      group.append(text(box.title, { x: 0, y: 5, "text-anchor": "middle", class: "title" }));
      group.setAttribute("aria-label", `Show ${box.title}`);
    } else {
      const style = this.view!.colorOf(box.file);
      const r = box.kind === "focus" ? 17 : box.kind === "file" ? 10 : 13;
      const inset = box.kind === "focus" ? 36 : box.kind === "file" ? 19 : 24;
      const x = -w / 2 + inset;
      const left = x + r + (box.kind === "file" ? 7 : 10);
      group.append(svg("circle", { cx: x, cy: 0, r, class: `line-${style}` }));
      group.append(text(this.view!.badge(box.file), { x, y: box.kind === "focus" ? 5 : 4, "text-anchor": "middle", class: `badge on-${style}` }));
      if (box.subtitle) {
        group.append(text(box.title, { x: left, y: box.kind === "focus" ? 1 : -2, class: "title" }));
        group.append(text(box.subtitle, { x: left, y: box.kind === "focus" ? 20 : 14, class: "subtitle" }));
      } else group.append(text(box.title, { x: left, y: 5, class: "title" }));
      group.setAttribute("aria-label", box.subtitle ? `${box.title}, ${box.subtitle}` : box.title);
      const title = svg("title");
      title.textContent = box.id.replace(/@\d+$/, "").replace("#", "\n");
      group.append(title);
    }
    const act = () => {
      if (box.kind !== "more") return this.onSelect(box.id);
      this.expanded.add(box.column);
      this.draw(focusLayout(this.view!, this.focus!.id, this.focus!.depth, this.expanded, measure));
    };
    group.addEventListener("click", act);
    group.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      act();
    });
    group.addEventListener("pointerenter", () => this.trace(box.id));
    group.addEventListener("pointerleave", () => this.trace(null));
    group.addEventListener("focus", () => this.trace(box.id));
    group.addEventListener("blur", () => this.trace(null));
    return group;
  }

  private drawLink(link: Link): DrawnLink {
    const focus = this.focus?.id;
    // A line takes the color of the file at its far end; in the overview, of the file that calls.
    const end = link.from === focus ? link.to : link.from;
    const file = this.layout!.boxes.find((b) => b.id === end)!.file;
    const color = `line-${this.view!.colorOf(file)}`;
    const casing = svg("path", { class: "casing", "stroke-width": link.width + 3 });
    const line = svg("path", { class: `track ${color}${link.certain ? "" : " likely"}`, "stroke-width": link.width });
    const train = svg("path", { class: "train", "stroke-width": Math.max(2, link.width * 0.45) });
    const arrow = svg("path", { class: "arrow", d: "M-2.5,-3.2 L1.5,0 L-2.5,3.2" });
    const title = svg("title");
    title.textContent = link.title;
    const group = svg("g", { class: "link" }, casing, line, train, arrow, title);
    if (link.width < 5) arrow.setAttribute("visibility", "hidden");
    return { link, line, casing, train, arrow, group };
  }

  /** Bring forward the lines of one station and fade the rest. */
  private trace(id: string | null) {
    const near = new Set<string>(id ? [id] : []);
    for (const { link, group } of this.links) {
      const on = !!id && (link.from === id || link.to === id);
      group.classList.toggle("on", on);
      if (on) near.add(link.from).add(link.to);
    }
    // Everything already leads to the chosen function, so fading would only flicker.
    const useful = !!id && near.size > 1 && id !== this.focus?.id;
    this.stage.classList.toggle("tracing", useful);
    for (const [key, node] of this.nodes) node.classList.toggle("on", near.has(key));
  }

  /** Move every station and line to its current place. */
  private place() {
    for (const [id, node] of this.nodes) {
      const [x, y] = this.places.get(id)!;
      node.setAttribute("transform", `translate(${x},${y})`);
    }
    const boxes = new Map(this.layout!.boxes.map((b) => [b.id, b]));
    const vertical = this.layout!.axis === "y";
    for (const { link, line, casing, train, arrow } of this.links) {
      const from = boxes.get(link.from)!;
      const to = boxes.get(link.to)!;
      const anchor = (box: Box, port: Port): Point => {
        const [x, y] = this.places.get(box.id)!;
        return vertical ? [x + port.offset, y + (port.side * box.h) / 2] : [x + (port.side * box.w) / 2, y + port.offset];
      };
      let points: [Point, Point, Point, Point];
      if (from === to) {
        // A function that calls itself loops over its own station.
        const [x, y] = this.places.get(from.id)!;
        const top = y - from.h / 2 + 2;
        points = [[x + 46, top], [x + 46, top - 62], [x - 46, top - 62], [x - 46, top]];
      } else {
        const a = anchor(from, link.start);
        const b = anchor(to, link.end);
        const distance = vertical ? Math.abs(b[1] - a[1]) : Math.abs(b[0] - a[0]);
        const sameSide = link.start.side === link.end.side;
        const across = vertical ? Math.abs(b[0] - a[0]) : Math.abs(b[1] - a[1]);
        const reach = sameSide ? Math.min(90, 30 + across * 0.18) : Math.max(28, distance * 0.55);
        const out = (p: Point, port: Port): Point =>
          vertical ? [p[0], p[1] + port.side * reach] : [p[0] + port.side * reach, p[1]];
        points = [a, out(a, link.start), out(b, link.end), b];
      }
      const [a, c1, c2, b] = points;
      const d = `M${a} C${c1} ${c2} ${b}`;
      for (const path of [line, casing, train]) path.setAttribute("d", d);
      // The arrow sits just before the far end, where the line has straightened out.
      const t = from === to ? 0.5 : 0.92;
      const u = 1 - t;
      const at = (i: 0 | 1) => u ** 3 * a[i] + 3 * u * u * t * c1[i] + 3 * u * t * t * c2[i] + t ** 3 * b[i];
      const slope = (i: 0 | 1) => u * u * (c1[i] - a[i]) + 2 * u * t * (c2[i] - c1[i]) + t * t * (b[i] - c2[i]);
      const angle = (Math.atan2(slope(1), slope(0)) * 180) / Math.PI;
      arrow.setAttribute("transform", `translate(${at(0)},${at(1)}) rotate(${angle})`);
    }
  }

  private look(camera: Camera) {
    this.camera = camera;
    this.stage.setAttribute("transform", `translate(${camera.x},${camera.y}) scale(${camera.zoom})`);
  }

  private jump(camera: Camera) {
    cancelAnimationFrame(this.frame);
    this.look(camera);
  }

  private animate(camera: Camera, moveStations = false) {
    cancelAnimationFrame(this.frame);
    const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : moveStations ? 520 : 220;
    const from = this.camera;
    const start = new Map(this.places);
    const goal = moveStations ? this.layout!.boxes : [];
    const began = performance.now();
    const step = (now: number) => {
      const t = duration ? ease(Math.min(1, Math.max(0, now - began) / duration)) : 1;
      if (moveStations) {
        for (const b of goal) {
          const [x, y] = start.get(b.id)!;
          this.places.set(b.id, [mix(x, b.x, t), mix(y, b.y, t)]);
        }
        this.place();
      }
      this.look({ x: mix(from.x, camera.x, t), y: mix(from.y, camera.y, t), zoom: mix(from.zoom, camera.zoom, t) });
      if (t < 1) this.frame = requestAnimationFrame(step);
    };
    step(began);
  }

  /** The camera that shows everything, or stays readable around the chosen function if that would be tiny. */
  private fitted(everything = false): Camera {
    const { clientWidth: width, clientHeight: height } = this.container;
    const { boxes } = this.layout!;
    if (!boxes.length) return { x: 0, y: 0, zoom: 1 };
    const left = Math.min(...boxes.map((b) => b.x - b.w / 2));
    const right = Math.max(...boxes.map((b) => b.x + b.w / 2));
    const top = Math.min(...boxes.map((b) => b.y - b.h / 2));
    const bottom = Math.max(...boxes.map((b) => b.y + b.h / 2));
    // Keep clear of the controls along the bottom.
    const [padX, padTop, padBottom] = [28, 36, 76];
    const zoom = Math.min(1.15, (width - padX * 2) / (right - left), (height - padTop - padBottom) / (bottom - top));
    if (!everything && zoom < 0.55) {
      const cx = this.focus ? 0 : (left + right) / 2;
      const cy = this.focus ? 0 : top + (height / 2 - padTop) / 0.62;
      return { x: width / 2 - cx * 0.62, y: height / 2 - cy * 0.62, zoom: 0.62 };
    }
    const safe = Math.max(MIN_ZOOM, zoom);
    return {
      x: width / 2 - ((left + right) / 2) * safe,
      y: padTop + (height - padTop - padBottom) / 2 - ((top + bottom) / 2) * safe,
      zoom: safe,
    };
  }

  private zoomed(factor: number, x: number, y: number): Camera {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.camera.zoom * factor));
    const scale = zoom / this.camera.zoom;
    return { x: x - (x - this.camera.x) * scale, y: y - (y - this.camera.y) * scale, zoom };
  }

  private listen() {
    const pointers = new Map<number, Point>();
    let travelled = 0;
    const at = (event: PointerEvent | WheelEvent): Point => {
      const box = this.container.getBoundingClientRect();
      return [event.clientX - box.left, event.clientY - box.top];
    };
    this.root.addEventListener("wheel", (event) => {
      event.preventDefault();
      this.moved = true;
      // Pinching on a trackpad arrives as a wheel event with ctrlKey set.
      const speed = event.ctrlKey ? 0.01 : 0.0015;
      this.jump(this.zoomed(Math.exp(-event.deltaY * speed), ...at(event)));
    }, { passive: false });
    this.root.addEventListener("pointerdown", (event) => {
      pointers.set(event.pointerId, at(event));
      travelled = 0;
    });
    this.root.addEventListener("pointermove", (event) => {
      const last = pointers.get(event.pointerId);
      if (!last) return;
      const now = at(event);
      const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
      travelled += Math.hypot(now[0] - last[0], now[1] - last[1]);
      pointers.set(event.pointerId, now);
      if (travelled < 4) return;
      this.moved = true;
      this.root.classList.add("dragging");
      if (!this.root.hasPointerCapture(event.pointerId)) this.root.setPointerCapture(event.pointerId);
      if (other) {
        const spread = (p: Point) => Math.hypot(p[0] - other[0], p[1] - other[1]) || 1;
        this.jump(this.zoomed(spread(now) / spread(last), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2));
      } else {
        this.jump({ ...this.camera, x: this.camera.x + now[0] - last[0], y: this.camera.y + now[1] - last[1] });
      }
    });
    const release = (event: PointerEvent) => {
      pointers.delete(event.pointerId);
      if (!pointers.size) this.root.classList.remove("dragging");
    };
    this.root.addEventListener("pointerup", release);
    this.root.addEventListener("pointercancel", release);
    // The end of a drag must not count as a click on the station under the pointer.
    this.root.addEventListener("click", (event) => {
      if (travelled >= 4) event.stopPropagation();
    }, { capture: true });
  }
}
