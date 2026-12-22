import type { Node } from "web-tree-sitter";
import { bindLocal, bindRef, FileBuilder, mixed, newScope, setName, type Context } from "./builder";
import type { Binding, Def, Flow, ParsedFile, Scope } from "./model";
import { readType } from "./types";

const field = (node: Node, name: string) => node.childForFieldName(name);

/** `a.b.c` as a path. Anything that isn't a plain name becomes a "?" head. */
function pathOf(node: Node): string[] {
  if (node.type === "identifier") return [node.text];
  if (node.type === "attribute") {
    return [...pathOf(field(node, "object")!), field(node, "attribute")!.text];
  }
  return ["?"];
}

const NOT_A_VALUE = /^(None|\.\.\.|NotImplemented)$/;
/** These give back what they are given, as far as we can tell: `sorted(users)` is still a row of users. */
const PASSES_ON = /^(list|tuple|set|frozenset|sorted|reversed|iter|dict|(copy\.)?(copy|deepcopy))$/;
const TYPE_ALIAS = /^(t\.|typing\.)?(Union|Optional|Callable|List|Dict|Tuple|Set|Type|Sequence|Mapping|Iterable|list|dict|tuple|set|type)\[/;

const either = (flows: (Flow | undefined)[]): Flow | undefined => {
  const of = flows.filter((f) => f !== undefined);
  return of.length > 1 ? { f: "either", of } : of[0];
};

const typed = (node: Node | null, scope: Scope): Flow | undefined => {
  const type = node && readType(node.text, scope);
  return type ? { f: "type", type } : undefined;
};

/** Where the value of an expression comes from. */
function flowOf(node: Node | null, scope: Scope): Flow | undefined {
  if (!node || NOT_A_VALUE.test(node.text)) return undefined;
  switch (node.type) {
    case "identifier":
      return { f: "name", path: [node.text], scope };
    case "attribute": {
      const path = pathOf(node);
      if (!path.includes("?")) return { f: "name", path, scope };
      const of = flowOf(field(node, "object"), scope);
      return of && { f: "member", of, name: field(node, "attribute")!.text };
    }
    case "await":
    case "parenthesized_expression":
      return flowOf(node.namedChildren[0], scope);
    case "named_expression":
      return flowOf(field(node, "value"), scope);
    case "call": {
      const callee = field(node, "function")!;
      const args = field(node, "arguments")?.namedChildren ?? [];
      if (callee.text === "super") return { f: "name", path: ["super"], scope };
      if (/^(t\.|typing\.)?cast$/.test(callee.text) && args.length === 2) return typed(args[0], scope);
      if (PASSES_ON.test(callee.text) && args.length) return flowOf(args[0], scope);
      if (callee.text === "next" && args.length) {
        const of = flowOf(args[0], scope);
        return of && { f: "each", of };
      }
      const fn = flowOf(callee, scope);
      // `Session()` from a library makes a library object, but `current.get()` could return anything.
      return fn && { f: "call", fn, loose: !/(^|\.)[A-Z]\w*$/.test(callee.text) };
    }
    case "subscript": {
      const of = flowOf(field(node, "value"), scope);
      return of && (field(node, "subscript")?.type === "slice" ? of : { f: "each", of, at: "value" });
    }
    case "conditional_expression":
      return either([flowOf(node.namedChildren[0], scope), flowOf(node.namedChildren[2], scope)]);
    case "boolean_operator":
      return either([flowOf(field(node, "left"), scope), flowOf(field(node, "right"), scope)]);
    case "list":
    case "set":
    case "tuple":
      return node.namedChildCount ? { f: "list", of: node.namedChildren.map((n) => flowOf(n, scope)).filter((f) => f !== undefined) } : undefined;
    case "list_comprehension":
    case "set_comprehension":
    case "generator_expression": {
      const item = flowOf(field(node, "body"), scope);
      return item && { f: "list", of: [item] };
    }
    case "dictionary": {
      const of = node.namedChildren.map((n) => (n.type === "pair" ? flowOf(field(n, "value"), scope) : undefined)).filter((f) => f !== undefined);
      return of.length ? { f: "map", of } : undefined;
    }
    case "dictionary_comprehension": {
      const item = flowOf(field(field(node, "body")!, "value"), scope);
      return item && { f: "map", of: [item] };
    }
    case "string":
    case "concatenated_string":
    case "integer":
    case "float":
      return { f: "library" };
    default:
      return undefined;
  }
}

/** `User` in `TypeVar("U", bound="User")`. */
const boundOf = (call: Node) =>
  field(call, "arguments")!.namedChildren.filter((n) => n.type === "keyword_argument" && field(n, "name")!.text === "bound").map((n) => field(n, "value"))[0] ?? null;

export function parsePython(path: string, root: Node): ParsedFile {
  const b = new FileBuilder(path, root, "python");
  /** What each function returns or yields, for those that don't say. */
  const results = new Map<Def, Flow[]>();

  function visitAll(nodes: Node[], ctx: Context) {
    for (const node of nodes) visit(node, ctx);
  }

  /** Visit a value that something else receives, and note it if it is the name of a function. */
  function visitValue(node: Node, ctx: Context) {
    if (node.type === "identifier" || node.type === "attribute") b.handoff(pathOf(node), node, ctx);
    visit(node, ctx);
  }

  function visitFunction(node: Node, ctx: Context, cls: Def | null, isStatic: boolean, isProperty = false) {
    const name = field(node, "name")!.text;
    const def = b.define(name, cls ? "method" : "function", node, ctx);
    if (isProperty) def.isProperty = true;
    // `@name.setter` has the same name as the property. Reading it is the more common use.
    if (cls && (isProperty || !cls.cls!.members.get(name)?.isProperty)) cls.cls!.members.set(name, def);
    setName(ctx.scope, name, { t: "def", def });

    const scope = newScope("function", ctx.scope);
    if (cls) scope.thisClass = cls;
    const inner: Context = { scope, owner: def, prefix: [...ctx.prefix, name] };
    const params = field(node, "parameters")?.namedChildren ?? [];
    params.forEach((param, i) => {
      const id = param.type === "identifier" ? param
        : field(param, "name") ?? param.namedChildren.find((n) => n.type === "identifier");
      const fallback = field(param, "value");
      const isSelf = i === 0 && !!cls && !isStatic;
      const written = typed(field(param, "type"), ctx.scope);
      if (id) {
        const flow = written ?? (fallback?.type === "call" ? flowOf(fallback, ctx.scope) : undefined);
        scope.names.set(id.text, isSelf ? { t: "self", cls } : { t: "local", ...(flow && { flow }) });
      }
      if (!isSelf) (def.takes ??= []).push(written?.f === "type" ? written.type : undefined);
      if (fallback) visit(fallback, ctx);
    });
    visit(field(node, "body")!, inner);
    const returns = typed(field(node, "return_type"), scope) ?? either(results.get(def) ?? []);
    if (returns) def.returns = returns;
    return def;
  }

  function visitClass(node: Node, ctx: Context) {
    const name = field(node, "name")!.text;
    const def = b.define(name, "class", node, ctx);
    setName(ctx.scope, name, { t: "def", def });
    for (const base of field(node, "superclasses")?.namedChildren ?? []) {
      // `class Users(Store[User])`
      const name = base.type === "subscript" ? field(base, "value")! : base;
      if (name.type === "identifier" || name.type === "attribute") def.cls!.bases.push({ path: pathOf(name), scope: ctx.scope });
    }
    const inner: Context = { scope: newScope("class", ctx.scope), owner: def, prefix: [...ctx.prefix, name] };
    for (const child of field(node, "body")!.namedChildren) visit(child, inner, def);
  }

  function visitImport(node: Node, ctx: Context) {
    const names = { set: (name: string, binding: Binding) => setName(ctx.scope, name, binding) };
    if (node.type === "import_statement") {
      for (const child of node.namedChildren) {
        b.file.imports.add((field(child, "name") ?? child).text);
        if (child.type === "aliased_import") {
          names.set(field(child, "alias")!.text, {
            t: "import", ref: { source: field(child, "name")!.text, imported: "*" },
          });
        } else {
          // `import a.b` is stored under "a.b"; the resolver matches the longest dotted prefix.
          names.set(child.text, { t: "import", ref: { source: child.text, imported: "*" } });
        }
      }
      return;
    }
    const moduleNode = field(node, "module_name")!;
    const source = moduleNode.text;
    b.file.imports.add(source);
    for (const child of node.namedChildren) {
      if (child.id === moduleNode.id) continue;
      // `from package import module`
      const name = (field(child, "name") ?? child).text;
      b.file.imports.add(source.endsWith(".") ? source + name : `${source}.${name}`);
      if (child.type === "wildcard_import") b.file.starExports.push(source);
      else if (child.type === "aliased_import") {
        names.set(field(child, "alias")!.text, {
          t: "import", ref: { source, imported: field(child, "name")!.text },
        });
      } else if (child.type === "dotted_name") {
        names.set(child.text, { t: "import", ref: { source, imported: child.text } });
      }
    }
  }

  const bindingOf = (name: string, scope: Scope | null): Binding | undefined => {
    while (scope && !scope.names.has(name)) scope = scope.parent;
    return scope?.names.get(name);
  };

  function bindTarget(target: Node, flow: Flow | undefined, ctx: Context) {
    if (target.type === "identifier") bindLocal(ctx.scope, target.text, flow);
    else if (target.type === "attribute") {
      const [head, attr, ...rest] = pathOf(target);
      const self = bindingOf(head, ctx.scope);
      const attrs = self?.t === "self" && !rest.length ? self.cls.cls!.attrs : null;
      if (attrs && flow) attrs.set(attr, attrs.has(attr) ? mixed(attrs.get(attr)!, flow) : flow);
    } else if (/pattern|tuple|list/.test(target.type)) {
      target.namedChildren.forEach((child, at) => bindTarget(child, flow && { f: "each", of: flow, at }, ctx));
    }
  }

  /** Names what a loop gets from a list, or from `enumerate(users)`, `users.items()` and the like. */
  function bindEach(target: Node, over: Node, ctx: Context) {
    const callee = over.type === "call" ? field(over, "function")!.text : "";
    const args = over.type === "call" ? field(over, "arguments")?.namedChildren ?? [] : [];
    const parts = /pattern|tuple|list/.test(target.type) ? target.namedChildren : null;
    if (callee === "enumerate" && parts?.length === 2 && args[0]) {
      bindTarget(parts[0], undefined, ctx);
      return bindEach(parts[1], args[0], ctx);
    }
    if (callee === "zip" && parts) return parts.forEach((part, i) => (args[i] ? bindEach(part, args[i], ctx) : bindTarget(part, undefined, ctx)));
    const of = flowOf(over, ctx.scope);
    bindTarget(target, of && { f: "each", of }, ctx);
  }

  /** The names that a condition says something about: `isinstance(user, Admin) and ...`. */
  function narrowed(condition: Node | null, scope: Scope): [name: string, flow: Flow][] {
    if (condition?.type === "parenthesized_expression") return narrowed(condition.namedChildren[0], scope);
    if (condition?.type === "boolean_operator" && field(condition, "operator")?.text === "and") {
      return [...narrowed(field(condition, "left"), scope), ...narrowed(field(condition, "right"), scope)];
    }
    if (condition?.type !== "call" || field(condition, "function")!.text !== "isinstance") return [];
    const [what, type] = field(condition, "arguments")!.namedChildren;
    if (what?.type !== "identifier" || !type) return [];
    const flow = typed(type, scope);
    // `isinstance(x, (A, B))` is written as a row, but means either one.
    if (flow?.f === "type" && type.type === "tuple") {
      const options = type.namedChildren.map((n) => readType(n.text, scope)).filter((t) => t !== undefined);
      return [[what.text, { f: "type", type: { path: [], scope, options } }]];
    }
    return flow ? [[what.text, flow]] : [];
  }

  /** Visits code that only runs when a condition holds. */
  function visitIf(condition: Node | null, body: Node | null, ctx: Context) {
    if (!body) return;
    const names = narrowed(condition, ctx.scope);
    if (!names.length) return visit(body, ctx);
    const scope = newScope("function", ctx.scope);
    scope.isNarrow = true;
    for (const [name, flow] of names) scope.names.set(name, { t: "local", flow });
    visit(body, { ...ctx, scope });
  }

  function visit(node: Node, ctx: Context, cls: Def | null = null) {
    switch (node.type) {
      case "comment":
      case "identifier":
        return;
      case "attribute": {
        const path = pathOf(node);
        b.read(path, node, ctx, path[0] === "?" ? flowOf(node, ctx.scope) : undefined);
        return visit(field(node, "object")!, ctx);
      }
      case "if_statement":
      case "elif_clause": {
        const condition = field(node, "condition");
        const body = field(node, "consequence");
        if (condition) visit(condition, ctx);
        // Class bodies can have an `if` around their methods.
        if (cls) return node.namedChildren.filter((n) => n.id !== condition?.id).forEach((n) => visit(n, ctx, cls));
        visitIf(condition, body, ctx);
        return visitAll(node.namedChildren.filter((n) => n.id !== condition?.id && n.id !== body?.id), ctx);
      }
      case "assert_statement":
        for (const [name, flow] of narrowed(node.namedChildren[0], ctx.scope)) bindLocal(ctx.scope, name, flow);
        return visitAll(node.namedChildren, ctx);
      case "yield": {
        const flow = flowOf(node.namedChildren[0] ?? null, ctx.scope);
        if (flow) results.set(ctx.owner, [...(results.get(ctx.owner) ?? []), { f: "list", of: [flow] }]);
        return visitAll(node.namedChildren, ctx);
      }
      case "decorated_definition": {
        const inner = field(node, "definition")!;
        const decorators = node.namedChildren.filter((n) => n.type === "decorator");
        // `@overload` stubs only describe types; the real function follows them.
        if (decorators.some((d) => /^@(\w+\.)?overload$/.test(d.text))) return;
        visitAll(decorators, ctx);
        if (inner.type === "class_definition") return visitClass(inner, ctx);
        const def = visitFunction(inner, ctx, cls, decorators.some((d) => d.text === "@staticmethod"), decorators.some((d) => /^@([\w.]+\.)?(cached_)?property$/.test(d.text)));
        // `with session() as s` gets what the function yields.
        if (def.returns && decorators.some((d) => /contextmanager$/.test(d.text))) def.returns = { f: "each", of: def.returns };
        return;
      }
      case "function_definition":
        visitFunction(node, ctx, cls, false);
        return;
      case "class_definition":
        return visitClass(node, ctx);
      case "import_statement":
      case "import_from_statement":
        return visitImport(node, ctx);
      case "decorator": {
        // `@wrap` calls `wrap`, even without parentheses.
        const value = node.namedChildren[0];
        if (value.type === "call") return visit(value, ctx);
        return b.call(pathOf(value), node, ctx);
      }
      case "lambda": {
        const scope = newScope("function", ctx.scope);
        for (const p of field(node, "parameters")?.namedChildren ?? []) {
          const id = p.type === "identifier" ? p : field(p, "name");
          if (id) bindLocal(scope, id.text);
        }
        return visit(field(node, "body")!, { ...ctx, scope });
      }
      case "assignment": {
        const right = field(node, "right");
        const left = field(node, "left")!;
        const written = typed(field(node, "type"), ctx.scope);
        const path = right ? pathOf(right) : ["?"];
        const callee = right?.type === "call" ? field(right, "function")!.text : "";
        const flow = written ?? (/(^|\.)TypeVar$/.test(callee) ? typed(boundOf(right!), ctx.scope)
          : right && TYPE_ALIAS.test(right.text) ? typed(right, ctx.scope) : flowOf(right, ctx.scope));
        if (!written && left.type === "identifier" && !path.includes("?")) bindRef(ctx.scope, left.text, path);
        // A type variable without a bound can be anything.
        else if (/(^|\.)TypeVar$/.test(callee) && !flow) setName(ctx.scope, left.text, { t: "local" });
        else bindTarget(left, flow, ctx);
        // What is set on a class is there on `self` too.
        if (cls && flow && left.type === "identifier") cls.cls!.attrs.set(left.text, flow);
        // `self.on_save = save` hands a function over. A plain variable is only another name for it.
        if (right) (left.type === "identifier" ? visit : visitValue)(right, ctx);
        return;
      }
      case "named_expression": {
        const value = field(node, "value")!;
        bindTarget(field(node, "name")!, flowOf(value, ctx.scope), ctx);
        return visit(value, ctx);
      }
      case "for_statement":
      case "for_in_clause":
        bindEach(field(node, "left")!, field(node, "right")!, ctx);
        return visitAll(node.namedChildren, ctx);
      case "as_pattern": {
        const value = node.namedChildren[0];
        const target = field(node, "alias")?.namedChildren[0];
        if (target) bindTarget(target, node.parent?.type === "except_clause" ? typed(value, ctx.scope) : flowOf(value, ctx.scope), ctx);
        return visit(value, ctx);
      }
      case "call": {
        const fn = field(node, "function")!;
        const path = pathOf(fn);
        if (!(path.length === 1 && path[0] === "super")) b.call(path, node, ctx, path[0] === "?" ? flowOf(fn, ctx.scope) : undefined);
        return visitAll(node.namedChildren, ctx);
      }
      case "return_statement": {
        const flow = flowOf(node.namedChildren[0] ?? null, ctx.scope);
        if (flow) results.set(ctx.owner, [...(results.get(ctx.owner) ?? []), flow]);
        for (const child of node.namedChildren) visitValue(child, ctx);
        return;
      }
      case "argument_list":
      case "list":
      case "tuple":
      case "conditional_expression":
        for (const child of node.namedChildren) visitValue(child, ctx);
        return;
      case "keyword_argument":
      case "pair":
        return visitValue(field(node, "value")!, ctx);
      default:
        // Statements directly inside a class body can be nested in `if` blocks.
        for (const child of node.namedChildren) visit(child, ctx, node.type === "call" ? null : cls);
    }
  }

  // Later definitions must be visible to earlier code, which the resolver handles: it runs after this walk.
  visitAll(root.namedChildren, b.root());
  return b.file;
}
