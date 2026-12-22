import type { CodeGraph, Def, Edge } from "../core/model";
import { isTestFile } from "../core/resolve";
import { basename } from "./dom";

/** How many line colors the stylesheet defines. Files beyond that are drawn in a neutral gray. */
const COLORS = 9;

/** File names, with as many folders as it takes to tell them apart. */
export function uniqueLabels(files: string[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const file of files) byName.set(basename(file), [...(byName.get(basename(file)) ?? []), file]);
  const labels = new Map<string, string>();
  for (const [name, group] of byName) {
    for (const file of group) {
      const parts = file.split("/");
      // `index.ts` and `__init__.py` say nothing without their folder.
      let take = /^(index|__init__)\./.test(name) ? 2 : 1;
      const tail = (path: string) => path.split("/").slice(-take).join("/");
      while (take < parts.length && group.some((f) => f !== file && tail(f) === tail(file))) take++;
      labels.set(file, tail(file));
    }
  }
  return labels;
}

/** Lets "urlfor" and "url for" find `url_for`. */
const squash = (text: string) => text.toLowerCase().replace(/[\s_\-.]+/g, "");

/** What the map and the panel show about the chosen function, or about the whole project. */
export type Mode =
  | { t: "stop" }
  /** Everything a change to the chosen function could affect. */
  | { t: "impact" }
  /** The way from the chosen function to another one. */
  | { t: "route"; to: string | null; pick: number }
  | { t: "tour"; at: number };

/** The analyzed project, filtered by whether tests are shown. */
export class ProjectView {
  includeTests = false;
  readonly texts: Map<string, string>;
  private readonly labels: Map<string, string>;
  /** Each file's favorite color, so that it changes as little as possible between views. */
  private readonly favorites: Map<string, number>;
  private painted = new Map<string, number>();

  constructor(readonly graph: CodeGraph, files: { path: string; text: string }[]) {
    this.texts = new Map(files.map((f) => [f.path, f.text]));
    this.labels = uniqueLabels(graph.files);
    this.favorites = new Map(this.fileLinks(Infinity).files.map((f, i) => [f, i % COLORS]));
  }

  /** Hand out the line colors to the files on the map, most important first. No two share one. */
  paint(files: string[]) {
    const free = new Set(Array.from({ length: COLORS }, (_, i) => i));
    this.painted = new Map();
    for (const file of files) {
      if (!free.size) return;
      const favorite = this.favorites.get(file);
      const color = favorite !== undefined && free.has(favorite) ? favorite : [...free][0];
      free.delete(color);
      this.painted.set(file, color);
    }
  }

  /** The class that sets a file's line color. */
  lineOf(file: string): string {
    return `line-${this.painted.get(file) ?? "none"}`;
  }

  /** The shortest name that tells this file apart from the others. */
  labelOf(file: string): string {
    return this.labels.get(file) ?? file;
  }

  shows(def: Def): boolean {
    return this.includeTests || !isTestFile(def.file);
  }

  files(): string[] {
    return this.graph.files.filter((f) => this.includeTests || !isTestFile(f));
  }

  defsIn(file: string): Def[] {
    return [...this.graph.defs.values()].filter((d) => d.file === file && d.kind !== "module");
  }

  callers(id: string): Edge[] {
    return (this.graph.in.get(id) ?? []).filter((e) => this.shows(this.graph.defs.get(e.from)!));
  }

  /** Callers that the "Include tests" setting is hiding. */
  hiddenCallers(id: string): number {
    return (this.graph.in.get(id)?.length ?? 0) - this.callers(id).length;
  }

  callees(id: string): Edge[] {
    return (this.graph.out.get(id) ?? []).filter((e) => this.shows(this.graph.defs.get(e.to)!));
  }

  search(query: string, limit: number): Def[] {
    const q = squash(query);
    if (!q) return [];
    const words = query.split(/[\s_\-.]+/).map(squash).filter(Boolean);
    const hasAll = (text: string) => words.length > 1 && words.every((w) => text.includes(w));
    const scored: [number, Def][] = [];
    for (const def of this.graph.defs.values()) {
      if (!this.shows(def)) continue;
      const name = squash(def.name);
      const score = squash(def.qualname) === q ? 0 : name === q ? 1 : name.startsWith(q) ? 2 : name.includes(q) ? 3
        : squash(`${def.file}${def.qualname}`).includes(q) ? 4 : def.doc && squash(def.doc).includes(q) ? 5
        // The words can be apart: "send email" finds `sendOrderEmail`.
        : hasAll(name) ? 3 : hasAll(squash(def.qualname)) && words.some((w) => name.includes(w)) ? 4
        : hasAll(squash(`${def.file}${def.qualname}`)) ? 5 : hasAll(squash(`${def.file}${def.qualname}${def.doc ?? ""}`)) ? 6 : -1;
      if (score >= 0) scored.push([score, def]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || a[1].id.localeCompare(b[1].id));
    return scored.slice(0, limit).map(([, def]) => def);
  }

  /** Files that call other files, busiest first. `first` names files to include before any others. */
  fileLinks(limit: number, first: string[] = []): { files: string[]; total: number; links: Map<string, { from: string; to: string; calls: number }> } {
    const links = new Map<string, { from: string; to: string; calls: number }>();
    const weight = new Map(this.files().map((f) => [f, 0]));
    const total = weight.size;
    for (const edge of this.graph.edges) {
      const from = this.graph.defs.get(edge.from)!;
      const to = this.graph.defs.get(edge.to)!;
      if (from.file === to.file || !this.shows(from) || !this.shows(to)) continue;
      const key = `${from.file}\n${to.file}`;
      const link = links.get(key) ?? { from: from.file, to: to.file, calls: 0 };
      link.calls += edge.lines.length;
      links.set(key, link);
      weight.set(from.file, weight.get(from.file)! + 1);
      weight.set(to.file, weight.get(to.file)! + 1);
    }
    const rank = (file: string) => (first.includes(file) ? first.indexOf(file) : first.length);
    const files = [...weight].filter(([f, n]) => n > 0 || first.includes(f)).sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([f]) => f);
    const kept = new Set(files);
    for (const [key, link] of links) if (!kept.has(link.from) || !kept.has(link.to)) links.delete(key);
    return { files, total, links };
  }
}
