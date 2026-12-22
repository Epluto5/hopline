import type { CodeGraph, Def, Edge } from "../core/model";
import { isTestFile } from "../core/resolve";

/** The analyzed project, filtered by whether tests are shown. */
export class ProjectView {
  includeTests = false;
  readonly texts: Map<string, string>;

  constructor(readonly graph: CodeGraph, files: { path: string; text: string }[]) {
    this.texts = new Map(files.map((f) => [f.path, f.text]));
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
    const q = query.toLowerCase();
    const scored: [number, Def][] = [];
    for (const def of this.graph.defs.values()) {
      if (!this.shows(def)) continue;
      const name = def.name.toLowerCase();
      const score = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2
        : `${def.file} ${def.qualname}`.toLowerCase().includes(q) ? 3 : -1;
      if (score >= 0) scored.push([score, def]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || a[1].id.localeCompare(b[1].id));
    return scored.slice(0, limit).map(([, def]) => def);
  }

  /** Files that call other files, busiest first. */
  fileLinks(limit: number): { files: string[]; total: number; links: Map<string, { from: string; to: string; calls: number }> } {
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
    const files = [...weight].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([f]) => f);
    const kept = new Set(files);
    for (const [key, link] of links) if (!kept.has(link.from) || !kept.has(link.to)) links.delete(key);
    return { files, total, links };
  }
}
