import type { SourceFile } from "./analyze";
import type { Call, CodeGraph, Def, Edge, ParsedFile } from "./model";
import { ModuleFinder } from "./modules";
import { makeValues, UNKNOWN, type Value } from "./values";

/** Methods of built-in types. A project method with the same name is no evidence of a link. */
const BUILTIN_METHODS = new Set(
  ("add append apply bind blur call catch clear click close concat copy count decode delete encode endswith entries every exec " +
    "extend filter finally find findIndex flat flatMap flush focus forEach format get has includes index indexOf insert items " +
    "join keys length log lower lstrip map match off on once open parse patch pop post push put query read readline reduce remove replace reverse rstrip " +
    "search select set setdefault shift slice some sort splice split start startswith stop strip test then toString trim " +
    "update upper values write").split(" "),
);

export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|__mocks__|specs?|e2e|cypress|playwright)\/|(^|\/)(test_[^/]*|conftest)\.py$|_test\.py$/.test(path)
    || /(\.(test|spec|unit|integration|int|e2e|cy)|[-_]test|(^|\/)tests?([-_][^/]*)?)\.[cm]?[jt]sx?$/.test(path);
}

/**
 * Splits a project into programs: groups of files that load each other. Returns the group of a file.
 * Tests don't count, because one test can load both a web page and its server.
 */
export function programs(imports: Map<string, string[]>): (file: string) => string {
  const parent = new Map<string, string>();
  const top = (file: string): string => {
    let at = file;
    while (parent.has(at)) at = parent.get(at)!;
    if (at !== file) parent.set(file, at);
    return at;
  };
  for (const [file, targets] of imports) {
    if (isTestFile(file)) continue;
    for (const target of targets) if (top(target) !== top(file)) parent.set(top(target), top(file));
  }
  return top;
}

/** Links every call to the definition it reaches. */
export function buildGraph(files: ParsedFile[], configs: SourceFile[] = []): CodeGraph {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const finder = new ModuleFinder(byPath.keys(), configs);
  const values = makeValues(byPath, finder);

  const imports = new Map(files.map((f) => [f.path, [...new Set([...f.imports].map((s) => finder.find(f.path, s)))]
    .filter((p) => p !== null && p !== undefined && p !== f.path) as string[]]));
  const programOf = programs(imports);

  const methodsByName = new Map<string, Def[]>();
  for (const file of files) {
    for (const def of file.defs) {
      if (def.kind === "method") methodsByName.set(def.name, [...(methodsByName.get(def.name) ?? []), def]);
    }
  }

  /** The names of everything that runs when it is only read. */
  const properties = new Set(files.flatMap((f) => f.defs.filter((d) => d.isProperty).map((d) => d.name)));

  interface Target {
    defs: Def[];
    certain: boolean;
    handoff?: boolean;
  }

  /** What a value runs when it is called. */
  function runs(value: Value): Def[] | "external" | "unknown" {
    value = values.whole(value);
    switch (value.t) {
      case "def":
        return [value.def];
      case "instance":
        return value.cls.cls?.members.has("__call__") ? [value.cls.cls.members.get("__call__")!] : "unknown";
      case "either": {
        const found = value.options.map(runs).filter((r) => typeof r !== "string").flat();
        return found.length ? [...new Set(found)] : "unknown";
      }
      case "external":
      // The function was given by someone else, or belongs to a list or a map.
      case "way":
      case "signature":
      case "many":
      case "row":
        return "external";
      default:
        return "unknown";
    }
  }

  function target(call: Call): Target | "external" | "unplaced" {
    const name = call.path[call.path.length - 1];
    if (call.read && !properties.has(name)) return "external";
    const { flow } = call;
    const found = !flow ? (call.path[0] === "?" ? UNKNOWN : values.lookup(call.path, call.scope))
      : call.read && flow.f === "member" ? values.member(values.follow(flow.of), flow.name) : values.follow(flow);

    if (call.read) {
      const read = (found.t === "either" ? found.options : [found]).flatMap((v) => (v.t === "def" && v.def.isProperty ? [v.def] : []));
      return read.length ? { defs: read, certain: true } : "external";
    }
    const value = values.whole(call.handoff ? found : values.used(found));
    // Many values are handed over, but only functions can be called later.
    if (call.handoff) return value.t === "def" && value.def.kind !== "class"
      ? { defs: [value.def], certain: true, handoff: !value.def.isProperty } : "external";
    // `cls()` in a class method, or `super()` in a constructor.
    if (value.t === "instance" && call.path.length === 1 && call.path[0] !== "?") return { defs: [value.cls], certain: true };
    if (value.t === "super") {
      const base = value.cls.cls!.bases[0];
      const cls = base ? values.whole(values.lookup(base.path, base.scope)) : UNKNOWN;
      return cls.t === "def" ? { defs: [cls.def], certain: true } : "external";
    }
    const defs = runs(value);
    if (defs === "external") return "external";
    if (defs !== "unknown") return { defs, certain: true };

    if (call.path.length === 1) return name === "?" ? "external" : "unplaced";
    if (BUILTIN_METHODS.has(name)) return "external";
    // A function that calls its own name on something else passes the work on.
    // An object can only get here from code that runs in the same program, so not from a web page to its server.
    const candidates = (methodsByName.get(name) ?? [])
      .filter((d) => d !== call.from)
      .filter((d) => isTestFile(call.from.file) || programOf(d.file) === programOf(call.from.file));
    const outsideTests = candidates.filter((d) => !isTestFile(d.file));
    if (outsideTests.length === 1) return { defs: outsideTests, certain: false };
    // Only tests call helpers that are defined in tests.
    if (!outsideTests.length && !isTestFile(call.from.file)) return "external";
    if (candidates.length === 1) return { defs: candidates, certain: false };
    return candidates.length > 1 ? "unplaced" : "external";
  }

  const graph: CodeGraph = {
    defs: new Map(files.flatMap((f) => f.defs.map((d) => [d.id, d] as const))),
    edges: [],
    out: new Map(),
    in: new Map(),
    unplaced: new Map(),
    files: files.map((f) => f.path).sort(),
    mains: finder.mains(),
    commands: [...new Set(finder.commands().map(({ file, name }) => files.find((f) => f.path === file)!.defs.find((d) => d.qualname === name)?.id ?? file))],
    imports,
    filesWithErrors: files.filter((f) => f.hasSyntaxErrors).map((f) => f.path),
  };
  const seen = new Map<string, Edge>();
  const push = <T>(map: Map<string, T[]>, key: string, item: T) => {
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };

  for (const call of files.flatMap((f) => f.calls)) {
    const result = target(call);
    if (result === "external") continue;
    if (result === "unplaced") {
      push(graph.unplaced, call.from.id, { name: call.path.filter((p) => !/[?(]/.test(p)).join("."), line: call.line });
      continue;
    }
    for (const def of result.defs) {
      const key = `${call.from.id}\n${def.id}`;
      const existing = seen.get(key);
      if (existing) {
        if (!existing.lines.includes(call.line)) existing.lines.push(call.line);
        existing.certain ||= result.certain;
        existing.handoff &&= !!result.handoff;
        continue;
      }
      const edge: Edge = { from: call.from.id, to: def.id, certain: result.certain, handoff: !!result.handoff, lines: [call.line] };
      seen.set(key, edge);
      graph.edges.push(edge);
      push(graph.out, edge.from, edge);
      push(graph.in, edge.to, edge);
    }
  }
  return graph;
}
