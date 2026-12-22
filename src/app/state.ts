import type { Change } from "../core/diff";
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
  | { t: "tour"; at: number }
  /** What a pull request, a commit or a diff changes. */
  | { t: "changes" }
  /** The most connected files, however large the project is. */
  | { t: "files" }
  /** What is inside a folder. Its path ends in a slash, and the whole project is "". */
  | { t: "folder"; path: string };

/** With more files than this, a map of folders says more than one of the busiest files. */
const LARGE = 60;

/** A folder and what is directly inside it. A folder that only holds another folder is one with it: `src/app/`. */
export interface Folder {
  path: string;
  folders: Folder[];
  files: string[];
  /** Files in it, at any depth. */
  size: number;
}

/** Sorts files into folders. `path` is where to start, and ends in a slash. */
export function folderTree(files: string[], path = ""): Folder {
  const own: string[] = [];
  const deeper = new Map<string, string[]>();
  for (const file of files) {
    const end = file.indexOf("/", path.length);
    if (end < 0) own.push(file);
    else {
      const folder = file.slice(0, end + 1);
      if (!deeper.has(folder)) deeper.set(folder, []);
      deeper.get(folder)!.push(file);
    }
  }
  if (!own.length && deeper.size === 1) return folderTree(files, [...deeper.keys()][0]);
  return { path, folders: [...deeper].map(([folder, inside]) => folderTree(inside, folder)), files: own, size: files.length };
}

const isInside = (file: string, folder: string) => file.startsWith(folder);

/** What a pull request, a commit or a diff does to this project. */
export interface ProjectChange {
  title: string;
  detail: string;
  url?: string;
  changes: Change[];
  /** Changed files that couldn't be compared. */
  unknown: string[];
  /** Changed files that hold no code we can read. */
  otherFiles: number;
}

export interface FileLink {
  from: string;
  to: string;
  calls: number;
}

/** The analyzed project, filtered by whether tests are shown. */
export class ProjectView {
  includeTests = false;
  readonly texts: Map<string, string>;
  /** What happened to each changed function that is still here. */
  readonly changeOf: Map<string, Change>;
  private readonly labels: Map<string, string>;
  /** Each file's favorite color, so that it changes as little as possible between views. */
  private readonly favorites: Map<string, number>;
  private readonly byFile = new Map<string, Def[]>();
  private painted = new Map<string, number>();
  private trees = new Map<boolean, Folder>();
  /** Folders in the file list that the person opened or closed. */
  readonly folds = new Map<string, boolean>();

  constructor(readonly graph: CodeGraph, readonly source: { path: string; text: string }[], readonly change: ProjectChange | null = null) {
    this.texts = new Map(source.map((f) => [f.path, f.text]));
    this.changeOf = new Map((change?.changes ?? []).filter((c) => c.id !== undefined).map((c) => [c.id!, c]));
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
    if (!this.byFile.size) {
      for (const def of this.graph.defs.values()) {
        if (def.kind === "module") continue;
        if (!this.byFile.has(def.file)) this.byFile.set(def.file, []);
        this.byFile.get(def.file)!.push(def);
      }
    }
    return this.byFile.get(file) ?? [];
  }

  /** All files, sorted into folders. */
  tree(): Folder {
    if (!this.trees.has(this.includeTests)) this.trees.set(this.includeTests, folderTree(this.files()));
    return this.trees.get(this.includeTests)!;
  }

  /** The folder at `path`. Undefined when there is none. */
  folder(path: string, from = this.tree()): Folder | undefined {
    if (path === from.path || from.path.startsWith(path)) return from;
    const next = from.folders.find((f) => isInside(path, f.path) || f.path.startsWith(path));
    return next && this.folder(path, next);
  }

  /** The folders that lead to a file or a folder, from the outside in. */
  foldersTo(path: string): Folder[] {
    const found: Folder[] = [];
    let folder: Folder | undefined = this.tree();
    while (folder && (folder = folder.folders.find((f) => isInside(path, f.path)))) found.push(folder);
    return found;
  }

  get isLarge() {
    return this.files().length > LARGE;
  }

