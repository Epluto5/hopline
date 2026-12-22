import type { Def, Edge } from "../core/model";
import { isTestFile, programs } from "../core/resolve";
import type { ProjectView } from "./state";

/** Everything that runs one of `ids`, directly or through other functions, with how many steps away it is. */
export function affectedBy(ids: string | string[], view: ProjectView): Map<string, number> {
  return spread(ids, (n) => (view.graph.in.get(n) ?? []).map((e) => e.from));
}

/** Everything that `id` runs, directly or through other functions. */
export function leadsTo(id: string, view: ProjectView): Map<string, number> {
  return spread(id, (n) => (view.graph.out.get(n) ?? []).map((e) => e.to));
}

/** Everything that some test runs, or null when the project has no tests that we can read. */
export function testedIn(view: ProjectView): Set<string> | null {
  const tests = [...view.graph.defs.values()].filter((d) => isTestFile(d.file)).map((d) => d.id);
  return tests.length ? new Set(spread(tests, (n) => (view.graph.out.get(n) ?? []).map((e) => e.to)).keys()) : null;
}

function spread(from: string | string[], next: (id: string) => string[]): Map<string, number> {
  const starts = [from].flat();
  const steps = new Map(starts.map((id) => [id, 0]));
  // A map can grow while it is read, and keeps its order.
  for (const [current, step] of steps) {
    for (const n of next(current)) if (!steps.has(n)) steps.set(n, step + 1);
  }
  for (const id of starts) steps.delete(id);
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
  /**
   * The first stop starts the most work. A project with a website and a server has two such starts.
   * The other stops are what much of the code relies on.
   */
  why: "start" | "second start" | "shared";
  /** For a start: how many functions it sets off. For the others: how many use it. */
  count: number;
  /** In how many files those are. */
  files: number;
}

const MAX_STOPS = 7;
const FAR = 1e6;
const MAX_STARTS = 80;
const MAX_CANDIDATES = 300;
/** How much a second start has to set off, next to the first one, to be worth a stop. */
const SECOND_SHARE = 0.25;
const SIDE_FOLDER = /(^|\/)(examples?|docs?|integration|scripts?|benchmarks?|demos?|fixtures?|tools|website)\/|\.config\.\w+$/;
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
  // Loading a file runs its top-level code, so a file also sets off the files it loads.
  const loadedBy = new Map<string, string[]>();
  for (const [file, targets] of view.graph.imports) for (const t of targets) loadedBy.set(t, [...(loadedBy.get(t) ?? []), file]);
  const isFile = (id: string) => get(id).kind === "module";
  const others = (id: string, ids: string[]) => ids.filter((n) => defs.has(n) && n !== id);
  const callers = (id: string) => others(id, (view.graph.in.get(id) ?? []).map((e) => e.from));
  const callees = (id: string) => others(id, (view.graph.out.get(id) ?? []).map((e) => e.to));
  const setsOff = (id: string) => (isFile(id) ? [...callees(id), ...others(id, view.graph.imports.get(id) ?? [])] : callees(id));
  const setOffBy = (id: string) => (isFile(id) ? others(id, loadedBy.get(id) ?? []) : callers(id));
  /** The functions that a start leads to. */
  const reach = (id: string) => new Map([...spread(id, setsOff)].filter(([n]) => !isFile(n)));
  const filesOf = (ids: string[]) => new Set(ids.map((n) => get(n).file)).size;

  const working = [...defs].filter((id) => setsOff(id).length);
  const isCommand = (id: string) => view.graph.commands.includes(id);
  const unused = working.filter((id) => !setOffBy(id).length || isCommand(id));
  /** Python calls `__init_subclass__` and the like by itself, so they say little about where the work starts. */
  const likely = (id: string) => (isCommand(id) ? 4 : 1) * (get(id).doc ? 1.3 : 1) * (view.graph.mains.includes(get(id).file) ? 2 : 1) * (isFile(id) && !START_NAME.test(get(id).name) ? 0.7 : 1) * (START_NAME.test(get(id).name) ? 1.5 : /^_/.test(get(id).name) && get(id).name !== "__call__" ? 0.3 : 1);
  /** Of two entry files, the one nearer the top is usually the main one. */
  const depth = (id: string) => 0.8 ** get(id).file.split("/").length;
  const starts = (unused.length ? unused : working)
    .sort((a, b) => likely(b) - likely(a) || setsOff(b).length - setsOff(a).length)
    .slice(0, MAX_STARTS)
    .map((id) => ({ id, reached: reach(id) }))
    .filter((s) => s.reached.size)
    .sort((a, b) => b.reached.size * likely(b.id) * depth(b.id) - a.reached.size * likely(a.id) * depth(a.id));
  if (!starts.length) return [];
  const { id: start, reached } = starts[0];
  // A server and its website don't load each other, so each has a start of its own.
  const programOf = programs(view.graph.imports);
  const second = starts.find((s) => programOf(get(s.id).file) !== programOf(get(start).file) && s.reached.size >= reached.size * SECOND_SHARE);

  // Small helpers are used everywhere but explain little. What matters both has users and gets work done.
  const weigh = (def: Def) => {
    const used = callers(def.id);
    const size = Math.min(1, (def.endLine - def.startLine) / 10);
    return Math.log2(1 + used.length + filesOf(used)) * Math.log2(1 + spread(def.id, callees).size + size) * (def.doc ? 1.3 : 1);
  };
  const ranked = [...defs]
    .filter((id) => id !== start && id !== second?.id && /function|method/.test(get(id).kind) && callers(id).length)
    // Following every function's calls takes long in a large project, so look closer at the most used ones only.
    .sort((a, b) => callers(b).length - callers(a).length || a.localeCompare(b))
    .slice(0, MAX_CANDIDATES)
    .filter((id) => !view.isInner(get(id)))
    .map((id) => ({ id, weight: weigh(get(id)) * (reached.has(id) || second?.reached.has(id) ? 1.5 : 1) }))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .map((r) => r.id);
  // One stop per file shows more of the project. Fill up with second ones only if there is room.
  const seen = new Set([start, second?.id ?? start].map((id) => get(id).file));
  const first = ranked.filter((id) => !seen.has(get(id).file) && seen.add(get(id).file));
  const picked = [...new Set([...first, ...ranked])].slice(0, MAX_STOPS - (second ? 2 : 1));
  // First what the first start leads to, from near to far, then the same for the second one.
  const distance = (id: string) => reached.get(id) ?? FAR + (second?.reached.get(id) ?? FAR);
  picked.sort((a, b) => distance(a) - distance(b));
  const shared = (ids: string[]) => ids.map((id): TourStop => ({ id, why: "shared", count: new Set(callers(id)).size, files: filesOf(callers(id)) }));
  const near = second ? picked.filter((id) => reached.has(id)) : picked;

  return [
    { id: start, why: "start", count: reached.size, files: filesOf([...reached.keys()]) },
    ...shared(near),
    ...(second ? [{ id: second.id, why: "second start" as const, count: second.reached.size, files: filesOf([...second.reached.keys()]) }] : []),
    ...shared(picked.filter((id) => !near.includes(id))),
  ];
}
