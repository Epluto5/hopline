import type { Node } from "web-tree-sitter";
import { bindLocal, bindRef, FileBuilder, mixed, newScope, setName, type Context } from "./builder";
import { commentAbove } from "./facts";
import { moduleName, type Def, type Flow, type Member, type ParsedFile, type Scope } from "./model";
import { readDocTypes, readType } from "./types";

const field = (node: Node, name: string) => node.childForFieldName(name);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);
/** Wrappers whose result is still "the function": `const Row = memo(() => ...)`, `const save = db.transaction(() => ...)`. */
const FUNCTION_WRAPPERS =
  /^(memo|memoize\w*|forwardRef|useCallback|useEvent|useEffectEvent|useMemoizedFn|observer|debounce|throttle|once|cache|curry|action|transaction|middy|define\w*Handler|(async|catch|with)[A-Z]\w*|wrap([A-Z]\w*)?)$/;
/** Ways to run a function that is wrapped in a database transaction. */
const TRANSACTION_MODES = /^(immediate|exclusive|deferred)$/;
/** Their result may well be something from this project: `Object.create(app)`, `useContext(Api)`. */
const PASSES_ON = /^(Object|use[A-Z]\w*)$/;

function unwrap(node: Node): Node {
  while (["parenthesized_expression", "non_null_expression", "as_expression", "satisfies_expression", "await_expression"].includes(node.type)) {
    node = node.namedChildren[0];
  }
  return node;
}

/** Splits a name such as `cart.items.add` into its parts. A part without a name becomes "?". */
function pathOf(raw: Node): string[] {
  const node = unwrap(raw);
  switch (node.type) {
    case "identifier":
    case "type_identifier":
    case "this":
    case "super":
      return [node.text];
    case "member_expression":
      return [...pathOf(field(node, "object")!), field(node, "property")!.text];
    case "nested_type_identifier":
    case "nested_identifier":
      return node.text.split(".");
    case "call_expression": {
      // `require("./db").save()` names what it calls as clearly as an import does.
      const source = moduleSource(node);
      return [source === null ? "?" : moduleName(source)];
    }
    default:
      return ["?"];
  }
}

const named = (path: string[], scope: Scope): Flow | undefined => (path.includes("?") ? undefined : { f: "name", path, scope });

const either = (flows: (Flow | undefined)[]): Flow | undefined => {
  const of = flows.filter((f) => f !== undefined);
  return of.length > 1 ? { f: "either", of } : of[0];
};

/** Reads a written type: `Foo`, `ns.Foo<T>`, `Foo[] | null`, or `{ foo: Foo }`. */
function typed(raw: Node | null | undefined, scope: Scope): Flow | undefined {
  const node = raw?.type === "type_annotation" ? raw.namedChildren[0] : raw;
  if (!node) return undefined;
  if (node.type === "object_type" || node.type === "interface_body") {
    const members = new Map<string, Member>();
    for (const child of node.namedChildren) {
      const name = field(child, "name")?.text;
      const flow = child.type === "property_signature" ? typed(field(child, "type"), scope) : undefined;
      if (name && flow) members.set(name, flow);
    }
    return members.size ? { f: "shape", members } : undefined;
  }
  const type = readType(node.text, scope);
  return type && { f: "type", type };
}

