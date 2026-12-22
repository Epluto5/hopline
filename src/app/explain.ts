import type { Condition, Def, Facts, Result, Step, Test, Touch, TouchKind } from "../core/model";
import { isTestFile } from "../core/resolve";
import { basename, plural } from "./dom";
import { affectedBy, leadsTo } from "./journeys";
import type { ProjectView } from "./state";
import type { Level } from "./words";

export interface Explanation {
  /** The one-line answer to "what is this for?". */
  lead: string;
  /** Where the lead comes from, so that guesses are never passed off as facts. */
  origin: "author" | "name" | "code" | "none";
  /** Set in a code font, as pros read it. */
  signature?: string;
  details: string[];
  /** Short labelled numbers. */
  metrics: [label: string, value: string][];
  steps: { text: string; line: number; endLine: number }[];
  /** What a change could affect. */
  impact: { figures: [count: number, label: string][]; note: string };
}

const MAX_STEPS = 9;

/** One word each, whatever their capitals say. */
const BRANDS = /GitHub|GitLab|JavaScript|TypeScript|GraphQL|OAuth|WebSocket|YouTube|PayPal|PostgreSQL|MySQL|MongoDB|SQLite|RegExp|IPv/g;

/** No real name or simple type is longer, and very long ones would hold up the page. */
const MAX_WORDS = 300;

/** `getUserName` and `get_user_name` become "get user name". */
export function plainWords(name: string): string {
  return name.slice(0, MAX_WORDS)
    .replace(BRANDS, (word) => `${word[0]}${word.slice(1).toLowerCase()}`)
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-$.]+/g, " ")
    .trim()
    .toLowerCase();
}

/** What to call a definition on screen. Beginners see words instead of code names. */
export function titleOf(def: Def, level: Level): string {
  if (def.kind === "module") return def.name;
  if (level !== "beginner") return def.qualname;
  if (/^__?init__$|^constructor$/.test(def.name)) return `set up ${plainWords(def.qualname.split(".").slice(-2)[0])}`;
  return plainWords(def.name) || def.name;
}

/** Verbs that need another word to be clear, as "It <verb>s ...". */
const VERBS: Record<string, string> = {
  search: "searches for", render: "draws", validate: "checks", verify: "checks", parse: "reads and makes sense of", handle: "deals with", process: "works through",
  select: "picks", init: "sets up", initialize: "sets up", setup: "sets up", configure: "sets up", ensure: "makes sure of", append: "adds", insert: "adds", push: "adds",
  del: "deletes", destroy: "gets rid of", clear: "empties", reset: "puts back to the start:", fetch: "fetches", retrieve: "gets", calc: "works out", calculate: "works out",
  compute: "works out", resolve: "works out", determine: "works out", serialize: "turns into text:", stringify: "turns into text:", deserialize: "reads back", encode: "encodes",
  decode: "decodes", toggle: "switches on or off:", dispatch: "passes on", emit: "announces", notify: "tells others about", subscribe: "keeps listening for", listen: "listens for",
  normalize: "tidies up", sanitize: "cleans up", clean: "cleans up", trim: "shortens", assert: "makes sure of", invoke: "runs", execute: "runs", exec: "runs", launch: "starts",
  spawn: "starts", iter: "goes through", walk: "goes through", traverse: "goes through", do: "does", go: "goes to", try: "tries", apply: "applies", copy: "copies", has: "has",
  generate: "makes", gen: "makes", make: "makes", create: "creates", build: "builds", wrap: "wraps", merge: "joins together", join: "joins together", combine: "joins together",
  split: "splits", extract: "takes out", strip: "takes away", drop: "drops", inject: "adds", collect: "gathers", gather: "gathers", mount: "puts in place", install: "installs",
};
/** Verbs that are clear as they are. Words that are just as often nouns are left out. */
const PLAIN_VERBS = new Set(("get load read find add remove delete update set save store write send show draw print open close start stop run check format convert sort filter count " +
  "register pick choose receive accept reject allow deny apply attach detach bind call cancel compare compile connect copy define describe detect disconnect download edit enable disable encrypt decrypt " +
  "enter escape expand explain export import extend fill fit flatten follow hide highlight ignore include keep limit link list lock log lookup match measure move observe pack pause play prepare prevent " +
  "publish put raise redirect refresh reload rename replace report request require restore resume retry return reveal rewrite schedule scroll serve share skip sync tell track translate transform " +
  "unlock unregister upload use wait warn watch").split(" "));

