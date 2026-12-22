/** Works out what a name or an expression stands for, by following it through variables, files, classes and results. */

import type { Binding, Def, Flow, ImportRef, Member, ParsedFile, Scope, TypeRef } from "./model";
import type { ModuleFinder } from "./modules";

export type Value =
  | { t: "def"; def: Def }
  | { t: "instance"; cls: Def }
  | { t: "super"; cls: Def }
  | { t: "module"; file: ParsedFile }
  | { t: "object"; members: Map<string, Member> }
  /** Several things: a list, a set, or a map with `each` key and its `value`. */
  | { t: "many"; each: () => Value; value?: () => Value }
  /** A fixed row of different things, such as the key and value of a map's entry. */
  | { t: "row"; parts: (() => Value)[] }
  /** A method of a collection, such as `users.get`. */
  | { t: "way"; of: Value; name: string }
  /** A function that only its type is known of: `(user: User) => Reply`. */
  | { t: "signature"; type: TypeRef }
  | { t: "either"; options: Value[] }
  /** Outside the project: a library, or a language built-in. */
  | { t: "external" }
  | { t: "unknown" };

export const EXTERNAL: Value = { t: "external" };
export const UNKNOWN: Value = { t: "unknown" };
const MAX_DEPTH = 12;
const MAX_OPTIONS = 8;
/** How many results may depend on each other before we give up. */
const MAX_NESTING = 80;

const LIST = /^(list|List|Sequence|MutableSequence|Iterable|Iterator|AsyncIterable|AsyncIterator|Generator|AsyncGenerator|IterableIterator|Collection|Container|set|Set|MutableSet|AbstractSet|FrozenSet|frozenset|deque|Deque|Array|ReadonlyArray|ReadonlySet|WeakSet|KeysView|ValuesView)$/;
const MAP = /^(dict|Dict|Mapping|MutableMapping|defaultdict|DefaultDict|OrderedDict|Map|ReadonlyMap|WeakMap|WeakKeyDictionary|WeakValueDictionary|Record)$/;
const SAME = /^(copy|slice|filter|concat|reverse|toReversed|sort|toSorted|splice|toSpliced|union|difference|intersection|flat|add|__iter__|__copy__)$/;
/** Library things that hold one thing of ours: `ContextVar[Session]`. */
const HOLDER = /^(ContextVar|Queue|SimpleQueue|LifoQueue|PriorityQueue|Future|Task|WeakRef|MutableRefObject|RefObject|ShallowRef|Ref)$/;
const ONE = /^(get|get_nowait|result|deref|pop|popleft|popitem|setdefault|shift|at|find|findLast|next|__getitem__)$/;

export interface Values {
  lookup(path: string[], scope: Scope): Value;
  follow(flow: Flow): Value;
  member(value: Value, name: string): Value;
  /** What reading something gives. That is the result of a property, and not the property itself. */
  used(value: Value): Value;
  /** A module that is used as a value stands for its main export. */
  whole(value: Value): Value;
}