/** Where the value of an expression comes from. */
function flowOf(raw: Node | null, scope: Scope): Flow | undefined {
  if (!raw || /^(null|undefined)$/.test(raw.text)) return undefined;
  if (raw.type === "as_expression" || raw.type === "satisfies_expression") {
    const [value, type] = raw.namedChildren;
    return (type && typed(type, scope)) ?? flowOf(value, scope);
  }
  const node = unwrap(raw);
  if (node.id !== raw.id) return flowOf(raw.namedChildren[0], scope);
  switch (node.type) {
    case "identifier":
    case "this":
    case "super":
      return named([node.text], scope);
    case "member_expression": {
      const path = named(pathOf(node), scope);
      const of = path ? undefined : flowOf(field(node, "object"), scope);
      return path ?? (of && { f: "member", of, name: field(node, "property")!.text });
    }
    case "subscript_expression": {
      const of = flowOf(field(node, "object"), scope);
      const index = field(node, "index");
      return of && (index?.type === "string" ? { f: "member", of, name: unquote(index) } : { f: "each", of, at: "value" });
    }
    case "new_expression": {
      const maker = field(node, "constructor")!;
      if (pathOf(maker).includes("?")) return undefined;
      const type = readType(`${maker.text}${field(node, "type_arguments")?.text ?? ""}`, scope);
      return type && { f: "type", type };
    }
    case "call_expression": {
      const source = moduleSource(node);
      if (source !== null) return { f: "name", path: [moduleName(source)], scope };
      const callee = field(node, "function")!;
      const [first] = field(node, "arguments")?.namedChildren ?? [];
      if (/^(Array\.from|structuredClone|Object\.freeze)$/.test(callee.text) && first) return flowOf(first, scope);
      if (callee.text === "Object.values" && first) {
        const of = flowOf(first, scope);
        return of && { f: "list", of: [{ f: "each", of, at: "value" }] };
      }
      const fn = flowOf(callee, scope);
      return fn && { f: "call", fn, loose: pathOf(callee).some((p) => PASSES_ON.test(p)) };
    }
    case "array":
      return {
        f: "list", of: node.namedChildren.map((n): Flow | undefined => {
          const of = flowOf(n.type === "spread_element" ? n.namedChildren[0] : n, scope);
          return of && n.type === "spread_element" ? { f: "each", of } : of;
        }).filter((f) => f !== undefined),
      };
    case "ternary_expression":
      return either([flowOf(field(node, "consequence"), scope), flowOf(field(node, "alternative"), scope)]);
    case "binary_expression": {
      const operator = field(node, "operator")!.text;
      if (operator === "&&") return flowOf(field(node, "right"), scope);
      return operator === "||" || operator === "??" ? either([flowOf(field(node, "left"), scope), flowOf(field(node, "right"), scope)]) : undefined;
    }
    case "assignment_expression":
      return flowOf(field(node, "right"), scope);
    case "string":
    case "template_string":
    case "regex":
    case "number":
      return { f: "library" };
    default:
      return undefined;
  }
}

/** Splits `a = b = value` into its targets and the final value. */
function assignmentChain(node: Node): { targets: Node[]; value: Node } {
  const targets: Node[] = [];
  while (node.type === "assignment_expression") {
    targets.push(field(node, "left")!);
    node = field(node, "right")!;
  }
  return { targets, value: node };
}

/** The names in `export { a, b as c }`, without the comments between them. */
const specifiers = (clause: Node) => clause.namedChildren.filter((n) => n.type === "export_specifier");

const isModuleExports = (node: Node) => node.text === "module.exports";

const unquote = (node: Node) => node.text.slice(1, -1);

/** The module that `require("./db")` or `await import("./db")` loads. */
function moduleSource(raw: Node | null): string | null {
  const node = raw && unwrap(raw);
  if (node?.type !== "call_expression" || !/^(require|import)$/.test(field(node, "function")!.text)) return null;
  const arg = field(node, "arguments")?.namedChildren[0];
  return arg?.type === "string" ? unquote(arg) : null;
}

/** Everything that a function returns. */
function returned(body: Node | null): Node[] {
  if (body?.type !== "statement_block") return body ? [body] : [];
  const values: Node[] = [];
  const collect = (node: Node) => {
    for (const child of node.namedChildren) {
      if (child.type === "return_statement") {
        if (child.namedChildCount) values.push(child.namedChildren[0]);
      // Functions and methods inside have returns of their own.
      } else if (!field(child, "body") || /^(for|while|do|if|labeled)/.test(child.type)) collect(child);
    }
  };
  collect(body);
  return values;
}

/** What a wrapper such as `memo(...)` receives. `await wrapper(...)` is a result, not a function. */
function wrapped(node: Node): Node[] {
  if (node.type !== "call_expression" || node.parent?.type === "await_expression") return [];
  const name = field(node, "function")!.text.split(".").pop()!;
  if (!FUNCTION_WRAPPERS.test(name)) return [];
  const args = field(node, "arguments")?.namedChildren ?? [];
  // Libraries whose transactions take an async function run it at once.
  return name === "transaction" ? args.filter((a) => a.children[0]?.type !== "async") : args;
}

/** The function behind a value, looking through wrappers such as `memo(...)`. */
function functionValue(raw: Node | null): Node | null {
  if (!raw) return null;
  const node = unwrap(raw);
  if (FUNCTION_VALUES.has(node.type)) return node;
  for (const arg of wrapped(node)) {
    const fn = functionValue(arg);
    if (fn) return fn;
  }
  return null;
}

