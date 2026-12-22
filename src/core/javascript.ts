import type { Node } from "web-tree-sitter";
import { bindLocal, bindRef, FileBuilder, newScope, type Context } from "./builder";
import { moduleName, type Def, type Member, type Origin, type ParsedFile, type Scope, type TypeRef } from "./model";

const field = (node: Node, name: string) => node.childForFieldName(name);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);
/** Wrappers whose result is still "the function": `const Row = memo(() => ...)`, `const save = db.transaction(() => ...)`. */
const FUNCTION_WRAPPERS =
  /^(memo|memoize\w*|forwardRef|useCallback|useEvent|useEffectEvent|useMemoizedFn|observer|debounce|throttle|once|cache|curry|action|transaction|middy|define\w*Handler|(async|catch|with)[A-Z]\w*|wrap([A-Z]\w*)?)$/;
/** Ways to run a function that is wrapped in a database transaction. */
const TRANSACTION_MODES = /^(immediate|exclusive|deferred)$/;
/** Their result may well be something from this project: `Object.create(app)`, `useContext(Api)`. */
const PASSES_ON = /^(Object|use[A-Z]\w*)$/;
const LITERALS = new Set(["string", "template_string", "array", "regex", "number"]);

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

function plainType(path: string[], scope: Scope): TypeRef | undefined {
  return path.includes("?") ? undefined : { path, scope };
}

function newType(node: Node | null, scope: Scope): TypeRef | undefined {
  if (!node) return undefined;
  const value = unwrap(node);
  return value.type === "new_expression" ? plainType(pathOf(field(value, "constructor")!), scope) : undefined;
}

/** Reads `Foo`, `ns.Foo`, `Foo<T>` and `Foo | null`. */
function annotationType(node: Node | null | undefined, scope: Scope): TypeRef | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "type_annotation":
      return annotationType(node.namedChildren[0], scope);
    case "type_identifier":
    case "nested_type_identifier":
      return plainType(pathOf(node), scope);
    case "generic_type":
      return annotationType(field(node, "name"), scope);
    case "union_type": {
      const options = node.namedChildren.filter((n) => n.text !== "null" && n.text !== "undefined");
      return options.length === 1 ? annotationType(options[0], scope) : undefined;
    }
    default:
      return undefined;
  }
}