  /** Whether it is inside another function. It then only makes sense along with that one. */
  isInner(def: Def): boolean {
    const outer = def.qualname.slice(0, -def.name.length - 1);
    return !!outer && this.defsIn(def.file).some((d) => d.qualname === outer && d.kind !== "class");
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
      // With a slash in it, it is a path, so the file itself comes first.
      const score = query.includes("/") && def.kind === "module" && squash(def.file).includes(q) ? 1 : squash(def.qualname) === q ? 0 : name === q ? 1 : name.startsWith(q) ? 2 : name.includes(q) ? 3
        : squash(`${def.file}${def.qualname}`).includes(q) ? 4 : def.doc && squash(def.doc).includes(q) ? 5
        // The words can be apart: "send email" finds `sendOrderEmail`.
        : hasAll(name) ? 3 : hasAll(squash(def.qualname)) && words.some((w) => name.includes(w)) ? 4
        : hasAll(squash(`${def.file}${def.qualname}`)) ? 5 : hasAll(squash(`${def.file}${def.qualname}${def.doc ?? ""}`)) ? 6 : -1;
      if (score >= 0) scored.push([score, def]);
    }
    // Nothing has all the words, so show what has most of them.
    if (!scored.length && words.length > 1) {
      for (const def of this.graph.defs.values()) {
        if (!this.shows(def)) continue;
        const [name, rest] = [squash(def.name), squash(`${def.file}${def.qualname}${def.doc ?? ""}`)];
        const found = words.reduce((sum, w) => sum + (name.includes(w) ? 1 : rest.includes(w) ? 0.4 : 0), 0);
        if (found >= 1) scored.push([7 + words.length - found, def]);
      }
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || a[1].id.localeCompare(b[1].id));
    return scored.slice(0, limit).map(([, def]) => def);
  }

  /** Files that call other files, busiest first. `first` names files to include before any others. */
  fileLinks(limit: number, first: string[] = []) {
    return this.linksBetween(this.files(), (file) => file, limit, { first, onlyLinked: true });
  }

  /** What is directly inside a folder, and how those files and folders use each other. */
  folderLinks(folder: Folder, limit: number) {
    const placeOf = new Map(folder.files.map((f) => [f, f]));
    const fill = (inner: Folder, place: string) => {
      for (const f of inner.files) placeOf.set(f, place);
      for (const f of inner.folders) fill(f, place);
    };
    for (const inner of folder.folders) fill(inner, inner.path);
    return this.linksBetween([...folder.folders.map((f) => f.path), ...folder.files], (file) => placeOf.get(file), limit);
  }

  /** How a folder uses the rest of the project, and the other way round: how many calls, per file or folder outside. */
  around(folder: Folder): { uses: Map<string, number>; usedBy: Map<string, number> } {
    const uses = new Map<string, number>();
    const usedBy = new Map<string, number>();
    // The nearest folder that holds both says best where the other one is.
    const placeOf = (file: string) => {
      const steps = this.foldersTo(file);
      return (steps.find((f) => !isInside(folder.path, f.path)) ?? { path: file }).path;
    };
    for (const { from, to, lines } of this.graph.edges) {
      const [a, b] = [this.graph.defs.get(from)!, this.graph.defs.get(to)!];
      const inside = isInside(a.file, folder.path);
      if (inside === isInside(b.file, folder.path) || !this.shows(a) || !this.shows(b)) continue;
      const counts = inside ? uses : usedBy;
      const place = placeOf(inside ? b.file : a.file);
      counts.set(place, (counts.get(place) ?? 0) + lines.length);
    }
    return { uses, usedBy };
  }

  private linksBetween(places: string[], placeOf: (file: string) => string | undefined, limit: number, { first = [], onlyLinked = false }: { first?: string[]; onlyLinked?: boolean } = {}) {
    const links = new Map<string, FileLink>();
    const weight = new Map(places.map((f) => [f, 0]));
    for (const edge of this.graph.edges) {
      const [a, b] = [this.graph.defs.get(edge.from)!, this.graph.defs.get(edge.to)!];
      if (a.file === b.file || !this.shows(a) || !this.shows(b)) continue;
      const from = placeOf(a.file);
      const to = placeOf(b.file);
      if (!from || !to || from === to) continue;
      const key = `${from}\n${to}`;
      const link = links.get(key) ?? { from, to, calls: 0 };
      link.calls += edge.lines.length;
      links.set(key, link);
      weight.set(from, weight.get(from)! + 1);
      weight.set(to, weight.get(to)! + 1);
    }
    const order = new Map(first.map((f, i) => [f, i]));
    const rank = (place: string) => order.get(place) ?? first.length;
    const files = [...weight].filter(([f, n]) => !onlyLinked || n > 0 || order.has(f))
      .sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([f]) => f);
    const kept = new Set(files);
    for (const [key, link] of links) if (!kept.has(link.from) || !kept.has(link.to)) links.delete(key);
    return { files, total: places.length, links };
  }
}