export function parseJavaScript(path: string, root: Node): ParsedFile {
  const b = new FileBuilder(path, root, "javascript");
  const { exports, starExports } = b.file;
  /** Objects that a function makes and returns, by syntax node. */
  const products = new Map<number, Def>();
  /** Without written types, comments often give them. */
  const readsComments = /\.[cm]?jsx?$/.test(path);

  function visitChildren(node: Node, ctx: Context) {
    for (const child of node.namedChildren) visit(child, ctx);
  }

  /** Visit a value that something else receives, and note it if it is the name of a function. */
  function visitValue(node: Node | null, ctx: Context) {
    if (!node) return;
    const value = unwrap(node);
    if (["identifier", "shorthand_property_identifier", "member_expression"].includes(value.type) || moduleSource(value) !== null) {
      b.handoff(pathOf(value), value, ctx);
    }
    visit(value, ctx);
  }

  function bindPattern(node: Node | null, ctx: Context, flow?: Flow) {
    if (!node) return;
    const part = (name: string): Flow | undefined => flow && { f: "member", of: flow, name };
    switch (node.type) {
      case "identifier":
      case "shorthand_property_identifier_pattern":
        bindLocal(ctx.scope, node.text, flow);
        return;
      case "required_parameter":
      case "optional_parameter": {
        const written = typed(field(node, "type"), ctx.scope);
        const pattern = field(node, "pattern");
        const value = field(node, "value");
        bindPattern(pattern, ctx, written ?? either([flow, flowOf(value, ctx.scope)]));
        // `constructor(private db: Database)` also declares `this.db`.
        const isProperty = node.children.some((n) => n.type === "accessibility_modifier" || n.type === "readonly");
        const cls = ctx.scope.thisClass;
        if (isProperty && cls && written && pattern) cls.cls!.attrs.set(pattern.text, written);
        if (value) visit(value, ctx);
        return;
      }
      case "assignment_pattern":
      case "object_assignment_pattern": {
        const left = field(node, "left")!;
        const from = node.type === "object_assignment_pattern" ? part(left.text) : flow;
        bindPattern(left, ctx, either([from, flowOf(field(node, "right"), ctx.scope)]));
        visit(field(node, "right")!, ctx);
        return;
      }
      case "pair_pattern":
        bindPattern(field(node, "value"), ctx, flow);
        return;
      case "object_pattern":
        for (const child of node.namedChildren) {
          const name = child.type === "pair_pattern" ? field(child, "key")!.text : child.type === "shorthand_property_identifier_pattern" ? child.text : null;
          bindPattern(child, ctx, name !== null ? part(name) : child.type === "object_assignment_pattern" ? flow : undefined);
        }
        return;
      case "array_pattern":
        node.namedChildren.forEach((child, at) => bindPattern(child, ctx, flow && { f: "each", of: flow, at }));
        return;
      case "rest_pattern":
        for (const child of node.namedChildren) bindPattern(child, ctx);
    }
  }

  /** Name a loaded module, or the parts taken from it: `const { save } = require("./db")`. */
  function bindModule(target: Node, source: string, scope: Scope) {
    b.file.imports.add(source);
    if (target.type === "identifier") scope.names.set(target.text, { t: "import", ref: { source, imported: "*" } });
    else if (target.type === "required_parameter") bindModule(field(target, "pattern")!, source, scope);
    else {
      for (const child of target.namedChildren) {
        const isPair = child.type === "pair_pattern";
        const local = isPair ? field(child, "value")! : child;
        const name = field(local, "left") ?? local;
        const imported = isPair ? field(child, "key")! : name;
        scope.names.set(name.text, { t: "import", ref: { source, imported: imported.text } });
      }
    }
  }

  /** What the function around a callback hands to it, by position. */
  function callOf(fn: Node, scope: Scope): ((at: number) => Flow | undefined) | null {
    let outer = fn.parent;
    while (outer && /^(parenthesized|as|satisfies|non_null)_expression$/.test(outer.type)) outer = outer.parent;
    const call = outer?.type === "arguments" ? outer.parent : null;
    const callee = call && field(call, call.type === "new_expression" ? "constructor" : "function");
    if (!callee) return null;
    if (callee.type === "member_expression" && field(callee, "property")!.text === "then") return (at) => (at ? undefined : flowOf(field(callee, "object"), scope));
    const flow = flowOf(callee, scope);
    const arg = outer!.namedChildren.filter((n) => n.type !== "comment").findIndex((n) => n.startIndex <= fn.startIndex && n.endIndex >= fn.endIndex);
    return flow ? (at) => ({ f: "given", fn: flow, arg, at }) : null;
  }

  /** Visit a function's parameters and body in a scope of its own. `source` is the module that it receives, if any. */
  function visitBody(fn: Node, ctx: Context, owner: Def, thisClass: Def | Map<string, Member> | null | undefined, source?: string, node: Node = fn) {
    const inner: Context = {
      scope: newScope("function", ctx.scope, thisClass),
      owner,
      prefix: owner === ctx.owner ? ctx.prefix : [...ctx.prefix, owner.name],
    };
    const single = field(fn, "parameter");
    const params = single ? [single] : field(fn, "parameters")?.namedChildren ?? [];
    const isOwn = owner !== ctx.owner;
    const doc = isOwn && readsComments ? readDocTypes(commentAbove(node), ctx.scope) : null;
    const given = isOwn || !params.length ? null : callOf(fn, ctx.scope);
    params.filter((p) => p.type !== "comment").forEach((param, at) => {
      if (source !== undefined && at === 0) return bindModule(param, source, inner.scope);
      const type = doc?.params.get((field(param, "left") ?? param).text);
      bindPattern(param, inner, type ? { f: "type", type } : given?.(at));
      const written = field(param, "type");
      if (isOwn && field(param, "pattern")?.type !== "this") (owner.takes ??= []).push(type ?? (written ? readType(written.text.replace(/^\s*:/, ""), inner.scope) : undefined));
    });
    const body = field(fn, "body");
    if (isOwn) {
      const written = field(fn, "return_type");
      const values = fn.type === "generator_function" || fn.children.some((n) => n.type === "*") ? [] : returned(body);
      const only = values.length === 1 && (body?.type !== "statement_block" || values[0].parent!.parent!.id === body.id) ? unwrap(values[0]) : null;
      if (only?.type === "object") products.set(only.id, owner);
      else if (only && functionValue(only)) owner.result = owner;
      // A written type says less than the object that is made: it has no code of its own.
      const returns = typed(written, inner.scope) ?? (doc?.returns ? { f: "type" as const, type: doc.returns } : either(values.map((v) => flowOf(v, inner.scope))));
      if (returns) owner.returns = returns;
    }
    if (body) visit(body, inner);
  }

  /** `/** @type {User[]} *\/` above a variable. */
  function docType(node: Node, scope: Scope): Flow | undefined {
    const type = readsComments ? readDocTypes(commentAbove(node), scope).type : undefined;
    return type && { f: "type", type };
  }

  const thisFor = (fn: Node, fallback: Def | Map<string, Member> | null) => (fn.type === "arrow_function" ? undefined : fallback);

  function visitClass(node: Node, ctx: Context, name: string): Def {
    const def = b.define(name, "class", node, ctx);
    const info = def.cls!;
    const heritage = node.namedChildren.find((n) => n.type === "class_heritage");
    if (heritage) {
      const clause = heritage.namedChildren.find((n) => n.type === "extends_clause");
      const base = clause ? field(clause, "value") : heritage.namedChildren[0];
      if (base && base.type !== "implements_clause") {
        const path = pathOf(base);
        if (!path.includes("?")) info.bases.push({ path, scope: ctx.scope });
        visit(base, ctx);
      }
    }
    const inner: Context = {
      scope: newScope("class", ctx.scope, def),
      owner: def,
      prefix: [...ctx.prefix, name],
    };
    for (const member of field(node, "body")?.namedChildren ?? []) {
      const nameNode = field(member, "name") ?? field(member, "property");
      if (member.type === "method_definition") {
        const method = b.define(nameNode!.text, "method", member, inner);
        if (member.children.some((n) => n.type === "get")) method.isProperty = true;
        info.members.set(method.name, method);
        visitBody(member, inner, method, def);
      } else if (member.type === "field_definition" || member.type === "public_field_definition") {
        const value = field(member, "value");
        const fn = functionValue(value);
        if (fn && nameNode) {
          const method = b.define(nameNode.text, "method", member, inner, fn);
          info.members.set(method.name, method);
          visitBody(fn, inner, method, def, undefined, member);
          continue;
        }
        const flow = typed(field(member, "type"), ctx.scope) ?? docType(member, ctx.scope) ?? flowOf(value, inner.scope);
        if (flow && nameNode) info.attrs.set(nameNode.text, flow);
        if (value) visit(value, inner);
      } else visit(member, inner);
    }
    return def;
  }

  /** `const api = { load() {}, save: () => {} }` becomes `api.load` and `api.save`. */
  function visitObject(node: Node, ctx: Context, name?: string): Map<string, Member> {
    const members = new Map<string, Member>();
    const isExport = name === "exports" || name === "default";
    const inner: Context = { ...ctx, prefix: name ? [...ctx.prefix, name] : ctx.prefix };
    for (const child of node.namedChildren) {
      if (child.type === "spread_element") {
        const flow = flowOf(child.namedChildren[0], ctx.scope);
        if (flow) members.set(`...${members.size}`, flow);
      }
      const key = field(child, child.type === "pair" ? "key" : "name");
      const fn = child.type === "method_definition" ? child : child.type === "pair" ? functionValue(field(child, "value")) : null;
      if (key && fn) {
        const def = b.define(key.text.replace(/^["']|["']$/g, ""), "method", child, inner, fn);
        members.set(def.name, def);
        visitBody(fn, inner, def, thisFor(fn, members), undefined, child);
        continue;
      }
      const value = child.type === "pair" ? unwrap(field(child, "value")!) : child;
      if (key && value.type === "object") {
        members.set(key.text.replace(/^["']|["']$/g, ""), { members: visitObject(value, inner, key.text) });
        continue;
      }
      const path = value.type === "shorthand_property_identifier" ? [value.text] : pathOf(value);
      const flow = named(path, ctx.scope) ?? (key ? flowOf(value, ctx.scope) : undefined);
      if (flow) members.set((key ?? value).text.replace(/^["']|["']$/g, ""), flow);
      // Exporting a function doesn't use it.
      if (path.includes("?") || !isExport) visit(child, ctx);
    }
    return members;
  }

  function visitDeclarator(node: Node, ctx: Context) {
    const target = field(node, "name")!;
    const written = field(node, "value");
    const { targets, value } = written ? assignmentChain(written) : { targets: [], value: null };
    const source = moduleSource(value);
    const names = ctx.scope.names;

    if (source !== null) return bindModule(target, source, ctx.scope);
    if (target.type !== "identifier") {
      bindPattern(target, ctx, typed(field(node, "type"), ctx.scope) ?? flowOf(value, ctx.scope));
      if (value) visit(value, ctx);
      return;
    }
    const name = target.text;
    if (targets.some(isModuleExports)) exports.set("default", { t: "alias", name });
    const fn = functionValue(value);
    if (fn) {
      const def = b.define(name, "function", node, ctx, fn);
      names.set(name, { t: "def", def });
      visitBody(fn, ctx, def, thisFor(fn, null), undefined, node);
    } else if (value?.type === "class") {
      names.set(name, { t: "def", def: visitClass(value, ctx, name) });
    } else if (value && unwrap(value).type === "object") {
      const members = visitObject(unwrap(value), ctx, name);
      if (members.size) names.set(name, { t: "object", members });
      else bindLocal(ctx.scope, name);
    } else {
      const type = typed(field(node, "type"), ctx.scope) ?? docType(node, ctx.scope);
      // `const save = debounce(saveNow)` is another way to call saveNow.
      const path = value ? pathOf(wrapped(value)[0] ?? value) : ["?"];
      if (!type && !path.includes("?")) bindRef(ctx.scope, name, path);
      else bindLocal(ctx.scope, name, type ?? flowOf(value, ctx.scope));
      if (value) visit(value, ctx);
    }
  }

  /** Attach a function to what `X.name = function` or `X.prototype.name = function` assigns to. */
  function attach(target: string[], def: Def, ctx: Context) {
    const name = target[target.length - 1];
    if (target.join(".") === "module.exports") {
      exports.set("default", { t: "def", def });
    } else if (target[0] === "exports" || (target[0] === "module" && target[1] === "exports")) {
      exports.set(name, { t: "def", def });
    } else if (target.length === 2 && target[0] === "this") {
      nearestThis(ctx.scope)?.cls?.members.set(name, def);
    } else {
      const scope = scopeOf(target[0], ctx.scope);
      const owner = scope?.names.get(target[0]);
      if (owner?.t === "def" && (target.length === 2 || target[1] === "prototype")) {
        owner.def.cls ??= { members: new Map(), attrs: new Map(), bases: [] };
        owner.def.cls.members.set(name, def);
      } else if (target.length === 2 && owner?.t === "object") {
        owner.members.set(name, def);
      } else if (target.length === 2 && owner?.t === "local" && owner.flow?.f !== "type") {
        scope!.names.set(target[0], { t: "object", members: new Map([[name, def]]) });
      }
    }
  }

  function scopeOf(name: string, scope: Scope | null): Scope | null {
    while (scope && !scope.names.has(name)) scope = scope.parent;
    return scope;
  }

  function visitAssignment(node: Node, ctx: Context) {
    const { targets, value } = assignmentChain(node);
    const paths = targets.map(pathOf);
    const fn = functionValue(value);
    // In `exports = module.exports = f`, the member is what names the function.
    const main = paths.filter((p) => p.length > 1).pop();

    if (fn && main) {
      const isExport = main[0] === "module" || main[0] === "exports";
      const name = main.join(".") === "module.exports" ? field(fn, "name")?.text ?? "module.exports" : main[main.length - 1];
      const owner = isExport || main[0] === "this" || main[0] === "?" ? [] : [main[0]];
      const def = b.define(name, isExport ? "function" : "method", node, { ...ctx, prefix: [...ctx.prefix, ...owner] }, fn);
      for (const path of paths) attach(path, def, ctx);
      const cls = scopeOf(main[0], ctx.scope)?.names.get(main[0]);
      const thisClass = main[1] === "prototype" && cls?.t === "def" ? cls.def : main.length === 2 && cls?.t === "object" ? cls.members : null;
      return visitBody(fn, ctx, def, thisFor(fn, thisClass), undefined, node);
    }

    if (targets.some(isModuleExports)) {
      const source = moduleSource(value);
      if (source !== null) b.file.imports.add(source);
      if (source !== null) exports.set("default", { t: "import", ref: { source, imported: "*" } });
      else if (value.type === "identifier") exports.set("default", { t: "alias", name: value.text });
      else if (value.type === "class") {
        const def = visitClass(value, ctx, field(value, "name")?.text ?? "module.exports");
        exports.set("default", { t: "def", def });
        return;
      } else if (value.type === "object") {
        for (const [key, member] of visitObject(value, ctx, "exports")) {
          exports.set(key, "f" in member ? { t: "local", flow: member } : "members" in member ? { t: "object", ...member } : { t: "def", def: member });
        }
        return;
      }
    }
    for (const path of paths) {
      const name = path[path.length - 1];
      const isNamedExport = path[0] === "exports" ? path.length === 2 : path.length === 3 && path[0] === "module" && path[1] === "exports";
      if (isNamedExport && value.type === "identifier") exports.set(name, { t: "alias", name: value.text });
      if (path.length === 2 && path[0] === "this") {
        const flow = docType(node, ctx.scope) ?? flowOf(value, ctx.scope);
        const attrs = nearestThis(ctx.scope)?.cls?.attrs;
        const before = attrs?.get(name);
        if (flow && attrs) attrs.set(name, before ? mixed(before, flow) : flow);
      }
    }
    for (const target of targets) {
      visit(target, ctx);
      bindLater(target, value, ctx);
    }
    // Exporting a function doesn't use it.
    if (paths.some((p) => p[0] === "exports" || p[0] === "module")) visit(value, ctx);
    else visitValue(value, ctx);
  }

  /** `let db; function open() { db = require("./db"); }` */
  function bindLater(target: Node, value: Node, ctx: Context) {
    const source = moduleSource(value);
    const scope = target.type === "identifier" ? scopeOf(target.text, ctx.scope) : null;
    if (source !== null && scope?.names.get(target.text)?.t === "local") bindModule(target, source, scope);
  }

  function nearestThis(scope: Scope | null): Def | null {
    while (scope && scope.thisClass === undefined) scope = scope.parent;
    return scope?.thisClass ?? null;
  }

  function visitImport(node: Node) {
    const sourceNode = field(node, "source");
    const clause = node.namedChildren.find((n) => n.type === "import_clause");
    if (!sourceNode) return;
    const source = unquote(sourceNode);
    // Types alone don't connect two files when the program runs.
    if (!node.children.some((n) => n.type === "type")) b.file.imports.add(source);
    if (!clause) return;
    const names = b.file.scope.names;
    for (const child of clause.namedChildren) {
      if (child.type === "identifier") names.set(child.text, { t: "import", ref: { source, imported: "default" } });
      else if (child.type === "namespace_import") {
        names.set(child.namedChildren[0].text, { t: "import", ref: { source, imported: "*" } });
      } else if (child.type === "named_imports") {
        for (const spec of child.namedChildren) {
          const imported = field(spec, "name");
          if (!imported) continue;
          const local = field(spec, "alias") ?? imported;
          names.set(local.text, { t: "import", ref: { source, imported: imported.text } });
        }
      }
    }
  }

  function visitExport(node: Node, ctx: Context) {
    const sourceNode = field(node, "source");
    const clause = node.namedChildren.find((n) => n.type === "export_clause");
    const isDefault = node.children.some((n) => n.type === "default");
    if (sourceNode) {
      const source = unquote(sourceNode);
      b.file.imports.add(source);
      const namespace = node.namedChildren.find((n) => n.type === "namespace_export");
      if (namespace) exports.set(namespace.namedChildren[0].text, { t: "import", ref: { source, imported: "*" } });
      else if (!clause) starExports.push(source);
      for (const spec of clause ? specifiers(clause) : []) {
        const imported = field(spec, "name")!.text;
        exports.set(field(spec, "alias")?.text ?? imported, { t: "import", ref: { source, imported } });
      }
      return;
    }
    if (clause) {
      for (const spec of specifiers(clause)) {
        const name = field(spec, "name")!.text;
        exports.set(field(spec, "alias")?.text ?? name, { t: "alias", name });
      }
      return;
    }
    const value = field(node, "value");
    const declaration = field(node, "declaration");
    if (isDefault && value) {
      const fn = functionValue(value);
      if (value.type === "identifier") exports.set("default", { t: "alias", name: value.text });
      else if (fn) {
        const def = b.define(field(fn, "name")?.text ?? "default", "function", node, ctx, fn);
        exports.set("default", { t: "def", def });
        visitBody(fn, ctx, def, thisFor(fn, null), undefined, node);
      } else if (value.type === "class") {
        exports.set("default", { t: "def", def: visitClass(value, ctx, field(value, "name")?.text ?? "default") });
      } else if (value.type === "object") {
        exports.set("default", { t: "object", members: visitObject(value, ctx, "default") });
      } else {
        const inner = wrapped(value)[0];
        const path = inner ? pathOf(inner) : ["?"];
        const flow = named(path, ctx.scope) ?? flowOf(value, ctx.scope);
        if (flow) exports.set("default", path.includes("?") ? { t: "local", flow } : { t: "ref", ref: { path, scope: ctx.scope } });
        visit(value, ctx);
      }
      return;
    }
    if (declaration) {
      visit(declaration, ctx);
      const name = field(declaration, "name");
      if (isDefault && name) exports.set("default", { t: "alias", name: name.text });
      return;
    }
    visitChildren(node, ctx);
  }

  /** Types and values can share a name. Values matter more here. */
  function bindType(name: string, flow: Flow, scope: Scope) {
    if (!scope.names.has(name)) scope.names.set(name, { t: "local", flow });
  }

  /** `namespace util { export function assert() {} }` is used as `util.assert`. */
  function visitNamespace(node: Node, ctx: Context) {
    const name = field(node, "name")!.text;
    const scope = newScope("function", ctx.scope);
    const body = field(node, "body");
    if (body) visitChildren(body, { ...ctx, scope, prefix: [...ctx.prefix, name] });
    const members = new Map([...scope.names].map(([key, binding]): [string, Member] => [key, binding.t === "def" ? binding.def : { f: "name", path: [key], scope }]));
    ctx.scope.names.set(name, { t: "object", members });
  }

  /** The names that a condition says something about: `if (shape instanceof Circle && ...)`. */
  function narrowed(raw: Node | null, scope: Scope): [name: string, flow: Flow][] {
    const node = raw && unwrap(raw);
    if (node?.type !== "binary_expression") return [];
    const [left, right] = [field(node, "left"), field(node, "right")!];
    const operator = field(node, "operator")!.text;
    if (operator === "&&") return [...narrowed(left, scope), ...narrowed(right, scope)];
    const path = pathOf(right);
    return operator === "instanceof" && left?.type === "identifier" && !path.includes("?") ? [[left.text, { f: "type", type: { path, scope } }]] : [];
  }

  function visit(node: Node, ctx: Context) {
    switch (node.type) {
      case "comment":
      case "string":
      case "identifier":
      case "type_annotation":
      case "type_arguments":
        return;
      case "interface_declaration":
      case "type_alias_declaration": {
        const flow = typed(field(node, "value") ?? field(node, "body"), ctx.scope);
        if (flow) bindType(field(node, "name")!.text, flow, ctx.scope);
        return;
      }
      case "internal_module":
      case "module":
        return visitNamespace(node, ctx);
      case "import_statement":
        return visitImport(node);
      case "export_statement":
        return visitExport(node, ctx);
      case "function_declaration":
      case "generator_function_declaration": {
        const name = field(node, "name")!.text;
        const def = b.define(name, "function", node, ctx);
        setName(ctx.scope, name, { t: "def", def });
        return visitBody(node, ctx, def, null);
      }
      case "class_declaration":
      case "abstract_class_declaration": {
        const name = field(node, "name")!.text;
        const def = visitClass(node, ctx, name);
        setName(ctx.scope, name, { t: "def", def });
        return;
      }
      case "member_expression": {
        const path = pathOf(node);
        b.read(path, node, ctx, path[0] === "?" ? flowOf(node, ctx.scope) : undefined);
        return visitChildren(node, ctx);
      }
      case "if_statement": {
        const [condition, body, other] = ["condition", "consequence", "alternative"].map((name) => field(node, name));
        visit(condition!, ctx);
        const names = narrowed(condition, ctx.scope);
        const scope = names.length ? newScope("function", ctx.scope) : ctx.scope;
        if (names.length) scope.isNarrow = true;
        for (const [name, flow] of names) scope.names.set(name, { t: "local", flow });
        visit(body!, { ...ctx, scope });
        if (other) visit(other, ctx);
        return;
      }
      case "variable_declarator":
        return visitDeclarator(node, ctx);
      case "assignment_expression":
        return visitAssignment(node, ctx);
      case "augmented_assignment_expression":
        bindLater(field(node, "left")!, field(node, "right")!, ctx);
        return visitChildren(node, ctx);
      case "arrow_function":
      case "function_expression":
      case "generator_function":
      case "method_definition":
        // An unnamed callback: its calls belong to the function around it.
        return visitBody(node, ctx, ctx.owner, thisFor(node, null));
      case "class":
        visitClass(node, ctx, field(node, "name")?.text ?? "(anonymous class)");
        return;
      case "for_in_statement": {
        const of = field(node, "operator")?.text === "of" ? flowOf(field(node, "right"), ctx.scope) : undefined;
        bindPattern(field(node, "left"), ctx, of && { f: "each", of });
        return visitChildren(node, ctx);
      }
      case "catch_clause":
        bindPattern(field(node, "parameter"), ctx);
        return visit(field(node, "body")!, ctx);
      case "call_expression": {
        const fn = field(node, "function")!;
        const path = pathOf(fn);
        const last = path.length > 1 ? path[path.length - 1] : "";
        const source = moduleSource(node);
        if (source !== null) {
          b.file.imports.add(source);
          // `lazy(() => import("./Page"))` hands over the page.
          if (node.parent?.type === "arrow_function") b.handoff([moduleName(source), "default"], node, ctx);
          return;
        }
        const loaded = last === "then" ? moduleSource(field(unwrap(fn), "object")) : null;
        const receiver = loaded === null ? null : functionValue(field(node, "arguments")?.namedChildren[0] ?? null);
        if (loaded !== null && receiver) return visitBody(receiver, ctx, ctx.owner, thisFor(receiver, null), loaded);
        if (last === "bind") b.handoff(path.slice(0, -1), node, ctx);
        else if (last === "call" || last === "apply" || TRANSACTION_MODES.test(last)) b.call(path.slice(0, -1), node, ctx, path[0] === "?" ? flowOf(field(unwrap(fn), "object"), ctx.scope) : undefined);
        else b.call(path, node, ctx, path[0] === "?" ? flowOf(fn, ctx.scope) : undefined);
        return visitChildren(node, ctx);
      }
      case "object": {
        const maker = products.get(node.id);
        if (!maker) return visitChildren(node, ctx);
        maker.result = { members: visitObject(node, ctx) };
        return;
      }
      case "arguments":
      case "array":
      case "jsx_expression":
      case "return_statement":
        for (const child of node.namedChildren) visitValue(child, ctx);
        return;
      case "shorthand_property_identifier":
        return b.handoff([node.text], node, ctx);
      case "pair":
        visit(field(node, "key")!, ctx);
        return visitValue(field(node, "value"), ctx);
      case "ternary_expression":
        visit(field(node, "condition")!, ctx);
        visitValue(field(node, "consequence"), ctx);
        return visitValue(field(node, "alternative"), ctx);
      case "new_expression":
        b.call(pathOf(field(node, "constructor")!), node, ctx);
        return visitChildren(node, ctx);
      case "jsx_opening_element":
      case "jsx_self_closing_element": {
        const name = field(node, "name");
        // Lowercase tags are HTML elements, not components.
        if (name && /^[A-Z]|\./.test(name.text)) b.call(name.text.split("."), node, ctx);
        return visitChildren(node, ctx);
      }
      default:
        visitChildren(node, ctx);
    }
  }

  visitChildren(root, b.root());
  return b.file;
}