function verbOf(word: string): string | undefined {
  if (Object.hasOwn(VERBS, word)) return VERBS[word];
  if (!PLAIN_VERBS.has(word)) return undefined;
  if (/(s|sh|ch|x|z|o)$/.test(word)) return `${word}es`;
  return /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`;
}

/** Names that Python and JavaScript give a fixed meaning. */
const SPECIAL: Record<string, string> = {
  __str__: "writes this out as text", __repr__: "writes this out as text, for programmers", __len__: "counts how many things are inside", __iter__: "lets others go through this one by one",
  __next__: "hands over the next one", __call__: "is what happens when this is used like a command", __enter__: "gets things ready before use", __exit__: "tidies up after use",
  __aenter__: "gets things ready before use", __aexit__: "tidies up after use", __eq__: "decides whether two of these are the same", __lt__: "decides which of two comes first",
  __hash__: "gives this a number of its own, so it can be found quickly", __contains__: "answers whether something is inside", __getitem__: "looks something up inside",
  __setitem__: "stores something inside", __delitem__: "removes something from inside", __getattr__: "decides what to do when something is missing", __bool__: "decides whether this counts as yes or no",
  __del__: "cleans up when this is no longer needed", __add__: "adds two of these together", toString: "writes this out as text", toJSON: "prepares this to be saved or sent",
};

function guessFromName(def: Def): string {
  const words = plainWords(def.name).replace(/ (impl|internal)$/, "").split(" ");
  const rest = words.slice(1).join(" ");
  const maker = def.qualname.split(".").slice(-2)[0];
  if (/^__?init__$|^constructor$/.test(def.name)) return `sets up a new ${plainWords(maker)}`;
  if (Object.hasOwn(SPECIAL, def.name)) return SPECIAL[def.name];
  if (def.facts?.gives?.kind === "view" && /^[A-Z]/.test(def.name)) return `draws the “${words.join(" ")}” part of the screen`;
  if (/^use[A-Z]/.test(def.name)) return `lets part of the screen work with “${rest}”`;
  if (!rest) return "";
  if (/^(is|has|can|should|was|are|needs)$/.test(words[0])) return `answers a yes-or-no question: “${words.join(" ")}?”`;
  if (words[0] === "on") return `reacts when this happens: “${rest}”`;
  if (words[0] === "test" && isTestFile(def.file)) return `is an automatic check: “${rest}”`;
  if (words[0] === "to" || words[0] === "as") return `turns this into “${rest}”`;
  if (words[0] === "from") return `makes one of these from “${rest}”`;
  if (/^(callback|handler|listener|cb)$/.test(words[words.length - 1])) return `is there to be run later, as part of “${words.slice(0, -1).join(" ")}”`;
  const [, before, after] = words.join(" ").match(/^(.+) (?:to|2) (.+)$/) ?? [];
  const verb = verbOf(words[0]);
  // `set_up`, `shut_down` and `log_out` are one verb each.
  if (/^(up|down|out|off|back)$/.test(words[1])) {
    const both = `${(verb ?? `${words[0]}s`).replace(/ (up|down|out|off)$/, "")} ${words[1]}`;
    return words.length > 2 ? `${both} “${words.slice(2).join(" ")}”` : both;
  }
  if (!verb && after) return `turns “${before}” into “${after}”`;
  return verb ? `${verb} ${rest === "all" ? "everything" : `“${rest}”`}` : "";
}

const list = (items: string[], max = 4) => {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  if (more) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown.join("");
};

const code = (name: string) => `\`${name}\``;
const sentence = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) + (/[.!?:]”?$/.test(text) ? "" : ".") : text);

