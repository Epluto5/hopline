import type { Node } from "web-tree-sitter";
import { messageOf, nameOf, readCondition, readResult } from "./meaning";
import type { Facts, Param, Step } from "./model";

type Language = "python" | "javascript";

const LOOPS = new Set([
  "for_statement", "while_statement", "for_in_statement", "do_statement",
  "list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression",
]);
const BRANCHES = new Set([
  "if_statement", "elif_clause", "conditional_expression", "ternary_expression", "case_clause", "switch_case",
]);
/** Code inside these belongs to another function. */
const NESTED = new Set([
  "function_definition", "class_definition", "lambda", "function_declaration", "generator_function_declaration",
  "class_declaration", "arrow_function", "function_expression", "generator_function", "method_definition", "class",
]);
const COMMENT_MARKS = /^[^\S\n]*(\/\*+|\*\/|\*(?!\*)|\/\/+|#+!?)\s?|\*\/\s*$/gm;
/** Only the start of a comment is read, so that a huge one can't hold up the page. */
const MAX_COMMENT = 8000;
const MAX_COMMENT_LINES = 200;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const lines = (node: Node) => ({ line: node.startPosition.row + 1, endLine: node.endPosition.row + 1 });

const isHeading = (line: string) => /^\W*[-=─━*#]{2}/.test(line) && /[-=─━*#]{3}$/.test(line.trimEnd()) && line.trim().length > 4;

/** The first paragraph of a docstring or comment, without markup. */
export function cleanDoc(raw: string): string | undefined {
  const text = raw.slice(0, MAX_COMMENT)
    .replace(/:\w+(?::\w+)?:`~?([^`<]*?)(?:\s*<[^`]*>)?`/g, "$1")
    .replace(/\{@link\s+([^\s}|][^}|]*)(?:\|[^}]*)?\}/g, "$1")
    .replace(/\]\([^)]*\)/g, "]").replace(/[`[\]]/g, "");
  const kept: string[] = [];
  for (const line of text.trim().split("\n")) {
    // `---- Tickets ----` is a heading for what follows, not a description.
    if (!kept.length && isHeading(line)) continue;
    if (kept.length && !line.trim()) break;
    if (/^\s*(@\w+|:\w+[^:]*:|\.\. |>>>|-{3,}|={3,}|eslint|prettier|ts-|type:)/.test(line)) break;
    kept.push(line);
  }
  const doc = oneLine(kept.join(" "));
  return /[a-z]{2}/i.test(doc) ? doc : undefined;
}

/** The comment right above a definition, as written. */
export function commentAbove(node: Node): string {
  let anchor = node;
  while (anchor.parent && /^(export_statement|lexical_declaration|variable_declaration|expression_statement)$/.test(anchor.parent.type)) {
    anchor = anchor.parent;
  }
  const found: string[] = [];
  let row = anchor.startPosition.row;
  for (let c = anchor.previousNamedSibling; c?.type === "comment" && c.endPosition.row >= row - 1 && found.length < MAX_COMMENT_LINES; c = c.previousNamedSibling) {
    // A comment at the end of a line of code describes that line.
    const before = c.previousNamedSibling;
    if (before && before.type !== "comment" && before.endPosition.row === c.startPosition.row) break;
    found.push(c.text);
    row = c.startPosition.row;
    if (c.text.startsWith("/*")) break;
  }
  return found.reverse().join("\n").slice(0, MAX_COMMENT);
}

function docstring(body: Node | null): string | undefined {
  const first = body?.namedChildren.find((n) => n.type !== "comment");
  const string = first?.type === "expression_statement" ? first.namedChildren[0] : first;
  if (string?.type !== "string") return undefined;
  return cleanDoc(string.text.trimEnd().replace(/^[a-zA-Z]*("""|'''|"|')|("""|'''|"|')$/g, ""));
}

export function docOf(node: Node, body: Node | null, language: Language): string | undefined {
  return language === "python" ? docstring(body) : cleanDoc(commentAbove(node).replace(COMMENT_MARKS, ""));
}

/** What a whole file says about itself at the top. */
export function fileDoc(root: Node, language: Language): string | undefined {
  if (language === "python") return docstring(root);
  const first = root.namedChildren[0];
  // A comment that touches the next statement describes that statement.
  const next = root.namedChildren[1];
  if (first?.type !== "comment" || (next && next.startPosition.row <= first.endPosition.row + 1)) return undefined;
  return cleanDoc(first.text.slice(0, MAX_COMMENT).replace(COMMENT_MARKS, ""));
}

function readParam(node: Node): Param | null {
  const child = (name: string) => node.childForFieldName(name);
  if (/^(comment|keyword_separator|positional_separator|this)$/.test(node.type)) return null;
  const inner = /^(object|array)_pattern$/.test(node.type) ? node : child("name") ?? child("pattern") ?? child("left") ?? node.namedChildren[0] ?? node;
  const text = (inner.type === "identifier" || node.namedChildCount ? inner : node).text;
  const isRest = /^(\*|\.\.\.)/.test(node.text);
  const destructured = /^[[{]/.test(text);
  const type = child("type")?.text.replace(/^:\s*/, "");
  const fallback = child("value") ?? child("right");
  const parts = destructured ? inner.namedChildren.map((n) => (n.childForFieldName("key") ?? n.childForFieldName("left") ?? n).text).filter((n) => /^[\w$]+$/.test(n)) : [];
  return {
    ...(parts.length && { parts }),
    name: destructured ? "options" : text.replace(/^(\*+|\.{3})/, ""),
    ...(type && { type: oneLine(type) }),
    ...(fallback && { fallback: oneLine(fallback.text) }),
    optional: !!fallback || node.type === "optional_parameter",
    rest: isRest,
  };
}

function names(node: Node | null): string[] {
  if (!node) return [];
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") return [node.text];
  if (/pattern|tuple|list/.test(node.type)) return node.namedChildren.flatMap(names);
  if (node.type === "attribute" || node.type === "member_expression") return [node.text];
  return [];
}

/** What a loop goes through: `rows` in `enumerate(rows)`, `rows.items()` and `Object.entries(rows)`. */
function sequence(node: Node | null): string | undefined {
  if (!node) return undefined;
  const name = nameOf(node);
  if (name || !/^call/.test(node.type)) return name;
  const callee = node.childForFieldName("function")!;
  const args = node.childForFieldName("arguments")?.namedChildren ?? [];
  if (/^(enumerate|reversed|sorted|list|set|tuple|Object\.(entries|keys|values))$/.test(callee.text)) return sequence(args[0]);
  const [, owner] = callee.text.match(/^([\w.$]{1,40})\.(items|keys|values|entries)$/) ?? [];
  return owner ?? (args.length ? undefined : nameOf(callee));
}

/** `items.forEach(...)` and `items.map(...)` are loops too. */
function loopCall(node: Node): string | undefined {
  if (node.type === "await_expression") node = node.namedChildren[0];
  if (node?.type !== "call_expression") return undefined;
  const callee = node.childForFieldName("function")!;
  return callee.type === "member_expression" && callee.childForFieldName("property")!.text === "forEach" ? sequence(callee.childForFieldName("object")) : undefined;
}

const PLAIN = /^(none|null|undefined|true|false|integer|float|number|string)$/;
const isPlain = (node: Node | null) => !!node && (PLAIN.test(node.type) || (/^(list|dictionary|array|object)$/.test(node.type) && !node.namedChildCount));

/** Whether a block always ends with `return` or an error. */
function surely(body: Node): boolean {
  const last = /block/.test(body.type) ? body.namedChildren.filter((n) => n.type !== "comment").pop() : body;
  return !!last && /^(return|raise|throw)_statement$/.test(last.type);
}

function find(node: Node, types: RegExp): Node | undefined {
  if (types.test(node.type)) return node;
  for (const child of node.namedChildren) {
    const hit = NESTED.has(child.type) ? undefined : find(child, types);
    if (hit) return hit;
  }
  return undefined;
}


function contains(node: Node, types: RegExp): boolean {
  if (types.test(node.type)) return true;
  return node.namedChildren.some((c) => !NESTED.has(c.type) && contains(c, types));
}

function readStep(raw: Node): Step | null {
  const node = raw.type === "expression_statement" && raw.namedChildCount ? raw.namedChildren[0] : raw;
  const at = lines(raw);
  const field = (name: string) => node.childForFieldName(name);
  switch (node.type) {
    case "comment":
    case "string":
    case "pass_statement":
    case "global_statement":
    case "nonlocal_statement":
    case "import_statement":
    case "import_from_statement":
    case "empty_statement":
      return null;
    case "if_statement": {
      const body = field("consequence");
      const error = body && find(body, /^(raise_statement|throw_statement)$/);
      const ends = error ? "error" : body && contains(body, /^return_statement$/) ? "return" : undefined;
      const condition = field("condition");
      const asks = readCondition(condition);
      const test = condition ? oneLine(condition.text).replace(/^\((.*)\)$/, "$1") : "";
      const message = error && messageOf(error);
      return {
        kind: "check", ...at, ...(ends && { ends }), ...(ends && surely(body!) && { surely: true }), ...(asks && { asks }),
        ...(test && test.length <= 60 && { test }), ...(message && { message }), ...(field("alternative") && { otherwise: true }),
      };
    }
    case "switch_statement":
    case "match_statement":
      return { kind: "choose", ...at };
    case "for_statement":
    case "for_in_statement": {
      const over = sequence(field("right"));
      return { kind: "repeat", ...at, ...(over && { subject: [over] }) };
    }
    case "while_statement":
    case "do_statement":
      return { kind: "repeat", ...at, whileLoop: true };
    case "try_statement":
      return { kind: "attempt", ...at };
    case "with_statement":
      return { kind: "borrow", ...at };
    case "return_statement": {
      const name = nameOf(node.namedChildren[0] ?? null);
      const said = name && !/^(None|null|undefined|true|false|True|False|self|this)$/.test(name) ? name : undefined;
      const gives = node.namedChildCount ? readResult([node.namedChildren[0]], new Map()) : undefined;
      return { kind: "return", ...at, ...(node.namedChildCount === 0 && { empty: true }), ...(said ? { subject: [said] } : gives && { gives }) };
    }
    case "raise_statement":
    case "throw_statement": {
      const message = messageOf(node);
      return { kind: "fail", ...at, ...(message && { message }) };
    }
    case "yield":
      return { kind: "yield", ...at };
    case "function_definition":
    case "decorated_definition":
    case "class_definition":
    case "function_declaration":
    case "class_declaration": {
      const name = (field("definition") ?? node).childForFieldName("name");
      return { kind: "define", ...at, ...(name && { subject: [name.text] }) };
    }
    case "assignment":
    case "augmented_assignment":
    case "assignment_expression":
    case "augmented_assignment_expression":
      return { kind: "set", ...at, subject: names(field("left")), ...(isPlain(field("right")) && { plain: true }) };
    case "lexical_declaration":
    case "variable_declaration": {
      const parts = node.namedChildren.filter((n) => n.type === "variable_declarator");
      const isFunction = parts.every((n) => /function/.test(n.childForFieldName("value")?.type ?? ""));
      const plain = parts.length > 0 && parts.every((n) => isPlain(n.childForFieldName("value")));
      return { kind: isFunction ? "define" : "set", ...at, subject: parts.flatMap((n) => names(n.childForFieldName("name"))), ...(plain && { plain }) };
    }
    default: {
      const over = loopCall(node);
      return over ? { kind: "repeat", ...at, subject: [over] } : { kind: "do", ...at };
    }
  }
}

/** Everything about a function that can be read from its own code. */
export function readFunction(node: Node, fn: Node, language: Language): Facts {
  const body = fn.childForFieldName("body");
  const params = fn.childForFieldName("parameters") ?? fn.childForFieldName("parameter");
  const returns = fn.childForFieldName("return_type")?.text.replace(/^:\s*/, "");
  const facts: Facts = {
    doc: docOf(node, body, language),
    params: (params?.type === "identifier" ? [params] : params?.namedChildren ?? []).map(readParam).filter((p) => p !== null),
    signature: oneLine(`${params?.text ?? "()"}${returns ? ` -> ${returns}` : ""}`),
    isAsync: fn.children.some((c) => c.type === "async"),
    isGenerator: false,
    returnsValue: !!body && language === "javascript" && body.type !== "statement_block",
    branches: 0, loops: 0, complexity: 1, raises: [], steps: [],
  };
  if (returns) facts.returns = oneLine(returns);
  if (!body) return facts;

  const returned: Node[] = [];
  const assigned = new Map<string, Node[]>();
  const assign = (name: Node | null, value: Node | null) => {
    if (name?.type === "identifier" && value) assigned.set(name.text, [...(assigned.get(name.text) ?? []), value]);
  };
  const count = (n: Node) => {
    // Asking a node for its type takes a while, and this runs for every node there is.
    const { type } = n;
    if (NESTED.has(type)) return;
    const isLoop = LOOPS.has(type);
    const isBranch = BRANCHES.has(type);
    if (isLoop) facts.loops++;
    if (isBranch) facts.branches++;
    if (isLoop || isBranch || type === "except_clause" || type === "catch_clause" || type === "boolean_operator"
      || (type === "binary_expression" && /^(&&|\|\||\?\?)$/.test(n.childForFieldName("operator")?.text ?? ""))) facts.complexity++;
    switch (type) {
      case "identifier": case "string": case "comment":
        return;
      case "yield": case "yield_expression":
        facts.isGenerator = true;
        break;
      case "return_statement": {
        const value = n.namedChildren[0];
        if (value) {
          facts.returnsValue = true;
          returned.push(value);
        }
        break;
      }
      case "raise_statement": case "throw_statement": {
        const name = n.namedChildren[0]?.text.match(/^(?:new\s+)?([A-Za-z_][\w.]*)/)?.[1];
        if (name && /^[A-Z]|\.[A-Z]/.test(name) && !facts.raises.includes(name)) facts.raises.push(name);
        break;
      }
      case "variable_declarator":
        assign(n.childForFieldName("name"), n.childForFieldName("value"));
        break;
      case "assignment": case "augmented_assignment": case "assignment_expression":
        assign(n.childForFieldName("left"), n.childForFieldName("right"));
    }
    for (const child of n.namedChildren) count(child);
  };
  if (NESTED.has(body.type)) {
    // `const f = () => () => ...` only returns the inner function.
    facts.steps = [{ kind: "return", ...lines(body) }];
    facts.gives = { kind: "function" };
    return facts;
  }
  count(body);
  const isBlock = body.type === "block" || body.type === "statement_block";
  facts.steps = isBlock ? body.namedChildren.map(readStep).filter((s) => s !== null) : [{ kind: "return", ...lines(body) }];
  const gives = readResult(isBlock ? returned : [body], assigned);
  if (gives) facts.gives = gives;
  if (gives && !isBlock) facts.steps[0].gives = gives;
  return facts;
}
