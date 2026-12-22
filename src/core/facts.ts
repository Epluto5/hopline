import type { Node } from "web-tree-sitter";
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
const COMMENT_MARKS = /^\s*(\/\*+|\*\/|\*(?!\*)|\/\/+|#+!?)\s?|\s*\*\/\s*$/gm;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const lines = (node: Node) => ({ line: node.startPosition.row + 1, endLine: node.endPosition.row + 1 });

/** The first paragraph of a docstring or comment, without markup. */
export function cleanDoc(raw: string): string | undefined {
  const text = raw
    .replace(/:\w+(?::\w+)?:`~?([^`<]*?)(?:\s*<[^`]*>)?`/g, "$1")
    .replace(/\{@link\s+([^}|]+)[^}]*\}/g, "$1")
    .replace(/\]\([^)]*\)/g, "]").replace(/[`[\]]/g, "");
  const kept: string[] = [];
  for (const line of text.trim().split("\n")) {
    // `---- Tickets ----` is a heading for what follows, not a description.
    if (!kept.length && /^\W*[-=─━*#]{2,}.*[-=─━*#]{3,}\s*$/.test(line)) continue;
    if (kept.length && !line.trim()) break;
    if (/^\s*(@\w+|:\w+[^:]*:|\.\. |>>>|-{3,}|={3,}|eslint|prettier|ts-|type:)/.test(line)) break;
    kept.push(line);
  }
  const doc = oneLine(kept.join(" "));
  return /[a-z]{2}/i.test(doc) ? doc : undefined;
}

/** The comment right above a definition. */
function commentAbove(node: Node): string | undefined {
  let anchor = node;
  while (anchor.parent && /^(export_statement|lexical_declaration|variable_declaration|expression_statement)$/.test(anchor.parent.type)) {
    anchor = anchor.parent;
  }
  const found: string[] = [];
  let row = anchor.startPosition.row;
  for (let c = anchor.previousNamedSibling; c?.type === "comment" && c.endPosition.row >= row - 1; c = c.previousNamedSibling) {
    // A comment at the end of a line of code describes that line.
    const before = c.previousNamedSibling;
    if (before && before.type !== "comment" && before.endPosition.row === c.startPosition.row) break;
    found.unshift(c.text);
    row = c.startPosition.row;
    if (c.text.startsWith("/*")) break;
  }
  return found.length ? cleanDoc(found.join("\n").replace(COMMENT_MARKS, "")) : undefined;
}

function docstring(body: Node | null): string | undefined {
  const first = body?.namedChildren.find((n) => n.type !== "comment");
  const string = first?.type === "expression_statement" ? first.namedChildren[0] : first;
  if (string?.type !== "string") return undefined;
  return cleanDoc(string.text.replace(/^[a-zA-Z]*("""|'''|"|')|("""|'''|"|')$/g, ""));
}

export function docOf(node: Node, body: Node | null, language: Language): string | undefined {
  return language === "python" ? docstring(body) : commentAbove(node);
}

/** What a whole file says about itself at the top. */
export function fileDoc(root: Node, language: Language): string | undefined {
  if (language === "python") return docstring(root);
  const first = root.namedChildren[0];
  // A comment that touches the next statement describes that statement.
  const next = root.namedChildren[1];
  if (first?.type !== "comment" || (next && next.startPosition.row <= first.endPosition.row + 1)) return undefined;
  return cleanDoc(first.text.replace(COMMENT_MARKS, ""));
}

function readParam(node: Node): Param | null {
  const child = (name: string) => node.childForFieldName(name);
  if (/^(comment|keyword_separator|positional_separator|this)$/.test(node.type)) return null;
  const inner = child("name") ?? child("pattern") ?? child("left") ?? node.namedChildren[0] ?? node;
  const text = (inner.type === "identifier" || node.namedChildCount ? inner : node).text;
  const isRest = /^(\*|\.\.\.)/.test(node.text);
  const destructured = /^[[{]/.test(text);
  const type = child("type")?.text.replace(/^:\s*/, "");
  const fallback = child("value") ?? child("right");
  return {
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

const simple = (node: Node | null) => (node && /^[\w.$]{1,40}(\(\))?$/.test(node.text) ? node.text : undefined);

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
      const ends = body && contains(body, /^(raise_statement|throw_statement)$/) ? "error"
        : body && contains(body, /^return_statement$/) ? "return" : undefined;
      return { kind: "check", ...at, ...(ends && { ends }) };
    }
    case "switch_statement":
    case "match_statement":
      return { kind: "choose", ...at };
    case "for_statement":
    case "for_in_statement": {
      const over = simple(field("right"));
      return { kind: "repeat", ...at, ...(over && { subject: [over] }) };
    }
    case "while_statement":
    case "do_statement":
      return { kind: "repeat", ...at, whileLoop: true };
    case "try_statement":
      return { kind: "attempt", ...at };
    case "with_statement":
      return { kind: "borrow", ...at };
    case "return_statement":
      return { kind: "return", ...at, ...(node.namedChildCount === 0 && { empty: true }) };
    case "raise_statement":
    case "throw_statement":
      return { kind: "fail", ...at };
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
      return { kind: "set", ...at, subject: names(field("left")) };
    case "lexical_declaration":
    case "variable_declaration": {
      const parts = node.namedChildren.filter((n) => n.type === "variable_declarator");
      const isFunction = parts.every((n) => /function/.test(n.childForFieldName("value")?.type ?? ""));
      return { kind: isFunction ? "define" : "set", ...at, subject: parts.flatMap((n) => names(n.childForFieldName("name"))) };
    }
    default:
      return { kind: "do", ...at };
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

  const count = (n: Node) => {
    if (NESTED.has(n.type)) return;
    if (LOOPS.has(n.type)) facts.loops++;
    if (BRANCHES.has(n.type)) facts.branches++;
    const operator = n.childForFieldName("operator")?.text;
    if (LOOPS.has(n.type) || BRANCHES.has(n.type) || n.type === "except_clause" || n.type === "catch_clause"
      || n.type === "boolean_operator" || (n.type === "binary_expression" && /^(&&|\|\||\?\?)$/.test(operator ?? ""))) facts.complexity++;
    if (n.type === "yield" || n.type === "yield_expression") facts.isGenerator = true;
    if (n.type === "return_statement" && n.namedChildCount) facts.returnsValue = true;
    if (n.type === "raise_statement" || n.type === "throw_statement") {
      const name = n.namedChildren[0]?.text.match(/^(?:new\s+)?([A-Za-z_][\w.]*)/)?.[1];
      if (name && /^[A-Z]|\.[A-Z]/.test(name) && !facts.raises.includes(name)) facts.raises.push(name);
    }
    for (const child of n.namedChildren) count(child);
  };
  if (NESTED.has(body.type)) {
    // `const f = () => () => ...` only returns the inner function.
    facts.steps = [{ kind: "return", ...lines(body) }];
    return facts;
  }
  count(body);
  facts.steps = body.type === "block" || body.type === "statement_block"
    ? body.namedChildren.map(readStep).filter((s) => s !== null)
    : [{ kind: "return", ...lines(body) }];
  return facts;
}
