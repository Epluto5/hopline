import type { Node } from "web-tree-sitter";
import { docOf, fileDoc, readFunction } from "./facts";
import { touchOf } from "./meaning";
import type { Binding, Def, DefKind, Flow, ParsedFile, Scope, Member } from "./model";

export interface Context {
  scope: Scope;
  /** The definition that calls found here belong to. */
  owner: Def;
  /** Enclosing names, for building `Outer.inner`. */
  prefix: string[];
}

export const line = (node: Node) => node.startPosition.row + 1;

export function newScope(kind: Scope["kind"], parent: Scope | null, owner?: Def | Map<string, Member> | null): Scope {
  return owner instanceof Map ? { kind, parent, names: new Map(), thisClass: null, thisObject: owner } : { kind, parent, names: new Map(), thisClass: owner };
}

/** Collects definitions and calls while a language walker visits one file. */
export class FileBuilder {
  readonly file: ParsedFile;

  constructor(path: string, root: Node, private readonly language: "python" | "javascript") {
    const module: Def = {
      id: path,
      name: path.slice(path.lastIndexOf("/") + 1),
      qualname: path,
      kind: "module",
      file: path,
      startLine: 1,
      endLine: root.endPosition.row + 1,
      doc: fileDoc(root, language),
    };
    this.file = {
      path,
      module,
      defs: [module],
      calls: [],
      scope: newScope("module", null),
      exports: new Map(),
      starExports: [],
      imports: new Set(),
      hasSyntaxErrors: root.hasError,
    };
  }

  root(): Context {
    return { scope: this.file.scope, owner: this.file.module, prefix: [] };
  }

  /** Adds a function or class to the map. `fn` is the function itself, when `node` is a wrapper such as `const name = ...`. */
  define(name: string, kind: DefKind, node: Node, ctx: Context, fn: Node = node): Def {
    const qualname = [...ctx.prefix, name].join(".");
    const def: Def = {
      id: `${this.file.path}#${qualname}@${line(node)}`,
      name,
      qualname,
      kind,
      file: this.file.path,
      startLine: line(node),
      endLine: node.endPosition.row + 1,
    };
    if (kind === "class") {
      def.cls = { members: new Map(), attrs: new Map(), bases: [] };
      def.doc = docOf(node, node.childForFieldName("body"), this.language);
    } else {
      def.facts = readFunction(node, fn, this.language);
      // `save — stores the cart` needs no name in front.
      const intro = def.facts.doc?.match(/^([\w$.]+)(\(\))?\s*(—|–|-|:)\s+(.+)$/s);
      def.doc = def.facts.doc = intro?.[1] === name ? intro[4] : def.facts.doc;
    }
    this.file.defs.push(def);
    return def;
  }

  /** Notes when code reaches out of the program. */
  touch(node: Node, ctx: Context) {
    const touch = touchOf(node, this.language);
    if (!touch) return;
    // In `def run(open): open()`, it is whatever the caller passes.
    if (!touch.via.includes(".")) {
      for (let scope: Scope | null = ctx.scope; scope && scope.kind !== "module"; scope = scope.parent) if (scope.names.get(touch.via)?.t === "local") return;
    }
    (ctx.owner.touches ??= []).push(touch);
  }

  call(path: string[] | null, node: Node, ctx: Context, flow?: Flow) {
    this.touch(node, ctx);
    if (path?.length) this.file.calls.push({ from: ctx.owner, path, scope: ctx.scope, line: line(node), ...(flow && { flow }) });
  }

  /** Records a plain name used as a value, which matters if it turns out to be a function. */
  handoff(path: string[], node: Node, ctx: Context) {
    if (path.includes("?")) return;
    this.file.calls.push({ from: ctx.owner, path, scope: ctx.scope, line: line(node), handoff: true });
  }

  /** Records `user.name`, which matters if it turns out to be a property that runs code. */
  read(path: string[], node: Node, ctx: Context, flow?: Flow) {
    this.touch(node, ctx);
    this.file.calls.push({ from: ctx.owner, path, scope: ctx.scope, line: line(node), read: true, ...(flow && { flow }) });
  }
}

/** The scope that a new name belongs to. */
function home(scope: Scope): Scope {
  while (scope.isNarrow) scope = scope.parent!;
  return scope;
}

export const setName = (scope: Scope, name: string, binding: Binding) => home(scope).names.set(name, binding);

/** Give a variable the meaning of the name it is set to, unless it already has one. */
export function bindRef(scope: Scope, name: string, path: string[]) {
  const { names } = home(scope);
  if (!names.has(name)) names.set(name, { t: "ref", ref: { path, scope } });
}

const MAX_OPTIONS = 4;

/** Records a variable without hiding a function or import already known by that name. Set more than once, it can be any of the values. */
export function bindLocal(scope: Scope, name: string, flow?: Flow) {
  const { names } = home(scope);
  const existing = names.get(name);
  if (!existing || (existing.t === "local" && !existing.flow)) names.set(name, { t: "local", ...(flow && { flow }) });
  else if (existing.t === "local" && flow) existing.flow = mixed(existing.flow!, flow);
}

/** One of two values. A written type says it all, so that stays as it is. */
export function mixed(before: Flow, flow: Flow): Flow {
  if (before.f === "type") return before;
  if (before.f !== "either") return { f: "either", of: [before, flow] };
  if (before.of.length < MAX_OPTIONS) before.of.push(flow);
  return before;
}
