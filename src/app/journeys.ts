import type { Def, Edge } from "../core/model";
import { isTestFile } from "../core/resolve";
import type { ProjectView } from "./state";

/** Everything that runs `id`, directly or through other functions, with how many steps away it is. */
export function affectedBy(id: string, view: ProjectView): Map<string, number> {
  return spread(id, (n) => (view.graph.in.get(n) ?? []).map((e) => e.from));
}

function spread(id: string, next: (id: string) => string[]): Map<string, number> {
  const steps = new Map([[id, 0]]);
  // A map can grow while it is read, and keeps its order.
  for (const [current, step] of steps) {
    for (const n of next(current)) if (!steps.has(n)) steps.set(n, step + 1);
  }
  steps.delete(id);
  return steps;
}

/** A guessed link has to save more than one certain link to be worth taking. */
const costOf = (edge: Edge) => (edge.certain ? 2 : 5);

/** The shortest ways to get from one function to another by following calls. Empty when there are none. */
export function findRoutes(from: string, to: string, view: ProjectView, limit = 5): Edge[][] {
  if (from === to) return [];
  const cost = new Map([[from, 0]]);
  const arrivals = new Map<string, Edge[]>();
  // Costs are small whole numbers, so a list of functions per cost keeps them in order.
  const queue: string[][] = [[from]];
  for (let c = 0; c < queue.length; c++) {
    if (cost.has(to) && cost.get(to)! <= c) break;
    for (const id of queue[c] ?? []) {
      if (cost.get(id) !== c) continue;
      for (const edge of view.callees(id)) {
        const total = c + costOf(edge);
        const known = cost.get(edge.to) ?? Infinity;
        if (total > known || edge.to === id) continue;
        if (total === known) {
          const ways = arrivals.get(edge.to)!;
          if (!ways.includes(edge)) ways.push(edge);
          continue;
        }
        cost.set(edge.to, total);
        arrivals.set(edge.to, [edge]);
        (queue[total] ??= []).push(edge.to);
      }
    }
  }
  const routes: Edge[][] = [];
  const back = (id: string, rest: Edge[]) => {
    if (routes.length === limit) return;
    if (id === from) {
      routes.push(rest);
      return;
    }
    for (const edge of arrivals.get(id) ?? []) back(edge.from, [edge, ...rest]);
  };
  back(to, []);
  return routes;
}

export interface TourStop {
  id: string;
  /** The first stop starts the most work. The others are what much of the code relies on. */
  why: "start" | "shared";
  /** For the first stop: how many functions it sets off. For the others: how many use it. */
  count: number;
  /** In how many files those are. */
  files: number;
}

const MAX_STOPS = 7;
const MAX_STARTS = 80;
const MAX_CANDIDATES = 300;
const SIDE_FOLDER = /(^|\/)(examples?|docs?|scripts?|benchmarks?|demos?|fixtures?|tools|website)\/|\.config\.\w+$/;
const START_NAME = /^(__main__|main|index|app|cli|run|start|serve|server|wsgi_app)(\.\w+)?$/i;

/**
 * A short walk through the project for someone new to it: where the work starts,
 * then the functions that most of the code relies on, from near the start to deep inside.
 */
export function planTour(view: ProjectView): TourStop[] {
  const inCode = [...view.graph.defs.values()].filter((d) => !isTestFile(d.file));
  const main = inCode.filter((d) => !SIDE_FOLDER.test(d.file));
  const defs = new Set((main.length ? main : inCode).map((d) => d.id));
  const get = (id: string) => view.graph.defs.get(id)!;
  const callers = (id: string) => (view.graph.in.get(id) ?? []).map((e) => e.from).filter((n) => defs.has(n) && n !== id);
  const callees = (id: string) => (view.graph.out.get(id) ?? []).map((e) => e.to).filter((n) => defs.has(n) && n !== id);
  const filesOf = (ids: string[]) => new Set(ids.map((n) => get(n).file)).size;

  const working = [...defs].filter((id) => callees(id).length);
  const unused = working.filter((id) => !callers(id).length);
  /** Python calls `__init_subclass__` and the like by itself, so they say little about where the work starts. */
  const likely = (id: string) => (get(id).doc ? 1.3 : 1) * (get(id).kind === "module" ? 0.7 : 1) * (START_NAME.test(get(id).name) ? 1.5 : /^_/.test(get(id).name) && get(id).name !== "__call__" ? 0.3 : 1);
  const starts = (unused.length ? unused : working)
    .sort((a, b) => likely(b) - likely(a) || callees(b).length - callees(a).length)
    .slice(0, MAX_STARTS)
    .map((id) => ({ id, reached: spread(id, callees) }))
    .sort((a, b) => b.reached.size * likely(b.id) - a.reached.size * likely(a.id));
  if (!starts.length) return [];
  const { id: start, reached } = starts[0];

  // Small helpers are used everywhere but explain little. What matters both has users and gets work done.
  const weigh = (def: Def) => {
    const used = callers(def.id);
    const size = Math.min(1, (def.endLine - def.startLine) / 10);
    return Math.log2(1 + used.length + filesOf(used)) * Math.log2(1 + spread(def.id, callees).size + size) * (def.doc ? 1.3 : 1);
  };
  /** Functions inside other functions only make sense along with those. */
  const isInner = (def: Def) => {
    const outer = def.qualname.slice(0, -def.name.length - 1);
    return !!outer && view.defsIn(def.file).some((d) => d.qualname === outer && d.kind !== "class");
  };
  const ranked = [...defs]
    .filter((id) => id !== start && /function|method/.test(get(id).kind) && callers(id).length)
    // Following every function's calls takes long in a large project, so look closer at the most used ones only.
    .sort((a, b) => callers(b).length - callers(a).length || a.localeCompare(b))
    .slice(0, MAX_CANDIDATES)
    .filter((id) => !isInner(get(id)))
    .map((id) => ({ id, weight: weigh(get(id)) * (reached.has(id) ? 1.5 : 1) }))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .map((r) => r.id);
  // One stop per file shows more of the project. Fill up with second ones only if there is room.
  const seen = new Set([get(start).file]);
  const first = ranked.filter((id) => !seen.has(get(id).file) && seen.add(get(id).file));
  const picked = [...new Set([...first, ...ranked])].slice(0, MAX_STOPS - 1);
  const distance = (id: string) => reached.get(id) ?? Infinity;
  picked.sort((a, b) => (distance(a) === distance(b) ? 0 : distance(a) - distance(b)));

  return [
    { id: start, why: "start", count: reached.size, files: filesOf([...reached.keys()]) },
    ...picked.map((id): TourStop => ({ id, why: "shared", count: new Set(callers(id)).size, files: filesOf(callers(id)) })),
  ];
}
