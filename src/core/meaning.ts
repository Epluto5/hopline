/** Reads what single expressions mean, as far as the code itself says so: conditions, results and effects. */

import type { Node } from "web-tree-sitter";
import type { Condition, ParsedFile, Result, Test, Touch, TouchKind } from "./model";

type Language = "python" | "javascript";

const field = (node: Node, name: string) => node.childForFieldName(name);
const unwrap = (node: Node): Node => {
  while (/^(parenthesized_expression|await|await_expression|as_expression|satisfies_expression|non_null_expression)$/.test(node.type) && node.namedChildren[0]) {
    node = node.namedChildren[0];
  }
  return node;
};

const NOTHING = /^(None|null|undefined)$/;

/** A short name for a value: `user`, `user.name`, or `name` for `row["name"]`. */
export function nameOf(raw: Node | null): string | undefined {
  if (!raw) return undefined;
  const node = unwrap(raw);
  if (/^[\w$]+(\??\.[\w$]+){0,3}$/.test(node.text) && !/^\d/.test(node.text)) return node.text.replaceAll("?", "");
  if (node.type === "subscript" || node.type === "subscript_expression") {
    return (field(node, "subscript") ?? field(node, "index"))?.text.match(/^["']([\w -]{1,30})["']$/)?.[1];
  }
  return undefined;
}

/** A value that is short enough to show as it is. */
const literal = (node: Node) =>
  /^(string|integer|float|number|true|false)$/.test(node.type) && node.text.length <= 30 ? node.text.replace(/^["']|["']$/g, "") : undefined;

/** The thing in `len(x)` and `x.length`. */
function counted(raw: Node): string | undefined {
  const node = unwrap(raw);
  if (node.type === "call" && field(node, "function")?.text === "len") return nameOf(field(node, "arguments")?.namedChildren[0] ?? null);
  return node.type === "member_expression" && /^(length|size)$/.test(field(node, "property")!.text) ? nameOf(field(node, "object")) : undefined;
}

const OPPOSITE: Record<Test["is"], Test["is"]> = {
  set: "unset", unset: "set", empty: "filled", filled: "empty", same: "different", different: "same", more: "atMost", atMost: "more",
  less: "atLeast", atLeast: "less", in: "notIn", notIn: "in", a: "notA", notA: "a", yes: "no", no: "yes",
};

const COMPARE: Record<string, Test["is"]> = {
  "==": "same", "===": "same", is: "same", "!=": "different", "!==": "different", "is not": "different", "<>": "different",
  ">": "more", "<=": "atMost", "<": "less", ">=": "atLeast", in: "in", "not in": "notIn", instanceof: "a",
};

function readCompare(left: Node, operator: string, right: Node): Test | undefined {
  const is = COMPARE[operator];
  if (!is) return undefined;
  const of = nameOf(left);
  if (NOTHING.test(right.text) && of && /^(same|different)$/.test(is)) return { of, is: is === "same" ? "unset" : "set" };
  const list = counted(left);
  if (list && right.text === "0") {
    if (is === "same" || is === "atMost") return { of: list, is: "empty" };
    if (is === "different" || is === "more") return { of: list, is: "filled" };
  }
  if (list && right.text === "1" && (is === "less" || is === "atLeast")) return { of: list, is: is === "less" ? "empty" : "filled" };
  // `typeof x === "string"`
  if (left.type === "unary_expression" && left.text.startsWith("typeof ")) {
    const of = nameOf(field(left, "argument"));
    const than = literal(right);
    return of && than && /^(same|different)$/.test(is) ? { of, is: is === "same" ? "a" : "notA", than } : undefined;
  }
  const value = literal(right);
  const than = value ?? nameOf(right);
  if (of && than && /^(true|false)$/i.test(than) && /^(same|different)$/.test(is)) {
    return { of, is: /^true$/i.test(than) === (is === "same") ? "yes" : "no" };
  }
  return of && than ? { of, is, than, ...(value !== undefined && { literal: true }) } : undefined;
}

function readTest(raw: Node): Test | undefined {
  const node = unwrap(raw);
  if (node.type === "not_operator" || (node.type === "unary_expression" && field(node, "operator")?.text === "!")) {
    const inner = readTest(field(node, "argument")!);
    return inner && { ...inner, is: OPPOSITE[inner.is] };
  }
  if (node.type === "comparison_operator" && node.namedChildCount === 2) {
    const [left, right] = node.namedChildren;
    const operator = node.children.filter((c) => c.id !== left.id && c.id !== right.id).map((c) => c.text).join(" ");
    return readCompare(left, operator, right);
  }
  if (node.type === "binary_expression") return readCompare(field(node, "left")!, field(node, "operator")!.text, field(node, "right")!);
  if (node.type === "call" || node.type === "call_expression") {
    const args = field(node, "arguments")?.namedChildren ?? [];
    const callee = field(node, "function")!;
    if (callee.text === "isinstance" && args.length === 2) {
      const of = nameOf(args[0]);
      const than = nameOf(args[1]);
      return of && than ? { of, is: "a", than } : undefined;
    }
    const name = nameOf(callee);
    // `items.includes(x)` and `allowed.has(x)` ask whether x is one of them.
    const list = /\.(includes|has|contains)$/.test(name ?? "") ? name!.slice(0, name!.lastIndexOf(".")) : undefined;
    const item = args.length === 1 ? nameOf(args[0]) ?? literal(args[0]) : undefined;
    if (list && item) return { of: item, is: "in", than: list };
    return name && /^_*(is|has|can|should|was|are|needs|supports|allows|matches|exists|contains)([A-Z_]|$)/.test(name.slice(name.lastIndexOf(".") + 1)) ? { of: name, is: "yes" } : undefined;
  }
  const of = nameOf(node);
  return of ? { of, is: /^_*(is|has|can|should|was)[A-Z_]/.test(of.slice(of.lastIndexOf(".") + 1)) ? "yes" : "set" } : undefined;
}

const joinerOf = (node: Node) =>
  /^(and|&&)$/.test(field(node, "operator")?.text ?? "") ? "and" : /^(or|\|\|)$/.test(field(node, "operator")?.text ?? "") ? "or" : undefined;

/** `a and b and c` as its three parts. */
function chain(raw: Node, joiner: string): Node[] {
  const node = unwrap(raw);
  return joinerOf(node) === joiner ? [...chain(field(node, "left")!, joiner), ...chain(field(node, "right")!, joiner)] : [node];
}

const MAX_TESTS = 3;

/** What an `if` asks, when it is simple enough to put in words. */
export function readCondition(raw: Node | null): Condition | undefined {
  if (!raw) return undefined;
  const node = unwrap(raw);
  const joiner = joinerOf(node);
  const parts = joiner ? chain(node, joiner) : [node];
  const tests = parts.map(readTest).filter((t) => t !== undefined).slice(0, MAX_TESTS);
  return tests.length ? { tests, any: joiner === "or", ...(tests.length < parts.length && { more: true }) } : undefined;
}

/** The words an error is raised with. Values that are only known later become "…". */
export function messageOf(node: Node): string | undefined {
  const thrown = node.namedChildren[0];
  const args = thrown && field(thrown, "arguments");
  const first = args?.namedChildren.find((n) => /string/.test(n.type));
  if (!first || first.type === "concatenated_string") return undefined;
  const text = first.text.replace(/^[a-zA-Z]*("""|'''|"|'|`)|("""|'''|"|'|`)$/g, "")
    .replace(/\$?\{[^{}]*\}/g, "…").replace(/%[sdr]/g, "…").replace(/\\(["'`])/g, "$1").replace(/\\n|\s+/g, " ").trim();
  return text.length >= 4 && text.length <= 120 && /[a-z]{3}/i.test(text) ? text : undefined;
}

function kindOf(raw: Node): Result | undefined {
  const node = unwrap(raw);
  const text = node.text;
  switch (node.type) {
    case "true": case "false": case "not_operator": case "comparison_operator":
      return { kind: "answer" };
    case "string": case "template_string": case "concatenated_string":
      return { kind: "text" };
    case "integer": case "float": case "number":
      return { kind: "number" };
    case "list": case "list_comprehension": case "array":
      return { kind: "list" };
    case "tuple": case "expression_list": {
      const names = node.namedChildren.map(nameOf);
      return { kind: "several", names: names.every((n) => n !== undefined) ? names : [] };
    }
    case "dictionary": case "object": {
      const names = node.namedChildren.map((n) => {
        const key = n.type === "shorthand_property_identifier" ? n : field(n, "key") ?? field(n, "name");
        return key?.text.match(/^["']?([\w$ -]{1,30})["']?$/)?.[1];
      }).filter((n) => n !== undefined);
      return { kind: "record", names };
    }
    case "jsx_element": case "jsx_self_closing_element": case "jsx_fragment":
      return { kind: "view" };
    case "arrow_function": case "function_expression": case "lambda":
      return { kind: "function" };
    case "new_expression": {
      const name = nameOf(field(node, "constructor"));
      return name ? { kind: "new", names: [name] } : undefined;
    }
    case "unary_expression":
      return text.startsWith("!") ? { kind: "answer" } : text.startsWith("typeof") ? { kind: "text" } : undefined;
    case "binary_operator": case "binary_expression": {
      const operator = field(node, "operator")?.text ?? "";
      if (/^([=!]==?|[<>]=?|instanceof|in)$/.test(operator)) return { kind: "answer" };
      const [left, right] = [kindOf(field(node, "left")!), kindOf(field(node, "right")!)];
      if (/^(\+|%)$/.test(operator) && (left?.kind === "text" || (operator === "+" && right?.kind === "text"))) return { kind: "text" };
      return /^[-*/]$/.test(operator) && left?.kind !== "text" && left?.kind !== "list" && right?.kind !== "list" && (operator !== "/" || !!left || !!right || /^[\w.\s()/]+$/.test(text)) && (left?.kind === "number" || right?.kind === "number") ? { kind: "number" } : undefined;
    }
    case "conditional_expression": case "ternary_expression": {
      // Python writes `a if test else b`, so its first and last parts are the values.
      const parts = node.type === "conditional_expression" ? [node.namedChildren[0], node.namedChildren[2]] : [field(node, "consequence"), field(node, "alternative")];
      return parts.every((p) => !!p) ? agree(parts) : undefined;
    }
    case "call": case "call_expression": {
      const name = field(node, "function")?.text ?? "";
      if (/^(len|int|float|round|sum|abs|Number|parseInt|parseFloat|Math\.\w+)$/.test(name)) return { kind: "number" };
      if (/^(str|repr|String|JSON\.stringify|json\.dumps)$/.test(name) || /\.(join|format|strip|toUpperCase|toLowerCase|upper|lower|toFixed|trim|padStart|toString|toISOString)$/.test(name)) return { kind: "text" };
      if (/^(bool|Boolean|isinstance|any|all|hasattr|callable)$/.test(name) || /\.(startswith|endswith|startsWith|endsWith|includes|some|every|test)$/.test(name)) return { kind: "answer" };
      if (/^(list|sorted|Object\.(keys|values|entries)|Array\.from)$/.test(name) || /\.(map|filter|flatMap|split|splitlines)$/.test(name)) return { kind: "list" };
      return undefined;
    }
    default:
      return undefined;
  }
}

/** The one kind that all values share, or undefined. */
function agree(values: Node[], known: (name: string) => Result | undefined = () => undefined): Result | undefined {
  const some = values.filter((v) => !NOTHING.test(v.text));
  if (!some.length) return undefined;
  const kinds = some.map((v) => kindOf(v) ?? known(v.text));
  const maybe = some.length < values.length;
  const first = kinds[0];
  const name = nameOf(some[0]);
  if (first && kinds.every((k) => k?.kind === first.kind)) {
    const names = kinds.every((k) => k!.names?.join() === first.names?.join()) ? first.names : undefined;
    return { kind: first.kind, ...(names?.length && { names }), ...(maybe && { maybe }) };
  }
  // `return total` says something, if everything else returns the same thing.
  return name && some.every((v) => v.text === some[0].text) && !/^(self|this|cls)$/.test(name) ? { kind: "named", names: [name], ...(maybe && { maybe }) } : undefined;
}

/** What a function gives back, from the values it returns and the variables those come from. */
export function readResult(returned: Node[], assigned: Map<string, Node[]>): Result | undefined {
  return agree(returned, (name) => {
    const values = assigned.get(name);
    const result = values?.length ? agree(values) : undefined;
    // More labels can be added after the variable is made.
    return result?.kind === "record" ? { kind: "record" } : result;
  });
}

type Clue = [kind: TouchKind, pattern: RegExp];

/** Well-known ways to reach out of a program, matched against what is called, such as `requests.get`. */
const CLUES: Record<Language, Clue[]> = {
  python: [
    ["network", /^(requests|httpx|aiohttp|urllib3|smtplib|socket|ftplib|websockets)\.\w+$|(^|\.)(urlopen|urlretrieve)$/],
    ["files", /^(open|io\.open|codecs\.open)$|^(shutil|tempfile|zipfile|tarfile)\.\w+$|^os\.(remove|unlink|rename|replace|mkdir|makedirs|rmdir|listdir|scandir|walk|stat|chmod|symlink)$|^os\.path\.(exists|isfile|isdir|getsize|getmtime)$|\.(read_text|write_text|read_bytes|write_bytes|iterdir|rglob|unlink)$/],
    ["database", /^(sqlite3|psycopg2?|asyncpg|pymysql|MySQLdb)\.connect$|(^|\.)(cursor|cur|conn|connection|db)\.(execute|executemany|executescript|fetchone|fetchall|fetchmany|commit|rollback)$|\.objects\.(filter|get|all|create|update|exclude|get_or_create|bulk_create)$|(^|\.)session\.(commit|flush|rollback|scalars|execute)$/],
    ["output", /^(print|pprint|click\.echo|click\.secho|sys\.std(out|err)\.write)$|^_?(log|logger|logging)\.(debug|info|warning|warn|error|exception|critical)$/],
    ["person", /^(input|getpass\.getpass|getpass|click\.(prompt|confirm))$/],
    ["programs", /^subprocess\.\w+$|^os\.(system|popen|exec\w+|spawn\w+|kill|fork)$|(^|\.)create_subprocess_(exec|shell)$/],
    ["settings", /^os\.(getenv|environ\.get)$/],
    ["time", /^(time\.(time|sleep|monotonic|perf_counter)|asyncio\.sleep|(datetime\.)?datetime\.(now|utcnow|today)|(datetime\.)?date\.today)$/],
    ["chance", /^(random|secrets)\.\w+$|^uuid\.uuid[14]$|^(uuid4|os\.urandom)$/],
  ],
  javascript: [
    ["network", /^(window\.|globalThis\.)?fetch$|^axios(\.\w+)?$|^(got|ky)(\.\w+)?$|^(https?|net|tls)\.(get|request|connect|createConnection)$|^navigator\.sendBeacon$|^(WebSocket|EventSource|XMLHttpRequest)$/],
    ["files", /^(fs|fsp|fse|fsPromises|promises)\.(promises\.)?\w+$|^(readFile|writeFile|appendFile|readdir|mkdir|unlink|copyFile|createReadStream|createWriteStream|existsSync|mkdtemp)(Sync)?$|^(readFileSync|writeFileSync|readdirSync|statSync|mkdirSync)$|^Bun\.(file|write)$|^Deno\.(read|write)\w+$|(^|\.)(showDirectoryPicker|showOpenFilePicker|showSaveFilePicker)$/],
    ["database", /^prisma\.\w+\.\w+$|^(db|database|pool|conn|connection|knex|sql)\.(query|execute|prepare|transaction|exec|batch)$|^mongoose\.\w+$/],
    ["storage", /^(window\.)?(localStorage|sessionStorage)\.\w+$|^indexedDB\.\w+$|^caches\.\w+$/],
    ["page", /^document\.\w+$|\.(appendChild|replaceChildren|insertAdjacentHTML|insertBefore|setAttribute|classList\.\w+)$|^(alert)$/],
    ["output", /^console\.(log|info|warn|error|debug|table)$|^process\.std(out|err)\.write$|^(log|logger)\.(debug|info|warn|error|trace|fatal)$/],
    ["person", /^(window\.)?(prompt|confirm)$|^(rl|readline)\.question$/],
    ["programs", /^(spawn|exec|execFile|fork|spawnSync|execSync|execFileSync|execa)$|^(child_process|cp)\.\w+$/],
    ["time", /^(setTimeout|setInterval|requestAnimationFrame|Date\.now|performance\.now)$|^Date$/],
    ["chance", /^Math\.random$|^crypto\.(randomUUID|getRandomValues|randomBytes)$|^(randomUUID|randomBytes|nanoid|uuidv4)$/],
  ],
};

/** Settings are read from a plain name, without a call. */
const SETTINGS = /^(process\.env|import\.meta\.env|os\.environ)\b/;

/** Names in the clues above that only mean something when they come from a library. */
const LIBRARIES: Record<Language, RegExp> = {
  python: /^(requests|httpx|aiohttp|urllib3|smtplib|socket|ftplib|websockets|io|codecs|shutil|tempfile|zipfile|tarfile|os|sqlite3|psycopg2?|asyncpg|pymysql|MySQLdb|click|sys|getpass|subprocess|time|asyncio|random|secrets|uuid|uuid4|urlopen|urlretrieve|pprint)$/,
  javascript: /^(axios|got|ky|https?|net|tls|fs|fsp|fse|fsPromises|promises|(read|write|append|copy|exists|stat|mk)\w*|unlink|create(Read|Write)Stream|knex|mongoose|rl|readline|spawn(Sync)?|exec(File)?(Sync)?|fork|execa|child_process|cp|random(UUID|Bytes)|nanoid|uuidv4)$/,
};

/** How this piece of code reaches out of the program, going by its name alone. */
export function touchOf(node: Node, language: Language): Touch | undefined {
  const line = node.startPosition.row + 1;
  if (node.type === "member_expression" || node.type === "attribute") {
    return SETTINGS.test(node.text) && node.text.match(SETTINGS)![1] === node.text ? { kind: "settings", via: node.text, line } : undefined;
  }
  const isNew = node.type === "new_expression";
  if (node.type !== "call" && node.type !== "call_expression" && !isNew) return undefined;
  const callee = field(node, isNew ? "constructor" : "function");
  const name = callee?.text.replace(/\s+/g, "").replaceAll("?.", ".");
  if (!name || name.length > 200) return undefined;
  // `new Date()` reads the clock, but `new Date(2024, 1)` doesn't.
  if (name === "Date" && !(isNew && !field(node, "arguments")?.namedChildCount)) return undefined;
  const hit = CLUES[language].find(([, pattern]) => pattern.test(name));
  // Of a long chain, only the end is worth showing: `Path(x).parent.read_text`.
  return hit && { kind: hit[0], via: /[()[\]]/.test(name) || name.length > 40 ? name.slice(name.lastIndexOf(".") + 1) : name, line };
}

/** Drops what only looks like a well-known function, now that every name in the file is known. */
export function settleTouches(file: ParsedFile, language: Language) {
  const loaded = new Set([...file.imports].map((source) => source.split(".")[0]));
  const isReal = ({ via }: Touch) => {
    const [head, ...rest] = via.split(".");
    const binding = file.scope.names.get(head);
    if (binding?.t === "def") return false;
    const isOwn = binding?.t === "import" && binding.ref.source.startsWith(".");
    // A logger or a database that is set up in another file is still one.
    if (isOwn && !rest.length) return false;
    if (!LIBRARIES[language].test(head)) return true;
    return !isOwn && (binding?.t === "import" || (language === "python" && loaded.has(head)));
  };
  for (const def of file.defs) {
    if (!def.touches) continue;
    def.touches = def.touches.filter(isReal);
    if (!def.touches.length) delete def.touches;
  }
}
