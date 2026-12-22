import type { Def, Edge } from "../core/model";
import { titleOf } from "./explain";
import { focusLayout, overviewLayout, roundedPath, routeLayout, type Box, type Layout, type Link, type Measure, type Point } from "./layout";
import { takePicture, type Picture } from "./picture";
import type { Folder, ProjectView } from "./state";
import type { Level } from "./words";

const MAX_OVERVIEW_FILES = 20;
const NARROW = matchMedia("(max-width: 620px)");
const FONTS = {
  title: '600 14px "Figtree Variable"',
  subtitle: '500 12.5px "Figtree Variable"',
  focus: '700 23px "Gabarito Variable"',
};
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
/** Below this, labels are too small to read, so the map stays larger than the screen instead. */
const READABLE_ZOOM = 0.7;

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

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

/** What the map is showing. */
type Scene =
  | { t: "focus"; id: string; depth: number; level: Level }
  /** Files, with what a change to one function affects lit up, if there is one. */
  | { t: "files"; changed?: string[]; folder?: Folder; unit?: string }
  | { t: "route"; route: Edge[]; level: Level };

interface DrawnLink {
  link: Link;
  group: SVGGElement;
}

const radii = { focus: 22, near: 13, far: 13, file: 11, folder: 13, more: 13 };