function headType(node: Node, scope: Scope): TypeRef | undefined {
  node = unwrap(node);
  while (node.type === "member_expression") node = unwrap(field(node, "object")!);
  return newType(node, scope);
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

const isModuleExports = (node: Node) => node.text === "module.exports";

const unquote = (node: Node) => node.text.slice(1, -1);

/** The module that `require("./db")` or `await import("./db")` loads. */
function moduleSource(raw: Node | null): string | null {
  const node = raw && unwrap(raw);
  if (node?.type !== "call_expression" || !/^(require|import)$/.test(field(node, "function")!.text)) return null;
  const arg = field(node, "arguments")?.namedChildren[0];
  return arg?.type === "string" ? unquote(arg) : null;
}

/** The function that the result of a chain of calls comes from: `express.Router` for `express.Router().route("/")`. */
function originOf(raw: Node | null, scope: Scope): Origin | undefined {
  let node = raw && unwrap(raw);
  let direct = true;
  while (node) {
    if (LITERALS.has(node.type)) return { path: ["Array"], scope, direct: false };
    if (node.type === "call_expression") {
      const path = pathOf(field(node, "function")!);
      if (!path.includes("?")) return { path, scope, direct, passesOn: path.some((p) => PASSES_ON.test(p)) };
      direct = false;
      node = unwrap(field(node, "function")!);
    } else if (node.type === "member_expression" || node.type === "subscript_expression") {
      if (node.type === "subscript_expression") direct = false;
      node = unwrap(field(node, "object")!);
    } else return undefined;
  }
  return undefined;
}

/** What a function returns, if it has only one way to return. */
function resultOf(body: Node | null): Node | null {
  if (body?.type !== "statement_block") return body && unwrap(body);
  const returns: Node[] = [];
  const collect = (node: Node) => {
    for (const child of node.namedChildren) {
      if (child.type === "return_statement") returns.push(child);
      // Functions and methods inside have returns of their own.
      if (!field(child, "body") || /^(for|while|do|if|labeled)/.test(child.type)) collect(child);
    }
  };
  collect(body);
  const value = returns.length === 1 && returns[0].parent!.id === body.id ? returns[0].namedChildren[0] : null;
  return value ? unwrap(value) : null;
}

/** Where a variable's value comes from. In `const user = db().user`, db doesn't return the user itself. */
function resultOrigin(value: Node | null, scope: Scope): Origin | undefined {
  const from = originOf(value, scope);
  return from && { ...from, direct: from.direct && unwrap(value!).type === "call_expression" };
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

  function bindPattern(node: Node | null, ctx: Context, type?: TypeRef) {
    if (!node) return;
    switch (node.type) {
      case "identifier":
      case "shorthand_property_identifier_pattern":
        bindLocal(ctx.scope, node.text, type);
        return;
      case "required_parameter":
      case "optional_parameter": {
        const written = annotationType(field(node, "type"), ctx.scope);
        const pattern = field(node, "pattern");
        bindPattern(pattern, ctx, written);
        // `constructor(private db: Database)` also declares `this.db`.
        const isProperty = node.children.some((n) => n.type === "accessibility_modifier" || n.type === "readonly");
        const cls = ctx.scope.thisClass;
        if (isProperty && cls && written && pattern) cls.cls!.attrTypes.set(pattern.text, written);
        const value = field(node, "value");
        if (value) visit(value, ctx);
        return;
      }
      case "assignment_pattern":
      case "object_assignment_pattern":
        bindPattern(field(node, "left"), ctx, type);
        visit(field(node, "right")!, ctx);
        return;
      case "pair_pattern":
        bindPattern(field(node, "value"), ctx);
        return;
      case "object_pattern":
      case "array_pattern":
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

  /** Visit a function's parameters and body in a scope of its own. `source` is the module that it receives, if any. */
  function visitBody(fn: Node, ctx: Context, owner: Def, thisClass: Def | null | undefined, source?: string) {
    const inner: Context = {
      scope: newScope("function", ctx.scope, thisClass),
      owner,
      prefix: owner === ctx.owner ? ctx.prefix : [...ctx.prefix, owner.name],
    };
    const single = field(fn, "parameter");
    const params = single ? [single] : field(fn, "parameters")?.namedChildren ?? [];
    for (const param of params) {
      if (source !== undefined && param === params[0]) bindModule(param, source, inner.scope);
      else bindPattern(param, inner);
    }
    const body = field(fn, "body");
    const result = owner === ctx.owner ? null : resultOf(body);
    if (result?.type === "object") products.set(result.id, owner);
    else if (result) owner.result = functionValue(result) ? owner : plainType(pathOf(result), inner.scope);
    if (body) visit(body, inner);
  }

  const thisFor = (fn: Node, fallback: Def | null) => (fn.type === "arrow_function" ? undefined : fallback);

  function visitClass(node: Node, ctx: Context, name: string): Def {
    const def = b.define(name, "class", node, ctx);
    const info = def.cls!;
    const heritage = node.namedChildren.find((n) => n.type === "class_heritage");
    if (heritage) {
      const clause = heritage.namedChildren.find((n) => n.type === "extends_clause");
      const base = clause ? field(clause, "value") : heritage.namedChildren[0];
      if (base && base.type !== "implements_clause") {
        const ref = plainType(pathOf(base), ctx.scope);
        if (ref) info.bases.push(ref);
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
          visitBody(fn, inner, method, def);
          continue;
        }
        const type = annotationType(field(member, "type"), ctx.scope) ?? newType(value, ctx.scope);
        if (type && nameNode) info.attrTypes.set(nameNode.text, type);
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
      const key = field(child, child.type === "pair" ? "key" : "name");
      const fn = child.type === "method_definition" ? child : child.type === "pair" ? functionValue(field(child, "value")) : null;
      if (key && fn) {
        const def = b.define(key.text.replace(/^["']|["']$/g, ""), "method", child, inner, fn);
        members.set(def.name, def);
        visitBody(fn, inner, def, thisFor(fn, null));
        continue;
      }
      const value = child.type === "pair" ? unwrap(field(child, "value")!) : child;
      if (key && value.type === "object") {
        members.set(key.text.replace(/^["']|["']$/g, ""), { members: visitObject(value, inner, key.text) });
        continue;
      }
      const path = value.type === "shorthand_property_identifier" ? [value.text] : pathOf(value);
      if (!path.includes("?")) members.set((key ?? value).text.replace(/^["']|["']$/g, ""), { path, scope: ctx.scope });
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
      bindPattern(target, ctx);
      const from = target.type === "object_pattern" ? resultOrigin(value, ctx.scope) : undefined;
      if (from?.direct) {
        for (const child of target.namedChildren) {
          const local = child.type === "pair_pattern" ? field(child, "value")! : child;
          const part = child.type === "pair_pattern" ? field(child, "key")!.text : child.text;
          if (/identifier/.test(local.type)) names.set(local.text, { t: "local", from: { ...from, part } });
        }
      }
      if (value) visit(value, ctx);
      return;
    }
    const name = target.text;
    if (targets.some(isModuleExports)) exports.set("default", { t: "alias", name });
    const fn = functionValue(value);
    if (fn) {
      const def = b.define(name, "function", node, ctx, fn);
      names.set(name, { t: "def", def });
      visitBody(fn, ctx, def, thisFor(fn, null));
    } else if (value?.type === "class") {
      names.set(name, { t: "def", def: visitClass(value, ctx, name) });
    } else if (value && unwrap(value).type === "object") {
      const members = visitObject(unwrap(value), ctx, name);
      if (members.size) names.set(name, { t: "object", members });
      else bindLocal(ctx.scope, name);
    } else {
      const type = annotationType(field(node, "type"), ctx.scope) ?? newType(value, ctx.scope);
      // `const save = debounce(saveNow)` is another way to call saveNow.
      const path = value ? pathOf(wrapped(value)[0] ?? value) : ["?"];
      if (!type && !path.includes("?")) bindRef(ctx.scope, name, path);
      else {
        bindLocal(ctx.scope, name, type, resultOrigin(value, ctx.scope));
      }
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
        owner.def.cls ??= { members: new Map(), attrTypes: new Map(), bases: [] };
        owner.def.cls.members.set(name, def);
      } else if (target.length === 2 && owner?.t === "object") {
        owner.members.set(name, def);
      } else if (target.length === 2 && owner?.t === "local" && !owner.type) {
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
      const thisClass = main[1] === "prototype" && cls?.t === "def" ? cls.def : null;
      return visitBody(fn, ctx, def, thisFor(fn, thisClass));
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
          exports.set(key, "path" in member ? { t: "ref", ref: member } : "members" in member ? { t: "object", ...member } : { t: "def", def: member });
        }
        return;
      }
    }
    for (const path of paths) {
      const name = path[path.length - 1];
      const isNamedExport = path[0] === "exports" ? path.length === 2 : path.length === 3 && path[0] === "module" && path[1] === "exports";
      if (isNamedExport && value.type === "identifier") exports.set(name, { t: "alias", name: value.text });
      if (path.length === 2 && path[0] === "this") {
        const type = newType(value, ctx.scope) ?? localType(value, ctx.scope);
        const attrs = nearestThis(ctx.scope)?.cls?.attrTypes;
        if (type && attrs && !attrs.has(name)) attrs.set(name, type);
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

  /** `this.db = db`, where `db` is a parameter with a written type. */
  function localType(node: Node, scope: Scope): TypeRef | undefined {
    const binding = node.type === "identifier" ? scope.names.get(node.text) : undefined;
    return binding?.t === "local" ? binding.type : undefined;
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
      for (const spec of clause?.namedChildren ?? []) {
        const imported = field(spec, "name")!.text;
        exports.set(field(spec, "alias")?.text ?? imported, { t: "import", ref: { source, imported } });
      }
      return;
    }
    if (clause) {
      for (const spec of clause.namedChildren) {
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
        visitBody(fn, ctx, def, thisFor(fn, null));
      } else if (value.type === "class") {
        exports.set("default", { t: "def", def: visitClass(value, ctx, field(value, "name")?.text ?? "default") });
      } else if (value.type === "object") {
        exports.set("default", { t: "object", members: visitObject(value, ctx, "default") });
      } else {
        const inner = wrapped(value)[0];
        const path = inner ? pathOf(inner) : ["?"];
        if (!path.includes("?")) exports.set("default", { t: "ref", ref: { path, scope: ctx.scope } });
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

  function visit(node: Node, ctx: Context) {
    switch (node.type) {
      case "comment":
      case "string":
      case "identifier":
      case "type_annotation":
      case "interface_declaration":
      case "type_alias_declaration":
      case "type_arguments":
        return;
      case "import_statement":
        return visitImport(node);
      case "export_statement":
        return visitExport(node, ctx);
      case "function_declaration":
      case "generator_function_declaration": {
        const name = field(node, "name")!.text;
        const def = b.define(name, "function", node, ctx);
        ctx.scope.names.set(name, { t: "def", def });
        return visitBody(node, ctx, def, null);
      }
      case "class_declaration":
      case "abstract_class_declaration": {
        const name = field(node, "name")!.text;
        const def = visitClass(node, ctx, name);
        ctx.scope.names.set(name, { t: "def", def });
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
      case "for_in_statement":
        bindPattern(field(node, "left"), ctx);
        return visitChildren(node, ctx);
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
        else if (last === "call" || last === "apply" || TRANSACTION_MODES.test(last)) b.call(path.slice(0, -1), node, ctx, headType(fn, ctx.scope));
        else b.call(path, node, ctx, headType(fn, ctx.scope), path[0] === "?" ? originOf(fn, ctx.scope) : undefined);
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
