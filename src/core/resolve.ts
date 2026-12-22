import type { SourceFile } from "./analyze";
import type { Binding, Call, CodeGraph, Def, Edge, ImportRef, Member, Origin, ParsedFile, Scope, TypeRef } from "./model";
import { ModuleFinder } from "./modules";

type Value =
  | { t: "def"; def: Def }
  | { t: "instance"; cls: Def }
  | { t: "super"; cls: Def }
  | { t: "module"; file: ParsedFile }
  | { t: "object"; members: Map<string, Member> }
  /** Outside the project: a library, or a language built-in. */
  | { t: "external" }
  | { t: "unknown" };

const EXTERNAL: Value = { t: "external" };
const UNKNOWN: Value = { t: "unknown" };
const MAX_DEPTH = 12;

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
  const fileOf = new Map(files.map((f) => [f.scope, f]));

  const imports = new Map(files.map((f) => [f.path, [...new Set([...f.imports].map((s) => finder.find(f.path, s)))]
    .filter((p) => p !== null && p !== undefined && p !== f.path) as string[]]));
  const programOf = programs(imports);

  const methodsByName = new Map<string, Def[]>();
  for (const file of files) {
    for (const def of file.defs) {
      if (def.kind === "method") methodsByName.set(def.name, [...(methodsByName.get(def.name) ?? []), def]);
    }
  }

  function fileFor(scope: Scope): ParsedFile {
    while (scope.parent) scope = scope.parent;
    return fileOf.get(scope)!;
  }

  function importValue(ref: ImportRef, file: ParsedFile, depth: number): Value {
    const path = finder.find(file.path, ref.source);
    const target = path ? byPath.get(path)! : null;
    if (ref.imported === "*") {
      return target ? { t: "module", file: target } : EXTERNAL;
    }
    if (target) {
      const value = exportValue(target, ref.imported, depth + 1);
      if (value) return value;
    }
    // `from package import module`
    if (file.path.endsWith(".py")) {
      const joined = ref.source.endsWith(".") ? ref.source + ref.imported : `${ref.source}.${ref.imported}`;
      const submodule = finder.find(file.path, joined);
      if (submodule) return { t: "module", file: byPath.get(submodule)! };
    }
    return target || /^[.]/.test(ref.source) ? UNKNOWN : EXTERNAL;
  }

  function bindingValue(binding: Binding, file: ParsedFile, depth: number): Value {
    if (depth > MAX_DEPTH) return UNKNOWN;
    switch (binding.t) {
      case "def":
        return binding;
      case "object":
        return binding;
      case "self":
        return { t: "instance", cls: binding.cls };
      case "import":
        return importValue(binding.ref, file, depth);
      case "ref": {
        const value = lookup(binding.ref.path, binding.ref.scope, depth + 1);
        return value.t === "external" ? UNKNOWN : value;
      }
      case "local":
        if (binding.type) return instanceOf(binding.type, depth + 1);
        return binding.from ? resultOf(binding.from, depth + 1) : UNKNOWN;
    }
  }

  function exportValue(file: ParsedFile, name: string, depth: number): Value | null {
    if (depth > MAX_DEPTH) return null;
    const exported = file.exports.get(name);
    if (exported?.t === "alias") {
      const binding = file.scope.names.get(exported.name);
      return binding ? bindingValue(binding, file, depth) : null;
    }
    const binding = exported ?? file.scope.names.get(name);
    if (binding) return bindingValue(binding, file, depth);
    // `module.exports = require("./lib")` passes on everything from the other file.
    const main = file.exports.get("default");
    if (main?.t === "import" && main.ref.imported === "*" && name !== "default") {
      const value = importValue(main.ref, file, depth + 1);
      if (value.t === "module") return exportValue(value.file, name, depth + 1);
    }
    for (const source of file.starExports) {
      const path = finder.find(file.path, source);
      const value = path ? exportValue(byPath.get(path)!, name, depth + 1) : null;
      if (value) return value;
    }
    return null;
  }

  function instanceOf(type: TypeRef, depth: number): Value {
    const value = whole(lookup(type.path, type.scope, depth), depth);
    if (value.t === "def") return value.def.cls ? { t: "instance", cls: value.def } : UNKNOWN;
    // `Session()` from a library makes a library object, but `current.get()` could return anything.
    const isClass = /^[A-Z]/.test(type.path[type.path.length - 1]);
    return value.t === "external" && isClass ? EXTERNAL : UNKNOWN;
  }

  /** What comes out of calling a function. A library's function gives something of that library. */
  function resultOf(origin: Origin, depth: number): Value {
    if (depth > MAX_DEPTH) return UNKNOWN;
    const value = whole(lookup(origin.path, origin.scope, depth), depth);
    if (value.t === "external") return origin.passesOn ? UNKNOWN : EXTERNAL;
    const result = value.t === "def" && origin.direct ? value.def.result : undefined;
    if (!result) return UNKNOWN;
    const made = memberValue(result, depth);
    return origin.part ? member(made, origin.part, depth + 1) : made;
  }

  function memberValue(found: Member, depth: number): Value {
    if ("path" in found) return lookup(found.path, found.scope, depth + 1);
    return "members" in found ? { t: "object", members: found.members } : { t: "def", def: found };
  }

  /** `const load = require("./load"); load()` uses what the module exports as a whole. */
  function whole(value: Value, depth: number): Value {
    for (let i = 0; value.t === "module" && i < MAX_DEPTH; i++) value = exportValue(value.file, "default", depth + 1) ?? UNKNOWN;
    return value;
  }

  function classMember(cls: Def, name: string, depth: number, skipOwn = false): Value {
    const own = skipOwn ? undefined : cls.cls!.members.get(name);
    if (own) return { t: "def", def: own };
    const type = skipOwn ? undefined : cls.cls!.attrTypes.get(name);
    if (type) return instanceOf(type, depth + 1);
    let result: Value = UNKNOWN;
    if (depth > MAX_DEPTH) return result;
    for (const base of cls.cls!.bases) {
      const value = whole(lookup(base.path, base.scope, depth + 1), depth);
      if (value.t === "external") result = EXTERNAL;
      if (value.t !== "def" || !value.def.cls || value.def === cls) continue;
      const found = classMember(value.def, name, depth + 1);
      if (found.t !== "unknown") return found;
    }
    return result;
  }

  function member(value: Value, name: string, depth: number): Value {
    switch (value.t) {
      case "module": {
        const exported = exportValue(value.file, name, depth + 1);
        if (exported) return exported;
        const dir = value.file.path.match(/^(.*)\/__init__\.py$/)?.[1];
        const sub = dir && (byPath.get(`${dir}/${name}.py`) ?? byPath.get(`${dir}/${name}/__init__.py`));
        if (sub) return { t: "module", file: sub };
        // `const app = require("./app"); app.use()`, where `module.exports = app`.
        const main = value.file.exports.get("default");
        const inner = main && main.t !== "import" ? exportValue(value.file, "default", depth + 1) : null;
        return inner && inner.t !== "module" ? member(inner, name, depth + 1) : UNKNOWN;
      }
      case "object": {
        const found = value.members.get(name);
        if (!found) return UNKNOWN;
        return memberValue(found, depth);
      }
      case "def":
        return value.def.cls ? classMember(value.def, name, depth) : UNKNOWN;
      case "instance":
        return classMember(value.cls, name, depth);
      case "super":
        return classMember(value.cls, name, depth, true);
      default:
        return value;
    }
  }

  function head(name: string, scope: Scope, depth: number): Value {
    if (name === "this" || name === "super") {
      let s: Scope | null = scope;
      while (s && s.thisClass === undefined) s = s.parent;
      if (!s?.thisClass) return UNKNOWN;
      return { t: name === "this" ? "instance" : "super", cls: s.thisClass };
    }
    const source = name.match(/^require\((.*)\)$/)?.[1];
    if (source !== undefined) return importValue({ source, imported: "*" }, fileFor(scope), depth);
    for (let s: Scope | null = scope; s; s = s.parent) {
      // Methods don't see names from their class body without `self.` or `this.`.
      if (s.kind === "class" && s !== scope) continue;
      const binding = s.names.get(name);
      if (binding) return bindingValue(binding, fileFor(s), depth);
    }
    const file = fileFor(scope);
    for (const source of file.starExports) {
      const path = finder.find(file.path, source);
      const value = path && file.path.endsWith(".py") ? exportValue(byPath.get(path)!, name, depth + 1) : null;
      if (value) return value;
    }
    return EXTERNAL;
  }

  function lookup(path: string[], scope: Scope, depth = 0): Value {
    if (depth > MAX_DEPTH) return UNKNOWN;
    let value: Value | null = null;
    let used = 1;
    // `import a.b` binds the dotted name "a.b".
    const names = fileFor(scope).scope.names;
    for (let n = path.length - 1; n > 1; n--) {
      const binding = names.get(path.slice(0, n).join("."));
      if (binding?.t === "import") {
        value = bindingValue(binding, fileFor(scope), depth);
        used = n;
        break;
      }
    }
    value ??= head(path[0], scope, depth);
    for (const name of path.slice(used)) value = member(value, name, depth + 1);
    return value;
  }

  function target(call: Call): { def: Def; certain: boolean; handoff?: boolean } | "external" | "unplaced" {
    let value: Value;
    if (call.path[0] === "?") {
      const { headType, headFrom } = call;
      value = headType ? instanceOf(headType, 0)
        : headFrom ? resultOf(headFrom, 0) : UNKNOWN;
      for (const name of call.path.slice(1)) value = member(value, name, 0);
    } else value = lookup(call.path, call.scope);

    value = whole(value, 0);
    // Many values are handed over, but only functions can be called later.
    if (call.handoff) return value.t === "def" && value.def.kind !== "class"
      ? { def: value.def, certain: true, handoff: !value.def.isProperty } : "external";
    if (value.t === "def") return { def: value.def, certain: true };
    // `cls()` in a class method, or `super()` in a constructor.
    if (value.t === "instance" && call.path.length === 1) return { def: value.cls, certain: true };
    if (value.t === "super") {
      const base = value.cls.cls!.bases[0];
      const cls = base ? whole(lookup(base.path, base.scope), 0) : UNKNOWN;
      return cls.t === "def" ? { def: cls.def, certain: true } : "external";
    }
    if (value.t === "external") return "external";

    const name = call.path[call.path.length - 1];
    if (call.path.length === 1) return name === "?" ? "external" : "unplaced";
    if (BUILTIN_METHODS.has(name)) return "external";
    // A function that calls its own name on something else passes the work on.
    // An object can only get here from code that runs in the same program, so not from a web page to its server.
    const candidates = (methodsByName.get(name) ?? [])
      .filter((d) => d !== call.from)
      .filter((d) => isTestFile(call.from.file) || programOf(d.file) === programOf(call.from.file));
    const outsideTests = candidates.filter((d) => !isTestFile(d.file));
    if (outsideTests.length === 1) return { def: outsideTests[0], certain: false };
    // Only tests call helpers that are defined in tests.
    if (!outsideTests.length && !isTestFile(call.from.file)) return "external";
    if (candidates.length === 1) return { def: candidates[0], certain: false };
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
    const key = `${call.from.id}\n${result.def.id}`;
    const existing = seen.get(key);
    if (existing) {
      if (!existing.lines.includes(call.line)) existing.lines.push(call.line);
      existing.certain ||= result.certain;
      existing.handoff &&= !!result.handoff;
      continue;
    }
    const edge: Edge = { from: call.from.id, to: result.def.id, certain: result.certain, handoff: !!result.handoff, lines: [call.line] };
    seen.set(key, edge);
    graph.edges.push(edge);
    push(graph.out, edge.from, edge);
    push(graph.in, edge.to, edge);
  }
  return graph;
}