export function makeValues(byPath: Map<string, ParsedFile>, finder: ModuleFinder): Values {
  const fileOf = new Map([...byPath.values()].map((f) => [f.scope, f]));
  const known = new WeakMap<Flow | Def, Value>();
  let nesting = 0;

  /** Works something out once. Whatever depends on itself is unknown. */
  function once(key: Flow | Def, work: () => Value): Value {
    const before = known.get(key);
    if (before) return before;
    if (nesting > MAX_NESTING) return UNKNOWN;
    known.set(key, UNKNOWN);
    nesting++;
    const value = work();
    nesting--;
    known.set(key, value);
    return value;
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
        const value = find(binding.ref.path, binding.ref.scope, depth + 1);
        return value.t === "external" ? UNKNOWN : value;
      }
      case "local":
        return binding.flow ? follow(binding.flow) : UNKNOWN;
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

  /** Something of a written type. */
  function instanceOf(type: TypeRef, depth: number): Value {
    if (type.options) return either(type.options.map((o) => instanceOf(o, depth + 1)));
    if (type.path[0] === "=>") return { t: "signature", type };
    const name = type.path[type.path.length - 1];
    if (name === "?") return UNKNOWN;
    const { args = [] } = type;
    const part = (i: number) => () => (args[i] ? instanceOf(args[i], depth + 1) : UNKNOWN);
    const value = whole(find(type.path, type.scope, depth));
    if (value.t === "def") return value.def.cls ? { t: "instance", cls: value.def } : UNKNOWN;
    // A type variable that stands for something known, or another name for a type.
    if (value.t === "instance" || value.t === "either" || value.t === "many" || value.t === "signature" || value.t === "object") return value;
    if (value.t !== "external") return UNKNOWN;
    if (args.length) {
      if (/^(tuple|Tuple)$/.test(name)) return args[1]?.path[0] === undefined || args.length < 2 ? { t: "many", each: part(0) } : { t: "row", parts: args.map((_, i) => part(i)) };
      if (HOLDER.test(name) || LIST.test(name)) return { t: "many", each: part(0) };
      if (MAP.test(name)) return { t: "many", each: part(0), value: part(1) };
      if (/^([Tt]ype)$/.test(name)) return whole(find(args[0].path, args[0].scope, depth + 1));
    }
    // `Session()` from a library makes a library object, but `current.get()` could return anything.
    return /^[A-Z]/.test(name) ? EXTERNAL : UNKNOWN;
  }

  function either(all: Value[]): Value {
    const options = all.flatMap((v) => (v.t === "either" ? v.options : [v]));
    const ours = options.filter((v) => v.t !== "external" && v.t !== "unknown");
    if (ours.length === 1) return ours[0];
    // One of fifty handlers is not worth fifty lines, and picking some of them would mislead.
    if (ours.length > MAX_OPTIONS) return UNKNOWN;
    if (ours.length) return { t: "either", options: ours };
    return options.every((v) => v.t === "external") && options.length ? EXTERNAL : UNKNOWN;
  }

  /** What an expression gives. */
  function follow(flow: Flow): Value {
    switch (flow.f) {
      case "library":
        return EXTERNAL;
      case "shape":
        return { t: "object", members: flow.members };
      default:
        return once(flow, () => work(flow));
    }
  }

  function work(flow: Flow): Value {
    switch (flow.f) {
      case "name":
        return used(find(flow.path, flow.scope));
      case "type":
        return instanceOf(flow.type, 0);
      case "call": {
        const value = whole(follow(flow.fn));
        if (value.t === "external") return flow.loose ? UNKNOWN : EXTERNAL;
        return called(value);
      }
      case "member":
        return used(member(follow(flow.of), flow.name, 0));
      case "each":
        return eachOf(follow(flow.of), flow.at);
      case "list":
        return { t: "many", each: () => either(flow.of.map(follow)) };
      case "map":
        return { t: "many", each: () => UNKNOWN, value: () => either(flow.of.map(follow)) };
      case "either":
        return either(flow.of.map(follow));
      case "given": {
        const signature = paramType(whole(follow(flow.fn)), flow.arg);
        const type = signature?.path[0] === "=>" ? signature.takes?.[flow.at] : undefined;
        if (type) return instanceOf(type, 0);
        const receiver = whole(follow(flow.fn));
        // `users.map((user) => ...)` hands over each one.
        if (receiver.t !== "way") return UNKNOWN;
        if (/^(reduce|reduceRight)$/.test(receiver.name)) return flow.at === 1 ? eachOf(receiver.of) : UNKNOWN;
        if (/^(sort|toSorted)$/.test(receiver.name)) return eachOf(receiver.of);
        const isMap = receiver.of.t === "many" && !!receiver.of.value;
        return flow.at === 0 ? eachOf(receiver.of, isMap ? "value" : undefined) : isMap && flow.at === 1 ? eachOf(receiver.of, "key") : UNKNOWN;
      }
      default:
        return follow(flow);
    }
  }

  /** The written type of a function's parameter. */
  function paramType(value: Value, index: number): TypeRef | undefined {
    if (value.t === "signature") return value.type.takes?.[index];
    if (value.t !== "def") return undefined;
    const maker = value.def.cls ? classMember(value.def, "constructor", 0) : value;
    const type = maker.t === "def" ? maker.def.takes?.[index] : undefined;
    // The function can be one of several options: `next?: Observer | ((value: T) => void)`.
    return type?.options?.find((o) => o.path[0] === "=>") ?? type;
  }

  function eachOf(value: Value, at?: "key" | "value" | number): Value {
    if (value.t === "either") return either(value.options.map((o) => eachOf(o, at)));
    if (value.t === "row") return typeof at === "number" ? value.parts[at]?.() ?? UNKNOWN : either(value.parts.map((p) => p()));
    if (value.t === "many") return at === "value" && value.value ? value.value() : value.each();
    if (value.t === "instance") {
      const special = (of: Value, name: string) => {
        const found = of.t === "instance" ? classMember(of.cls, name, 0) : UNKNOWN;
        return found.t === "def" ? called(found) : UNKNOWN;
      };
      const over = special(value, "__iter__");
      if (over.t === "many") return over.each();
      return either(["__next__", "__getitem__"].map((name) => special(name === "__next__" && over.t === "instance" ? over : value, name)));
    }
    return value.t === "external" ? EXTERNAL : UNKNOWN;
  }

  /** What comes out of calling something. */
  function called(value: Value): Value {
    switch (value.t) {
      case "def": {
        const { def } = value;
        if (def.cls && def.kind === "class") return { t: "instance", cls: def };
        return once(def, () => (def.result ? memberValue(def.result) : def.returns ? follow(def.returns) : UNKNOWN));
      }
      case "signature":
        return value.type.gives ? instanceOf(value.type.gives, 0) : UNKNOWN;
      case "either":
        return either(value.options.map(called));
      case "way": {
        const { of, name } = value;
        if (of.t !== "many") return UNKNOWN;
        if (SAME.test(name)) return of;
        if (ONE.test(name)) return of.value ? of.value() : of.each();
        if (name === "values") return { t: "many", each: of.value ?? of.each };
        if (name === "keys") return { t: "many", each: of.value ? of.each : () => UNKNOWN };
        if (/^(items|entries)$/.test(name)) return { t: "many", each: () => ({ t: "row", parts: [of.value ? of.each : () => UNKNOWN, of.value ?? of.each] }) };
        return UNKNOWN;
      }
      case "instance": {
        const call = classMember(value.cls, "__call__", 0);
        return call.t === "def" ? called(call) : value;
      }
      default:
        return UNKNOWN;
    }
  }

  /** Reading a property runs it, so what counts from there is its result. */
  const used = (value: Value): Value => (value.t === "def" && value.def.isProperty ? called(value) : value);

  function memberValue(found: Member): Value {
    if ("f" in found) return follow(found);
    return "members" in found ? { t: "object", members: found.members } : { t: "def", def: found };
  }

  /** `const load = require("./load"); load()` uses what the module exports as a whole. */
  function whole(value: Value): Value {
    for (let i = 0; value.t === "module" && i < MAX_DEPTH; i++) value = exportValue(value.file, "default", 1) ?? UNKNOWN;
    return value;
  }

  function classMember(cls: Def, name: string, depth: number, skipOwn = false): Value {
    const own = skipOwn ? undefined : cls.cls!.members.get(name);
    if (own) return { t: "def", def: own };
    const attribute = skipOwn ? undefined : cls.cls!.attrs.get(name);
    if (attribute) return follow(attribute);
    let result: Value = UNKNOWN;
    if (depth > MAX_DEPTH) return result;
    for (const base of cls.cls!.bases) {
      const value = whole(find(base.path, base.scope, depth + 1));
      if (value.t === "external") result = EXTERNAL;
      if (value.t !== "def" || !value.def.cls || value.def === cls) continue;
      const found = classMember(value.def, name, depth + 1);
      // A library's class may have it, but another base of ours comes first.
      if (found.t === "external") result = EXTERNAL;
      else if (found.t !== "unknown") return found;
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
        if (found) return memberValue(found);
        // `{ ...checks, email }` also holds everything that `checks` does. What comes last counts.
        for (const [key, spread] of depth > MAX_DEPTH ? [] : [...value.members].reverse()) {
          const inner = key.startsWith("...") ? member(memberValue(spread), name, depth + 1) : UNKNOWN;
          if (inner.t !== "unknown" && inner.t !== "external") return inner;
        }
        return UNKNOWN;
      }
      case "def":
        return value.def.cls ? classMember(value.def, name, depth) : UNKNOWN;
      case "instance":
        return classMember(value.cls, name, depth);
      case "super":
        return classMember(value.cls, name, depth, true);
      case "many":
      case "row":
        // `const box = useRef<Box>()` keeps it in `box.current`.
        return name === "current" && value.t === "many" ? value.each() : { t: "way", of: value, name };
      case "either": {
        // Any of them can turn up here, but only some have this member.
        const found = value.options.map((o) => member(o, name, depth + 1)).filter((v) => v.t !== "unknown" && v.t !== "external");
        return found.length ? either(found) : UNKNOWN;
      }
      case "way":
      case "signature":
        return UNKNOWN;
      default:
        return value;
    }
  }

  function head(name: string, scope: Scope, depth: number): Value {
    if (name === "this" || name === "super" || name === "Self") {
      let s: Scope | null = scope;
      while (s && s.thisClass === undefined) s = s.parent;
      if (s?.thisObject && name === "this") return { t: "object", members: s.thisObject };
      if (!s?.thisClass) return UNKNOWN;
      return { t: name === "super" ? "super" : "instance", cls: s.thisClass };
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

  function find(path: string[], scope: Scope, depth = 0): Value {
    if (depth > MAX_DEPTH || !path.length) return UNKNOWN;
    let value: Value | null = null;
    let from = 1;
    // `import a.b` binds the dotted name "a.b".
    const names = fileFor(scope).scope.names;
    for (let n = path.length - 1; n > 1; n--) {
      const binding = names.get(path.slice(0, n).join("."));
      if (binding?.t === "import") {
        value = bindingValue(binding, fileFor(scope), depth);
        from = n;
        break;
      }
    }
    value ??= head(path[0], scope, depth);
    for (const name of path.slice(from)) value = member(used(value), name, depth + 1);
    return value;
  }

  return { lookup: (path, scope) => find(path, scope), follow, member: (value, name) => member(used(value), name, 0), used, whole };
}