function firstSentence(doc: string): string {
  return doc.match(/^.*?(?<!\b(?:e\.g|i\.e|etc|vs|cf))[.!?](?=\s+[A-Z"'(]|$)/)?.[0] ?? doc;
}

const TYPES: Record<string, string> = {
  str: "text", string: "text", int: "a number", float: "a number", number: "a number", bool: "yes or no", boolean: "yes or no",
  list: "a list", dict: "a set of labelled values", tuple: "a few values together", set: "a collection", bytes: "raw data", Path: "a file’s location",
  Date: "a date", datetime: "a date and time", URL: "a web address", "React.ReactNode": "a piece of the screen", ReactNode: "a piece of the screen",
  "JSX.Element": "a piece of the screen", HTMLElement: "a piece of the page", Response: "a reply",
};

/** A written type in plain words, or undefined when it can't be said simply. */
function plainType(type: string | undefined): string | undefined {
  if (!type || type.length > MAX_WORDS) return undefined;
  const bare = type.replace(/^["']|["']$/g, "").replace(/^(?:Promise|Awaitable|Coroutine)<(.+)>$/, "$1");
  if (Object.hasOwn(TYPES, bare)) return TYPES[bare];
  const options = bare.split(/\s*\|\s*/);
  const some = options.filter((o) => !/^(None|null|undefined)$/.test(o));
  const optional = bare.match(/^Optional\[(.+)\]$/)?.[1] ?? (some.length === 1 && options.length === 2 ? some[0] : undefined);
  if (optional) {
    const inner = plainType(optional);
    return inner && `${inner}, or nothing`;
  }
  if (/\[\]$|^(readonly )?(Array|ReadonlyArray|Iterable|Set)<.+>$|^(typing\.)?(list|List|Iterable|Sequence|set|Set|frozenset|Iterator)\[.+\]$/.test(bare)) return "a list";
  if (/^(Record|Map)<.+>$|^(typing\.)?(dict|Dict|Mapping)\[.+\]$/.test(bare)) return "a set of labelled values";
  if (/=>|^(t\.)?(Callable)\b/.test(bare)) return "a piece of work to run";
  return undefined;
}

/** Short forms that only make sense to people who write code. */
const SHORT: Record<string, string> = {
  ctx: "context", req: "request", res: "response", resp: "response", cfg: "settings", conf: "settings", config: "settings", opts: "options", db: "database", conn: "connection",
  url: "web address", uri: "web address", msg: "message", err: "error", exc: "error", idx: "position", fn: "function", func: "function", cb: "function to run after", args: "values",
  kwargs: "named values", params: "values", btn: "button", img: "image", str: "text", num: "number", env: "surroundings", auth: "sign-in", el: "element", elem: "element", evt: "event",
  tmp: "temporary", prev: "previous", cur: "current", curr: "current", len: "length", dir: "folder", src: "source", dest: "destination", dst: "destination", attr: "attribute",
  attrs: "attributes", props: "settings", pos: "position", qty: "quantity", regex: "pattern", repo: "repository", max: "maximum", min: "minimum", ms: "milliseconds", id: "ID", ids: "IDs",
};

/** `req.headers` becomes “headers”, and `db` becomes “database”. */
function thing(name: string): string {
  const last = name.slice(name.lastIndexOf(".") + 1);
  // Splitting `cAT` would leave a loose letter that means nothing.
  if (/^[a-z][A-Z]{2}|^[a-zA-Z]$/.test(last)) return `“${last}”`;
  return `“${plainWords(last).split(" ").map((w) => (Object.hasOwn(SHORT, w) ? SHORT[w] : w)).join(" ")}”`;
}

function describeInputs(facts: Facts, level: Level): string {
  const { params } = facts;
  const inputs = params.filter((p, i) => !(i === 0 && /^(self|cls)$/.test(p.name)));
  const shown = (p: (typeof inputs)[number]) => (p.parts ? `\`{ ${p.parts.slice(0, 6).join(", ")}${p.parts.length > 6 ? ", …" : ""} }\`` : code(p.name));
  if (level === "beginner") {
    if (!inputs.length) return "It doesn’t need to be given anything to start.";
    const needed = inputs.filter((p) => !p.optional && !p.rest).flatMap((p) => {
      if (p.parts) return p.parts.map(thing);
      const type = plainType(p.type);
      return [`${thing(p.name)}${type ? ` (${type})` : ""}`];
    });
    const extra = inputs.filter((p) => p.optional || p.rest).length;
    const main = needed.length ? `You give it ${list(needed)}` : "You don’t have to give it anything";
    return `${main}${extra ? `, and you can add ${extra === 1 ? "one optional extra" : `${extra} optional extras`}` : ""}.`;
  }
  if (!inputs.length) return "Takes no parameters.";
  const required = inputs.filter((p) => !p.optional && !p.rest);
  const optional = inputs.filter((p) => p.optional);
  const rest = inputs.filter((p) => p.rest);
  const parts = [];
  if (required.length) parts.push(`${plural(required.length, "required parameter")} (${list(required.map(shown), 6)})`);
  if (optional.length) parts.push(`${optional.length} optional (${list(optional.map(shown), 6)})`);
  if (rest.length) parts.push(`any extra values (${rest.map((p) => code(p.name)).join(", ")})`);
  return `Takes ${list(parts)}.`;
}

/** What comes back, going by the code itself. */
function describeResult({ kind, names = [], maybe }: Result): string {
  const said = names.length ? list(names.map(thing), 5) : "";
  const plain = {
    answer: "yes or no", text: "text", number: "a number", list: "a list", record: said ? `a bundle with ${said}` : "a bundle of details", several: said ? `${said} together` : "several things at once",
    view: "a piece of the screen", function: "a smaller helper, to use later", new: `a new ${said}`, named: said,
  }[kind];
  return `${plain}${maybe ? ", or nothing" : ""}`;
}

/** `isReady` answers yes or no, even when its code doesn't show that. */
const ANSWERS = /^_*(is|has|can|should|was|are)([A-Z_]|$)/;

function describeOutput(def: Def, facts: Facts, level: Level): string {
  const gives = facts.gives?.kind && facts.gives.kind !== "named" ? facts.gives : ANSWERS.test(def.name) && facts.returnsValue && !facts.returns ? { kind: "answer" as const } : facts.gives;
  if (level === "beginner") {
    if (facts.isGenerator) return "It hands back results one at a time.";
    const type = plainType(facts.returns);
    // What the code gives back often says more than its written type: “a bundle with “name” and “price””.
    const what = gives?.names?.length ? describeResult(gives) : type ?? (gives && describeResult(gives));
    if (what) return `When it’s done, it gives you back ${what}.`;
    return facts.returnsValue ? "When it’s done, it gives you back a result." : "It does its job without handing anything back.";
  }
  if (facts.isGenerator) return `Yields values one at a time${facts.returns ? ` (${code(facts.returns)})` : ""}.`;
  if (!facts.returnsValue) return "Returns nothing.";
  if (facts.returns) return `Returns ${code(facts.returns)}.`;
  if (!gives) return "Returns a value.";
  return `Returns ${resultInCode(gives)}.`;
}

function resultInCode({ kind, names: all, maybe }: Result): string {
  const names = all?.length ? list(all.map(code), 6) : "";
  const what = {
    answer: "a boolean", text: "a string", number: "a number", list: "a list", record: names ? `an object with ${names}` : "an object", several: names || "several values",
    view: "a piece of UI", function: "a function", new: `a new ${names}`, named: names,
  }[kind];
  return `${what}${maybe ? ", or nothing" : ""}`;
}

/** In the order in which they matter most to a reader. */
const TOUCHES: [kind: TouchKind, simple: string, technical: string, name: string][] = [
  ["network", "uses the internet", "the network", "Internet"], ["database", "uses a database", "a database", "Database"], ["files", "works with files on the computer", "files", "Files"],
  ["programs", "starts other programs", "other processes", "Other programs"], ["person", "asks the person using it for something", "user input", "Asking the person"],
  ["storage", "remembers things in the browser", "browser storage", "Browser memory"], ["page", "changes what’s on the page", "the page", "The page"],
  ["settings", "reads the computer’s settings", "environment variables", "Computer settings"], ["output", "writes messages for people to read", "logs or output", "Messages"],
  ["chance", "uses chance", "randomness", "Chance"], ["time", "uses the clock", "time", "Clock"],
];

export function touchName(kind: TouchKind, level: Level): string {
  const [, , technical, name] = TOUCHES.find(([k]) => k === kind)!;
  return level === "beginner" ? name : sentence(technical.replace(/^(the|a) /, "")).slice(0, -1);
}
export const TOUCH_KINDS = TOUCHES.map(([kind]) => kind);

/** What a function reaches outside the program, itself or through others. */
export function touchesOf(def: Def, view: ProjectView): { own: Map<TouchKind, string[]>; through: Set<TouchKind> } {
  const own = new Map<TouchKind, string[]>();
  for (const { kind, via } of def.touches ?? []) own.set(kind, [...new Set([...(own.get(kind) ?? []), via])]);
  const through = new Set<TouchKind>();
  for (const id of leadsTo(def.id, view).keys()) for (const { kind } of view.graph.defs.get(id)!.touches ?? []) if (!own.has(kind)) through.add(kind);
  return { own, through };
}

/** Kinds that nearly everything leads to somewhere, so they only count when a function does them itself. */
const EVERYWHERE = new Set<TouchKind>(["output", "time", "chance", "settings"]);

function describeTouches(def: Def, view: ProjectView, level: Level): string[] {
  const { own, through } = touchesOf(def, view);
  const mine = TOUCHES.filter(([kind]) => own.has(kind));
  const theirs = TOUCHES.filter(([kind]) => through.has(kind) && !EVERYWHERE.has(kind));
  if (level === "beginner") {
    if (!mine.length && !theirs.length) return [];
    return [[
      mine.length > 0 && `It ${list(mine.map((t) => t[1]), 3)}.`,
      theirs.length > 0 && `${mine.length ? "Through its helpers, it also" : "Through its helpers, it"} ${list(theirs.map((t) => t[1]), 3)}.`,
    ].filter((t) => t !== false).join(" ")];
  }
  const shown = mine.map(([kind, , technical]) => `${technical} (${list(own.get(kind)!.map(code), 3)})`);
  return [
    mine.length > 0 && (level === "pro" ? `Touches ${list(shown, 11)}.` : `Reaches outside the program: ${list(shown, 11)}.`),
    theirs.length > 0 && `Indirectly ${level === "pro" ? "touches" : "reaches"} ${list(theirs.map((t) => t[2]), 6)}.`,
  ].filter((t) => t !== false);
}

const IS: Record<Test["is"], (of: string, than: string) => string> = {
  set: (of) => `${of} is set`, unset: (of) => `${of} is not set`, empty: (of) => `${of} is empty`, filled: (of) => `${of} has something in it`,
  same: (of, than) => `${of} is ${than}`, different: (of, than) => `${of} is not ${than}`, more: (of, than) => `${of} is more than ${than}`, less: (of, than) => `${of} is less than ${than}`,
  atMost: (of, than) => `${of} is ${than} or less`, atLeast: (of, than) => `${of} is ${than} or more`, in: (of, than) => `${of} is one of ${than}`, notIn: (of, than) => `${of} is not one of ${than}`,
  a: (of, than) => `${of} is of the kind ${than}`, notA: (of, than) => `${of} is not of the kind ${than}`, yes: (of) => `the answer to ${of} is yes`, no: (of) => `the answer to ${of} is no`,
};

/** “name” is not set or “age” is less than “18” */
const inWords = ({ tests, any, more }: Condition) => {
  const said = tests.map(({ of, is, than = "", literal }) => IS[is](thing(of), !literal ? thing(than) : /^-?[\d.]+$/.test(than) ? than : `“${than}”`));
  if (more) said.push(any ? "something else fits" : "a few other things fit");
  return said.length > 2 ? `${said.slice(0, -1).join(", ")}, ${any ? "or" : "and"} ${said[said.length - 1]}` : said.join(any ? " or " : " and ");
};

function describeShape(facts: Facts): string {
  const parts = [facts.branches && plural(facts.branches, "condition"), facts.loops && plural(facts.loops, "loop")].filter((p) => p !== 0) as string[];
  const shape = parts.length ? `Has ${list(parts)}.` : "Runs straight through, with no conditions or loops.";
  return facts.raises.length ? `${shape} Can raise ${list(facts.raises.map(code))}.` : shape;
}

/** How a single step reaches outside the program: as the whole step, and as a part of it. */
const STEP_TOUCHES: Record<TouchKind, [whole: string, part: string]> = {
  network: ["Talks to the internet", "using the internet"], database: ["Talks to the database", "using the database"], files: ["Works with files", "using files"],
  programs: ["Starts another program", "using another program"], person: ["Asks the person using it", "by asking the person using it"], page: ["Changes what’s on the page", "looking at the page"],
  storage: ["Uses the browser’s memory", "using the browser’s memory"], settings: ["Reads a setting", "from the computer’s settings"], output: ["Writes a message for people to read", ""],
  time: ["Uses the clock", "using the clock"], chance: ["Uses chance", "by chance"],
};

const MAX_CONDITION = 120;

interface Part {
  step: Step;
  helpers: Def[];
  touches: Touch[];
}

function describeStep({ step, helpers, touches }: Part, level: Level): string {
  const simple = level === "beginner";
  // "Works out “callers”, with help from “callers”" would only confuse.
  const named = new Set(step.subject?.map(plainWords));
  const others = simple ? helpers.filter((d) => !named.has(plainWords(d.name))) : helpers;
  const names = [...new Set(others.map((d) => (simple ? `“${titleOf(d, level)}”` : code(d.kind === "method" ? d.qualname : d.name))))];
  const outside = [...new Set(touches.map((t) => (simple ? STEP_TOUCHES[t.kind][1] : code(t.via))))].filter(Boolean);
  const tool = simple ? `${names.length ? `, with help from ${list(names, 3)}` : ""}${outside.length ? `, ${list(outside, 2)}` : ""}`
    : names.length + outside.length ? `, using ${list([...names, ...outside], 3)}` : "";
  const subject = step.subject?.length ? list(step.subject.map((s) => (simple ? thing(s) : code(s))), 3) : "";
  switch (step.kind) {
    case "check": {
      const asked = simple ? step.asks && inWords(step.asks) : step.test && code(step.test);
      const says = step.message ? `: “${step.message}”` : "";
      if (!asked || asked.length > MAX_CONDITION) {
        if (step.ends === "error") return simple ? `Checks that all is well, and stops with an error if not${says || tool}` : `Validates, and raises an error on failure${says || tool}`;
        if (step.ends === "return") return simple ? `Checks something, and may finish early${tool}` : `Checks a condition that can return early${tool}`;
        return simple ? `Checks something, and only does the next part if it fits${tool}` : `Branches on a condition${tool}`;
      }
      const may = step.surely ? "" : "may ";
      if (step.ends === "error") return simple ? `If ${asked}, ${may ? "may stop" : "stops"} with an error${says}` : `If ${asked}, ${may ? "may raise" : "raises"} an error${says}`;
      if (step.ends === "return") return simple ? `If ${asked}, ${may ? "may finish early" : "finishes here"}${tool}` : `If ${asked}, ${may ? "may return early" : "returns early"}${tool}`;
      const other = step.otherwise ? (simple ? ", and otherwise does something else" : ", with an alternative") : "";
      if (names.length) return simple ? `If ${asked}, asks ${list(names, 3)} for help${other}` : `If ${asked}, uses ${list([...names, ...outside], 3)}${other}`;
      if (outside.length) return simple ? `If ${asked}, does something extra, ${list(outside, 2)}${other}` : `If ${asked}, uses ${list(outside, 3)}${other}`;
      return simple ? `If ${asked}, does something extra${other}` : `Branches on ${asked}${other}`;
    }
    case "choose":
      return simple ? `Picks one of several paths${tool}` : `Switches between several cases${tool}`;
    case "repeat":
      if (step.whileLoop) return simple ? `Keeps repeating until it’s done${tool}` : `Loops while a condition holds${tool}`;
      return simple ? `Goes through ${subject || "a list"} one by one${tool}` : `Loops over ${subject || "a sequence"}${tool}`;
    case "attempt":
      return simple ? `Tries something that might go wrong, with a backup plan${tool}` : `Runs with error handling${tool}`;
    case "borrow":
      return simple ? `Opens something, uses it, and tidies up after${tool}` : `Works inside a context manager${tool}`;
    case "return":
      if (step.empty) return simple ? "Finishes" : "Returns";
      if (simple) return `Gives back ${subject || (step.gives ? describeResult(step.gives) : "the result")}${tool}`;
      return `Returns ${subject || (step.gives ? resultInCode(step.gives) : "the result")}${tool}`;
    case "yield":
      return simple ? `Hands over one result, then waits${tool}` : `Yields a value${tool}`;
    case "fail":
      return `${simple ? "Stops with an error" : "Raises an error"}${step.message ? `: “${step.message}”` : ""}`;
    case "define":
      return simple ? `Prepares a smaller helper, ${subject || "to use later"}` : `Defines ${subject || "a helper"}`;
    case "set":
      if (step.plain && subject) return simple ? `Gets ${subject} ready` : `Sets up ${subject}`;
      return simple ? `Works out ${subject || "a value"}${tool}` : `Sets ${subject || "a value"}${tool}`;
    case "do":
      if (names.length) return simple ? `Asks ${list(names, 3)} to do ${names.length > 1 ? "their" : "its"} part` : `Uses ${list([...names, ...outside], 3)}`;
      return simple ? STEP_TOUCHES[touches[0].kind][0] : `Uses ${list(outside, 3)}`;
  }
}

function describeSteps(def: Def, view: ProjectView, level: Level): Explanation["steps"] {
  const calls = view.callees(def.id).flatMap((e) => e.lines.map((line) => ({ line, to: view.graph.defs.get(e.to)! })));
  const merged: Part[] = [];
  for (const step of def.facts!.steps) {
    const inside = ({ line }: { line: number }) => line >= step.line && line <= step.endLine;
    const helpers = calls.filter(inside).map((c) => c.to);
    const touches = (def.touches ?? []).filter(inside);
    if (step.kind === "do" && !helpers.length && !touches.length) continue; // There is nothing useful to say about it.
    const last = merged[merged.length - 1];
    // Several assignments or small jobs in a row read better as one step.
    const joins = last && last.step.kind === step.kind && ((step.kind === "set" && last.step.plain === step.plain) || (step.kind === "do" && !!last.helpers.length === !!helpers.length));
    if (joins) {
      last.step = { ...last.step, endLine: step.endLine, subject: [...new Set([...(last.step.subject ?? []), ...(step.subject ?? [])])] };
      last.helpers.push(...helpers);
      last.touches.push(...touches);
    } else merged.push({ step, helpers, touches });
  }
  const steps = merged.map((part) => ({ text: sentence(describeStep(part, level)), line: part.step.line, endLine: part.step.endLine }));
  if (steps.length <= MAX_STEPS) return steps;
  const rest = steps.slice(MAX_STEPS - 1);
  return [...steps.slice(0, MAX_STEPS - 1), { text: `Then ${rest.length} more steps.`, line: rest[0].line, endLine: rest[rest.length - 1].endLine }];
}

/** The one thing that stands out in the code, when neither the author nor the name says what it is for. */
function standsOut(def: Def, view: ProjectView, level: Level): string {
  const { facts } = def;
  const simple = level === "beginner";
  const say = simple ? thing : code;
  const called = (d: Def) => (simple ? `“${titleOf(d, level)}”` : code(d.qualname));
  if (def.kind === "module") {
    // What other code uses most says best what a file is for.
    const main = view.defsIn(def.file).filter((d) => !view.isInner(d) && !/^__|^constructor$/.test(d.name)).map((d) => ({ d, n: view.callers(d.id).length }))
      .sort((a, b) => b.n - a.n).slice(0, 3).map(({ d }) => called(d));
    return main.length ? `${simple ? "is the home of" : "holds"} ${list(main, 3)}${view.defsIn(def.file).length > main.length ? `${main.length > 1 ? "," : ""} among others` : ""}` : "";
  }
  if (!facts) return "";
  if (!facts.steps.length && !view.callees(def.id).length) return simple ? "does nothing by itself, because it’s empty" : "is empty";
  const helpers = view.callees(def.id).filter((e) => !e.handoff && e.to !== def.id).map((e) => view.graph.defs.get(e.to)!);
  const steps = facts.steps.filter((s) => s.kind !== "define");
  if (steps.length === 1 && helpers.length === 1) return `mostly passes the work on to ${called(helpers[0])}`;
  if (facts.gives?.kind === "view") return simple ? "draws a piece of the screen" : "renders a piece of UI";
  const own = TOUCHES.find(([kind]) => def.touches?.some((t) => t.kind === kind));
  if (own) return simple ? own[1] : `works with ${own[2]}`;
  const loop = steps.find((s) => s.kind === "repeat" && s.subject);
  if (loop) return simple ? `goes through ${thing(loop.subject![0])} one by one` : `loops over ${code(loop.subject![0])}`;
  if (helpers.length > 1) return `brings together the work of ${list([...new Set(helpers.map(called))], 3)}`;
  const { gives } = facts;
  if (gives?.kind === "answer") return simple ? "answers yes or no" : "returns a boolean";
  if (gives && gives.kind !== "named") return simple ? `makes ${describeResult({ ...gives, maybe: false })}` : `returns ${resultInCode({ ...gives, maybe: false })}`;
  const changed = facts.returnsValue ? [] : [...new Set(steps.flatMap((s) => (s.kind === "set" ? s.subject ?? [] : [])))].filter((name) => name.includes("."));
  return changed.length ? `changes ${list(changed.map(say), 3)}` : "";
}

export interface Reach {
  direct: number;
  indirect: number;
  tests: number;
  files: number;
}

/** Everything that runs this, directly or through other functions. Tests are counted apart. */
export function reachOf(def: Def, view: ProjectView): Reach {
  const steps = affectedBy(def.id, view);
  const all = [...steps.keys()].map((id) => view.graph.defs.get(id)!);
  const code = all.filter((d) => !isTestFile(d.file));
  return {
    direct: code.filter((d) => steps.get(d.id) === 1).length,
    indirect: code.filter((d) => steps.get(d.id)! > 1).length,
    tests: all.length - code.length,
    files: new Set(code.map((d) => d.file)).size,
  };
}

function describeImpact({ direct, indirect, tests }: Reach, level: Level): Explanation["impact"] {
  const labels = {
    beginner: [direct === 1 ? "piece uses it" : "pieces use it", "more down the line", tests === 1 ? "check guards it" : "checks guard it"],
    intermediate: [direct === 1 ? "direct caller" : "direct callers", "indirect", tests === 1 ? "test runs it" : "tests run it"],
    pro: ["direct", "transitive", "tests"],
  }[level];
  const notes = [];
  if (!direct && !indirect && level !== "pro") notes.push(level === "beginner" ? "Nothing we can see would notice." : "No callers found, as far as we can trace.");
  if (!tests && level !== "pro") notes.push(level === "beginner" ? "We didn’t see an automatic check run it, so take extra care. Checks that work from outside, such as through the website, don’t show up here."
    : "No tests found that lead to it. Tests that go through a website or a command don’t show up here.");
  return { figures: [direct, indirect, tests].map((n, i) => [n, labels[i]]), note: notes.join(" ") };
}

export function explain(def: Def, view: ProjectView, level: Level): Explanation {
  const simple = level === "beginner";
  const { facts } = def;
  const guess = def.kind === "module" ? "" : guessFromName(def);
  const seen = def.doc || guess ? "" : standsOut(def, view, level);
  const noun = !def.doc && !guess && !seen && facts?.returnsValue && def.name.length > 2;
  const certain = Object.hasOwn(SPECIAL, def.name);
  const lead = def.doc ? sentence(simple ? firstSentence(def.doc) : def.doc)
    : guess ? sentence(certain ? `it ${guess}` : `Judging by its name, it ${guess}`)
    : noun ? `Judging by its name, it gives you “${plainWords(def.name)}”.`
    : seen ? `Going by the code, it ${seen}.`
    : simple ? "The author left no note about this one." : "No description in the code.";
  const reach = reachOf(def, view);
  const result: Explanation = {
    lead, origin: def.doc ? "author" : guess || noun ? "name" : seen ? "code" : "none", details: [], metrics: [], steps: [], impact: describeImpact(reach, level),
  };
  const inside = view.defsIn(def.file).filter((d) => d.startLine >= def.startLine && d.endLine <= def.endLine && d !== def);

  if (!facts) {
    const functions = inside.filter((d) => d.kind !== "class").length;
    if (def.kind === "module") {
      result.details.push(!functions ? (simple ? "This file has no pieces of its own. Its code runs when it is opened." : "A file without functions. Its code runs when it is loaded.")
        : simple ? `This is a file with ${plural(functions, "piece")} inside.` : `A file with ${plural(functions, "function")}.`);
    } else {
      const bases = def.cls!.bases.map((b) => b.path.join("."));
      result.details.push(simple
        ? `This is a blueprint for making “${plainWords(def.name)}” things. Each one can do ${plural(def.cls!.members.size, "job")}.`
        : `A class with ${plural(def.cls!.members.size, "method")}${bases.length ? `, based on ${list(bases.map(code))}` : ""}.`);
      if (level === "pro") {
        result.signature = `class ${def.name}${bases.length ? `(${bases.join(", ")})` : ""}`;
        result.details = [];
      }
    }
    if (level === "pro") result.metrics = [["Members", String(inside.length)], ["Lines", String(def.endLine - def.startLine + 1)]];
    return result;
  }

  if (level === "pro") {
    const { params, isAsync, isGenerator } = facts;
    const flags = [isAsync && "async", isGenerator && "generator", view.callees(def.id).some((e) => e.to === def.id) && "recursive"].filter((f) => f !== false);
    result.signature = (`${def.name}${facts.signature.startsWith("(") ? "" : "("}${facts.signature}${facts.signature.startsWith("(") ? "" : ")"}`).replace(/\(\s+/g, "(").replace(/,?\s+\)/g, ")");
    if (facts.raises.length) result.details.push(`Raises ${facts.raises.map(code).join(", ")}.`);
    if (flags.length) result.details.push(sentence(flags.join(", ")));
    result.details.push(...describeTouches(def, view, level));
    result.metrics = [
      ["Fan-in", String(view.graph.in.get(def.id)?.length ?? 0)], ["Fan-out", String(view.graph.out.get(def.id)?.length ?? 0)],
      ["Complexity", String(facts.complexity)], ["Params", String(params.filter((p) => !/^(self|cls)$/.test(p.name)).length)],
      ["Lines", String(def.endLine - def.startLine + 1)],
    ];
    return result;
  }
  result.details = [describeInputs(facts, level), describeOutput(def, facts, level)];
  if (!simple) result.details.push(describeShape(facts));
  result.details.push(...describeTouches(def, view, level).filter((text) => !lead.endsWith(text.slice(2))));
  if (simple && facts.isAsync) result.details.push("It can wait for slow things, such as the internet, without freezing everything else.");
  result.steps = describeSteps(def, view, level);
  return result;
}

export const originNote = (origin: Explanation["origin"], def: Def, level: Level): string =>
  origin === "author" ? (level === "beginner" ? "From the author’s own notes" : `From the comments in ${basename(def.file)}`) : "";
