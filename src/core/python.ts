import type { Node } from "web-tree-sitter";
import { bindLocal, bindRef, FileBuilder, newScope, type Context } from "./builder";
import type { Def, ParsedFile, TypeRef, Scope } from "./model";

const field = (node: Node, name: string) => node.childForFieldName(name);

/** `a.b.c` as a path. Anything that isn't a plain name becomes a "?" head. */
function pathOf(node: Node): string[] {
  if (node.type === "identifier") return [node.text];
  if (node.type === "attribute") {
    return [...pathOf(field(node, "object")!), field(node, "attribute")!.text];
  }
  return ["?"];
}

/** The callee of the innermost call at the head of `Foo().bar`. */
function headCall(node: Node): Node | null {
  while (node.type === "attribute") node = field(node, "object")!;
  return node.type === "call" ? field(node, "function") : null;
}

function plainType(path: string[], scope: Scope): TypeRef | undefined {
  return path.includes("?") ? undefined : { path, scope };
}

/** Reads `Foo`, `mod.Foo`, `"Foo"`, `Optional[Foo]` and `Foo | None`. */
function annotationType(node: Node | null, scope: Scope): TypeRef | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "type":
      return annotationType(node.namedChildren[0], scope);
    case "identifier":
    case "attribute":
      return plainType(pathOf(node), scope);
    case "string": {
      const name = node.text.replace(/^["']|["']$/g, "");
      return /^[\w.]+$/.test(name) ? { path: name.split("."), scope } : undefined;
    }
    case "binary_operator":
    case "union_type": {
      const options = node.namedChildren.filter((n) => n.text !== "None");
      return options.length === 1 ? annotationType(options[0], scope) : undefined;
    }
    case "generic_type":
      if (node.namedChildren[0]?.text !== "Optional") return undefined;
      return annotationType(node.namedChildren[1]?.namedChildren[0] ?? null, scope);
    default:
      return undefined;
  }
}

function valueType(node: Node | null, scope: Scope): TypeRef | undefined {
  if (node?.type === "await") node = node.namedChildren[0];
  return node?.type === "call" ? plainType(pathOf(field(node, "function")!), scope) : undefined;
}

export function parsePython(path: string, root: Node): ParsedFile {
  const b = new FileBuilder(path, root, "python");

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
    if (cls) cls.cls!.members.set(name, def);
    ctx.scope.names.set(name, { t: "def", def });

    const scope = newScope("function", ctx.scope);
    if (cls) scope.thisClass = cls;
    const inner: Context = { scope, owner: def, prefix: [...ctx.prefix, name] };
    const params = field(node, "parameters")?.namedChildren ?? [];
    params.forEach((param, i) => {
      const id = param.type === "identifier" ? param
        : field(param, "name") ?? param.namedChildren.find((n) => n.type === "identifier");
      if (id) {
        if (i === 0 && cls && !isStatic) scope.names.set(id.text, { t: "self", cls });
        else scope.names.set(id.text, { t: "local", type: annotationType(field(param, "type"), ctx.scope) });
      }
      const fallback = field(param, "value");
      if (fallback) visit(fallback, ctx);
    });
    visit(field(node, "body")!, inner);
  }

  function visitClass(node: Node, ctx: Context) {
    const name = field(node, "name")!.text;
    const def = b.define(name, "class", node, ctx);
    ctx.scope.names.set(name, { t: "def", def });
    for (const base of field(node, "superclasses")?.namedChildren ?? []) {
      if (base.type === "identifier" || base.type === "attribute") {
        def.cls!.bases.push({ path: pathOf(base), scope: ctx.scope });
      }
    }
    const inner: Context = { scope: newScope("class", ctx.scope), owner: def, prefix: [...ctx.prefix, name] };
    for (const child of field(node, "body")!.namedChildren) visit(child, inner, def);
  }

  function visitImport(node: Node, ctx: Context) {
    const names = ctx.scope.names;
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

  function bindTarget(target: Node, type: TypeRef | undefined, ctx: Context) {
    if (target.type === "identifier") bindLocal(ctx.scope, target.text, type);
    else if (target.type === "attribute") {
      const [head, attr, ...rest] = pathOf(target);
      const self = ctx.scope.names.get(head);
      const types = self?.t === "self" ? self.cls.cls!.attrTypes : null;
      if (types && type && rest.length === 0 && !types.has(attr)) types.set(attr, type);
    } else if (/pattern|tuple|list/.test(target.type)) {
      for (const child of target.namedChildren) bindTarget(child, undefined, ctx);
    }
  }

  function visit(node: Node, ctx: Context, cls: Def | null = null) {
    switch (node.type) {
      case "comment":
      case "identifier":
        return;
      case "decorated_definition": {
        const inner = field(node, "definition")!;
        const decorators = node.namedChildren.filter((n) => n.type === "decorator");
        // `@overload` stubs only describe types; the real function follows them.
        if (decorators.some((d) => /^@(\w+\.)?overload$/.test(d.text))) return;
        visitAll(decorators, ctx);
        if (inner.type === "class_definition") visitClass(inner, ctx);
        else visitFunction(inner, ctx, cls, decorators.some((d) => d.text === "@staticmethod"), decorators.some((d) => /^@([\w.]+\.)?(cached_)?property$/.test(d.text)));
        return;
      }
      case "function_definition":
        return visitFunction(node, ctx, cls, false);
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
        const type = annotationType(field(node, "type"), ctx.scope) ?? valueType(right, ctx.scope);
        const left = field(node, "left")!;
        const path = right ? pathOf(right) : ["?"];
        if (!type && left.type === "identifier" && !path.includes("?")) bindRef(ctx.scope, left.text, path);
        else bindTarget(left, type, ctx);
        // A type written on a class attribute also describes `self.<attribute>`.
        if (cls && type && left.type === "identifier") cls.cls!.attrTypes.set(left.text, type);
        // `self.on_save = save` hands a function over. A plain variable is only another name for it.
        if (right) (left.type === "identifier" ? visit : visitValue)(right, ctx);
        return;
      }
      case "named_expression": {
        const value = field(node, "value")!;
        bindTarget(field(node, "name")!, valueType(value, ctx.scope), ctx);
        return visit(value, ctx);
      }
      case "for_statement":
      case "for_in_clause":
        bindTarget(field(node, "left")!, undefined, ctx);
        return visitAll(node.namedChildren, ctx);
      case "as_pattern": {
        const value = node.namedChildren[0];
        const target = field(node, "alias")?.namedChildren[0];
        if (target) bindTarget(target, valueType(value, ctx.scope), ctx);
        return visit(value, ctx);
      }
      case "call": {
        const fn = field(node, "function")!;
        const path = pathOf(fn);
        const inner = path[0] === "?" ? headCall(fn) : null;
        if (inner?.text === "super") b.call(["super", ...path.slice(1)], node, ctx);
        else if (!(path.length === 1 && path[0] === "super")) {
          b.call(path, node, ctx, inner ? plainType(pathOf(inner), ctx.scope) : undefined);
        }
        return visitAll(node.namedChildren, ctx);
      }
      case "argument_list":
      case "list":
      case "tuple":
      case "return_statement":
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