const ease = (t: number) => 1 - (1 - t) ** 4;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export class CallMap {
  private readonly root = svg("svg", { class: "map-svg" });
  private readonly stage = svg("g");
  private layout: Layout | null = null;
  private view: ProjectView | null = null;
  private scene: Scene = { t: "files" };
  private readonly expanded = new Set<number>();
  private places = new Map<string, Point>();
  private nodes = new Map<string, SVGGElement>();
  private links: DrawnLink[] = [];
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private frame = 0;
  private width = 0;
  private wasNarrow = this.narrow;
  /** True once the person has moved the map, so a resize shouldn't move it back. */
  private moved = false;

  constructor(private readonly container: HTMLElement, private readonly onSelect: (id: string) => void) {
    this.root.append(this.stage);
    container.append(this.root);
    this.listen();
    new ResizeObserver(() => {
      const { wasNarrow } = this;
      this.wasNarrow = this.narrow;
      if (!this.layout || this.width === container.clientWidth) {
        if (this.layout && !this.moved && !this.narrow) this.jump(this.fitted());
        return;
      }
      if (wasNarrow !== this.narrow) this.redraw();
      else if (!this.moved) this.jump(this.fitted());
      this.width = container.clientWidth;
    }).observe(container);
  }

  /** Whether this is a phone, where the map is a strip that scrolls with the page. */
  private get narrow() {
    return NARROW.matches;
  }

  /** The function in the middle, if there is one. */
  private get focus(): string | null {
    return this.scene.t === "focus" ? this.scene.id : null;
  }

  /** Returns which special lines are on the map, for the legend. */
  showFocus(view: ProjectView, id: string, depth: number, level: Level) {
    if (this.focus !== id) this.expanded.clear();
    return this.show(view, { t: "focus", id, depth, level });
  }

  showRoute(view: ProjectView, route: Edge[], level: Level) {
    return this.show(view, { t: "route", route, level });
  }

  /** Returns how many files are drawn, out of how many. */
  showFiles(view: ProjectView, scene: { changed?: string[]; folder?: Folder; unit?: string } = {}): { shown: number; total: number } {
    const layout = this.show(view, { t: "files", ...scene });
    return { shown: layout.boxes.length, total: layout.total! };
  }

  /** Puts something on the map: one function and its neighbors, a route, or all files. */
  private show(view: ProjectView, scene: Scene) {
    if (this.view !== view) this.places.clear();
    this.view = view;
    this.scene = scene;
    return this.redraw();
  }

  private redraw(): Layout & { total?: number } {
    this.width = this.container.clientWidth;
    const layout = this.arrange(this.view!, this.scene);
    this.view!.paint(layout.files);
    this.draw(layout);
    return layout;
  }

  private arrange(view: ProjectView, scene: Scene): Layout & { total?: number } {
    const { narrow } = this;
    const width = narrow ? this.width - 60 : Math.max(620, this.width * 0.95);
    if (scene.t === "files") return overviewLayout(view, { limit: MAX_OVERVIEW_FILES, measure, width, changed: scene.changed, folder: scene.folder, unit: scene.unit });
    const title = (def: Def) => titleOf(def, scene.level);
    return scene.t === "route" ? routeLayout(view, scene.route, { width: width - 80, measure, narrow, title })
      : focusLayout(view, scene.id, { depth: scene.depth, expanded: this.expanded, measure, narrow, title });
  }

  /** The whole map as a picture, or null when there is nothing on it. */
  picture(title: string): Promise<Picture> | null {
    if (!this.layout?.boxes.length) return null;
    this.trace(null);
    this.jump(this.camera);
    this.stage.querySelectorAll(".arriving").forEach((part) => part.classList.remove("arriving"));
    return takePicture(this.stage, this.bounds(), title);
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
    const origin = this.focus ? before.get(this.focus) : undefined;
    this.places = new Map(layout.boxes.map((b) => [b.id, before.get(b.id) ?? origin ?? [b.x, b.y]]));

    // Quiet lines go underneath. Within a net, one casing under all lines keeps the branches joined.
    const nets = new Map<string, Link[]>();
    for (const link of [...layout.links].sort((a, b) => Number(a.style === "main") - Number(b.style === "main"))) {
      nets.set(link.net, [...(nets.get(link.net) ?? []), link]);
    }
    this.links = [];
    const lines = svg("g", { class: `lines ${this.scene.t === "files" ? "files" : ""}` });
    for (const net of nets.values()) {
      const drawn = net.map((link) => this.drawLink(link));
      this.links.push(...drawn);
      const casings = net.map((link) => svg("path", { class: `casing ${link.style}`, d: roundedPath(link.points, 14) }));
      lines.append(svg("g", { class: `net ${this.view!.lineOf(net[0].file)}` }, ...(net[0].style === "main" ? casings : []), ...drawn.map((l) => l.group)));
    }
    this.nodes = new Map(layout.boxes.map((box) => {
      const node = this.drawBox(box);
      if (before.size && !before.has(box.id)) node.classList.add("arriving");
      return [box.id, node];
    }));
    if (before.size && layout.boxes.some((b) => !before.has(b.id))) lines.classList.add("arriving");
    this.stage.classList.remove("tracing");
    this.stage.replaceChildren(lines, svg("g", {}, ...this.nodes.values()));
    // On a narrow screen the map is as tall as it needs to be, and the page scrolls.
    this.container.parentElement!.style.height = this.narrow ? `${Math.ceil(this.bounds().height * this.fitted().zoom) + 48}px` : "";
    const camera = this.fitted();
    // The first drawing appears in place; later ones move from where things were.
    if (before.size) this.animate(camera, true);
    else this.jump(camera);
  }

  private drawBox(box: Box): SVGGElement {
    const { w, h } = box;
    const group = svg("g", { class: `station ${box.kind} ${box.light ?? ""} ${this.view!.lineOf(box.file)}`, tabindex: 0, role: "button" });
    if (box.kind === "folder") group.append(svg("rect", { class: "behind", x: -w / 2 + 5, y: -h / 2 - 5, width: w - 10, height: h, rx: 11 }));
    group.append(svg("rect", { x: -w / 2, y: -h / 2, width: w, height: h, rx: radii[box.kind] }));
    if (box.kind === "more") {
      group.append(text(box.title, { x: 0, y: 5, "text-anchor": "middle", class: "title" }));
      group.setAttribute("aria-label", `Show ${box.title}`);
    } else {
      const focus = box.kind === "focus";
      const left = focus ? 0 : -w / 2 + 16;
      const anchor = focus ? "middle" : "start";
      group.append(text(box.title, { x: left, y: box.subtitle ? (focus ? 1 : -2) : 5, class: "title", "text-anchor": anchor }));
      if (box.subtitle) group.append(text(box.subtitle, { x: left, y: focus ? 21 : 14.5, class: "subtitle", "text-anchor": anchor }));
      group.setAttribute("aria-label", box.subtitle ? `${box.title}, ${box.subtitle}` : box.title);
      if (box.kind === "folder") group.append(svg("path", { class: "chevron", d: `M${w / 2 - 20},-5 l5,5 l-5,5` }));
      if (this.view!.changeOf.has(box.id) && box.kind !== "file") group.append(svg("circle", { class: "changed-mark", cx: w / 2 - 3, cy: -h / 2 + 3, r: 7 }));
      const title = svg("title");
      title.textContent = box.id.replace(/@\d+$/, "").replace("#", "\n");
      group.append(title);
    }
    const act = () => {
      if (box.kind !== "more") return this.onSelect(box.id);
      this.expanded.add(box.column);
      this.redraw();
    };
    group.addEventListener("click", act);
    group.addEventListener("keydown", (event) => {
      if (event.key.startsWith("Arrow")) {
        event.preventDefault();
        this.step(box, event.key);
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      act();
    });
    group.addEventListener("pointerenter", (event) => event.pointerType === "mouse" && this.trace(box.id));
    group.addEventListener("pointerleave", () => this.trace(null));
    group.addEventListener("focus", () => this.trace(box.id));
    group.addEventListener("blur", () => this.trace(null));
    return group;
  }

  /** Moves the keyboard focus to the closest station in the direction of an arrow key. */
  private step(from: Box, key: string) {
    const isSideways = key === "ArrowLeft" || key === "ArrowRight";
    const sign = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
    let [next, least]: [Box | null, number] = [null, Infinity];
    for (const box of this.layout!.boxes) {
      const [dx, dy] = [box.x - from.x, box.y - from.y];
      const ahead = sign * (isSideways ? dx : dy);
      const aside = Math.abs(isSideways ? dy : dx);
      // Straight ahead counts for more than close by but off to the side.
      const cost = ahead + aside * 2;
      if (box !== from && ahead > 4 && cost < least) [next, least] = [box, cost];
    }
    if (next) this.nodes.get(next.id)?.focus();
  }

  private drawLink(link: Link): DrawnLink {
    const { points } = link;
    const [end, before] = [points[points.length - 1], points[points.length - 2]];
    const angle = (Math.atan2(end[1] - before[1], end[0] - before[0]) * 180) / Math.PI;
    const size = link.style === "main" ? 1 : 0.75;
    const d = roundedPath(points, link.style === "main" ? 14 : 8);
    const group = svg("g", { class: `link ${link.style}${link.certain ? "" : " likely"}${link.handoff ? " handoff" : ""}${link.lit ? " lit" : ""}` },
      svg("path", { class: "track", d }),
      svg("path", { class: "train", d }),
      svg("path", { class: "arrow", d: "M1,0 L-9,-5.5 L-9,5.5 Z", transform: `translate(${end}) rotate(${angle}) scale(${size})` }));
    return { link, group };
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
    this.stage.classList.toggle("tracing", !!id && near.size > 1 && id !== this.focus);
    for (const [key, node] of this.nodes) node.classList.toggle("on", near.has(key));
  }

  private place() {
    for (const [id, node] of this.nodes) node.setAttribute("transform", `translate(${this.places.get(id)})`);
  }

  private look(camera: Camera) {
    this.camera = camera;
    this.stage.setAttribute("transform", `translate(${camera.x},${camera.y}) scale(${camera.zoom})`);
  }

  private jump(camera: Camera) {
    cancelAnimationFrame(this.frame);
    // A move that is cut short still has to end with every station in its place.
    this.places = new Map(this.layout!.boxes.map((b) => [b.id, [b.x, b.y]]));
    this.place();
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

  private bounds() {
    const { boxes, links } = this.layout!;
    const corners = links.flatMap((l) => l.points);
    const left = Math.min(...boxes.map((b) => b.x - b.w / 2), ...corners.map((p) => p[0]));
    const right = Math.max(...boxes.map((b) => b.x + b.w / 2), ...corners.map((p) => p[0]));
    const top = Math.min(...boxes.map((b) => b.y - b.h / 2), ...corners.map((p) => p[1]));
    const bottom = Math.max(...boxes.map((b) => b.y + b.h / 2), ...corners.map((p) => p[1]));
    return { left, top, width: right - left, height: bottom - top };
  }

  /** The camera that shows everything, or stays readable around the chosen function if that would be tiny. */
  private fitted(everything = false): Camera {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (!this.layout!.boxes.length) return { x: 0, y: 0, zoom: 1 };
    const { left, top, width: w, height: h } = this.bounds();
    if (this.narrow) {
      const zoom = Math.min(1, (width - 32) / w);
      return { x: (width - w * zoom) / 2 - left * zoom, y: 24 - top * zoom, zoom };
    }
    const pad = 32;
    const zoom = Math.min(1.1, (width - pad * 2) / w, (height - pad * 2) / h);
    // The overview is only useful as a whole.
    const showAll = everything || this.scene.t === "files";
    if (!showAll && zoom < READABLE_ZOOM) {
      const z = READABLE_ZOOM;
      // Center the whole, but keep the chosen function, at 0,0, well inside. Without one, start at the top.
      const inside = (at: number, size: number) => (this.focus ? Math.min(size * 0.7, Math.max(size * 0.3, at)) : at);
      const x = inside(width / 2 - (left + w / 2) * z, width);
      const y = !this.focus && h * z > height - pad * 2 ? pad - top * z : inside(height / 2 - (top + h / 2) * z, height);
      return { x, y, zoom: z };
    }
    const safe = Math.max(MIN_ZOOM, zoom);
    return { x: width / 2 - (left + w / 2) * safe, y: height / 2 - (top + h / 2) * safe, zoom: safe };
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
      // On a narrow screen the page scrolls past the map.
      if (this.narrow) return;
      event.preventDefault();
      this.moved = true;
      // Pinching on a trackpad arrives as a wheel event with ctrlKey set.
      const speed = event.ctrlKey ? 0.01 : 0.0015;
      this.jump(this.zoomed(Math.exp(-event.deltaY * speed), ...at(event)));
    }, { passive: false });
    this.root.addEventListener("pointerdown", (event) => {
      if (this.narrow) return;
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
