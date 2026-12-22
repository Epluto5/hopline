import type { Node } from "web-tree-sitter";
import { docOf, fileDoc, readFunction } from "./facts";
import type { Binding, Call, Def, DefKind, Origin, ParsedFile, Scope, TypeRef } from "./model";

export interface Context {
  scope: Scope;
  /** The definition that calls found here belong to. */
  owner: Def;
  /** Enclosing names, for building `Outer.inner`. */
  prefix: string[];
}

export const line = (node: Node) => node.startPosition.row + 1;

export function newScope(kind: Scope["kind"], parent: Scope | null, thisClass?: Def | null): Scope {
  return { kind, parent, names: new Map(), thisClass };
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
      def.cls = { members: new Map(), attrTypes: new Map(), bases: [] };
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

  call(path: string[] | null, node: Node, ctx: Context, headType?: TypeRef, headFrom?: Origin) {
    if (!path || path.length === 0) return;
    const call: Call = { from: ctx.owner, path, scope: ctx.scope, line: line(node) };
    if (headType) call.headType = headType;
    if (headFrom) call.headFrom = headFrom;
    this.file.calls.push(call);
  }

  /** Records a plain name used as a value, which matters if it turns out to be a function. */
  handoff(path: string[], node: Node, ctx: Context) {
    if (path.includes("?")) return;
    this.file.calls.push({ from: ctx.owner, path, scope: ctx.scope, line: line(node), handoff: true });
  }
}

/** Give a variable the meaning of the name it is set to, unless it already has one. */
export function bindRef(scope: Scope, name: string, path: string[]) {
  if (!scope.names.has(name)) scope.names.set(name, { t: "ref", ref: { path, scope } });
}

/** Record a variable without hiding a function or import already known by that name. */
export function bindLocal(scope: Scope, name: string, type?: TypeRef, from?: Origin) {
  const existing: Binding | undefined = scope.names.get(name);
  if (!existing || (existing.t === "local" && !existing.type)) {
    scope.names.set(name, { t: "local", ...(type && { type }), ...(from && { from }) });
  }
}
