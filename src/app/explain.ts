import type { Def, Facts, Step } from "../core/model";
import { isTestFile } from "../core/resolve";
import { basename, plural } from "./dom";
import type { ProjectView } from "./state";
import type { Level } from "./words";

export interface Explanation {
  /** The one-line answer to "what is this for?". */
  lead: string;
  /** Where the lead comes from, so that guesses are never passed off as facts. */
  origin: "author" | "name" | "none";
  /** Set in a code font, as pros read it. */
  signature?: string;
  details: string[];
  /** Short labelled numbers. */
  metrics: [label: string, value: string][];
  steps: { text: string; line: number; endLine: number }[];
  impact: string;
}

const MAX_STEPS = 9;

/** `getUserName` and `get_user_name` become "get user name". */
export function plainWords(name: string): string {
  return name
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

/** Verbs that mean the same thing in nearly every codebase, as "It <verb>s ...". */
const VERBS: Record<string, string> = {
  get: "gets", fetch: "fetches", load: "loads", read: "reads", find: "finds", search: "searches for", make: "makes", create: "creates",
  build: "builds", add: "adds", remove: "removes", delete: "deletes", update: "updates", set: "sets", save: "saves", store: "stores",
  write: "writes", send: "sends", show: "shows", render: "draws", draw: "draws", print: "prints", open: "opens", close: "closes",
  start: "starts", stop: "stops", run: "runs", check: "checks", validate: "checks", parse: "reads and makes sense of", format: "formats",
  convert: "converts", handle: "deals with", sort: "sorts", filter: "filters", count: "counts", register: "registers", select: "picks", pick: "picks",
};

function guessFromName(def: Def): string {
  const words = plainWords(def.name).split(" ");
  const rest = words.slice(1).join(" ");
  if (/^__?init__$|^constructor$/.test(def.name)) {
    return `sets up a new ${plainWords(def.qualname.split(".").slice(-2)[0])}`;
  }
  if (rest && /^(is|has|can|should)$/.test(words[0])) return `answers a yes-or-no question: “${words.join(" ")}?”`;
  if (rest && words[0] === "on") return `reacts when this happens: “${rest}”`;
  if (rest && VERBS[words[0]]) return `${VERBS[words[0]]} ${rest === "all" ? "everything" : `“${rest}”`}`;
  return "";
}

const list = (items: string[], max = 4) => {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  if (more) return `${shown.join(", ")} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown.join("");
};

const code = (name: string) => `\`${name}\``;
const sentence = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) + (/[.!?:]$/.test(text) ? "" : ".") : text);

function firstSentence(doc: string): string {
  return doc.match(/^.*?[.!?](?=\s+[A-Z"'(]|$)/)?.[0] ?? doc;
}

const TYPES: Record<string, string> = {
  str: "text", string: "text", int: "a number", float: "a number", number: "a number", bool: "yes or no", boolean: "yes or no",
};

function describeInputs(facts: Facts, level: Level): string {
  const { params } = facts;
  const inputs = params.filter((p, i) => !(i === 0 && /^(self|cls)$/.test(p.name)));
  if (level === "beginner") {
    if (!inputs.length) return "It doesn’t need to be given anything to start.";
    const needed = inputs.filter((p) => !p.optional && !p.rest).map((p) => `“${plainWords(p.name)}”`);
    const extra = inputs.length - needed.length;
    const main = needed.length ? `You give it ${list(needed)}` : "You don’t have to give it anything";
    return `${main}${extra ? `, and you can add ${extra === 1 ? "one optional extra" : `${extra} optional extras`}` : ""}.`;
  }
  if (!inputs.length) return "Takes no parameters.";
  const required = inputs.filter((p) => !p.optional && !p.rest);
  const optional = inputs.filter((p) => p.optional);
  const rest = inputs.filter((p) => p.rest);
  const parts = [];
  if (required.length) parts.push(`${plural(required.length, "required parameter")} (${list(required.map((p) => code(p.name)), 6)})`);
  if (optional.length) parts.push(`${optional.length} optional (${list(optional.map((p) => code(p.name)), 6)})`);
  if (rest.length) parts.push(`any extra values (${rest.map((p) => code(p.name)).join(", ")})`);
  return `Takes ${list(parts)}.`;
}

function describeOutput(facts: Facts, level: Level): string {
  if (level === "beginner") {
    if (facts.isGenerator) return "It hands back results one at a time.";
    const type = facts.returns && TYPES[facts.returns];
    if (type) return `When it’s done, it gives you back ${type}.`;
    return facts.returnsValue ? "When it’s done, it gives you back a result." : "It does its job without handing anything back.";
  }
  if (facts.isGenerator) return `Yields values one at a time${facts.returns ? ` (${code(facts.returns)})` : ""}.`;
  if (!facts.returnsValue) return "Returns nothing.";
  return facts.returns ? `Returns ${code(facts.returns)}.` : "Returns a value.";
}

function describeShape(facts: Facts): string {
  const parts = [facts.branches && plural(facts.branches, "condition"), facts.loops && plural(facts.loops, "loop")].filter((p) => p !== 0) as string[];
  const shape = parts.length ? `Has ${list(parts)}.` : "Runs straight through, with no conditions or loops.";
  return facts.raises.length ? `${shape} Can raise ${list(facts.raises.map(code))}.` : shape;
}

function describeStep(step: Step, helpers: Def[], level: Level): string {
  const simple = level === "beginner";
  // "Works out “callers”, with help from “callers”" would only confuse.
  const named = new Set(step.subject?.map(plainWords));
  const others = simple ? helpers.filter((d) => !named.has(plainWords(d.name))) : helpers;
  const names = [...new Set(others.map((d) => (simple ? `“${plainWords(d.name)}”` : code(d.kind === "method" ? d.qualname : d.name))))];
  const using = names.length ? (simple ? `, with help from ${list(names, 3)}` : `, calling ${list(names, 3)}`) : "";
  const subject = step.subject?.length ? list(step.subject.map((s) => (simple ? `“${plainWords(s.slice(s.lastIndexOf(".") + 1))}”` : code(s))), 3) : "";
  switch (step.kind) {
    case "check":
      if (step.ends === "error") return simple ? `Checks that all is well, and stops with an error if not${using}` : `Validates, and raises an error on failure${using}`;
      if (step.ends === "return") return simple ? `Checks something, and may finish early${using}` : `Checks a condition that can return early${using}`;
      return simple ? `Checks something, and only does the next part if it fits${using}` : `Branches on a condition${using}`;
    case "choose":
      return simple ? `Picks one of several paths${using}` : `Switches between several cases${using}`;
    case "repeat":
      if (step.whileLoop) return simple ? `Keeps repeating until it’s done${using}` : `Loops while a condition holds${using}`;
      return simple ? `Goes through ${subject || "a list"} one by one${using}` : `Loops over ${subject || "a sequence"}${using}`;
    case "attempt":
      return simple ? `Tries something that might go wrong, with a backup plan${using}` : `Runs with error handling${using}`;
    case "borrow":
      return simple ? `Opens something, uses it, and tidies up after${using}` : `Works inside a context manager${using}`;
    case "return":
      if (step.empty) return simple ? "Finishes" : "Returns";
      return simple ? `Gives back the result${using}` : `Returns the result${using}`;
    case "yield":
      return simple ? `Hands over one result, then waits${using}` : `Yields a value${using}`;
    case "fail":
      return simple ? "Stops with an error" : "Raises an error";
    case "define":
      return simple ? `Prepares a smaller helper, ${subject || "to use later"}` : `Defines ${subject || "a helper"}`;
    case "set":
      return simple ? `Works out ${subject || "a value"}${using}` : `Sets ${subject || "a value"}${using}`;
    case "do":
      if (names.length) return simple ? `Asks ${list(names, 3)} to do its part` : `Calls ${list(names, 3)}`;
      return simple ? "Does a small job" : "Runs a statement";
  }
}

function describeSteps(def: Def, view: ProjectView, level: Level): Explanation["steps"] {
  const calls = view.callees(def.id).flatMap((e) => e.lines.map((line) => ({ line, to: view.graph.defs.get(e.to)! })));
  const merged: { step: Step; helpers: Def[] }[] = [];
  for (const step of def.facts!.steps) {
    const helpers = calls.filter((c) => c.line >= step.line && c.line <= step.endLine).map((c) => c.to);
    if (step.kind === "do" && !helpers.length) continue; // There is nothing useful to say about it.
    const last = merged[merged.length - 1];
    // Several assignments or small jobs in a row read better as one step.
    if (last && last.step.kind === step.kind && (step.kind === "set" || step.kind === "do")) {
      last.step = { ...last.step, endLine: step.endLine, subject: [...new Set([...(last.step.subject ?? []), ...(step.subject ?? [])])] };
      last.helpers.push(...helpers);
    } else merged.push({ step, helpers });
  }
  const steps = merged.map(({ step, helpers }) => ({ text: sentence(describeStep(step, helpers, level)), line: step.line, endLine: step.endLine }));
  if (steps.length <= MAX_STEPS) return steps;
  const rest = steps.slice(MAX_STEPS - 1);
  return [...steps.slice(0, MAX_STEPS - 1), { text: `Then ${rest.length} more steps.`, line: rest[0].line, endLine: rest[rest.length - 1].endLine }];
}

export interface Reach {
  direct: number;
  indirect: number;
  tests: number;
  files: number;
}

/** Everything that runs this, directly or through other functions. Tests are counted apart. */
export function reachOf(def: Def, view: ProjectView): Reach {
  const seen = new Set([def.id]);
  const direct = new Set((view.graph.in.get(def.id) ?? []).map((e) => e.from));
  const queue = [def.id];
  for (let i = 0; i < queue.length; i++) {
    for (const { from } of view.graph.in.get(queue[i]) ?? []) {
      if (seen.has(from)) continue;
      seen.add(from);
      queue.push(from);
    }
  }
  seen.delete(def.id);
  const all = [...seen].map((id) => view.graph.defs.get(id)!);
  const code = all.filter((d) => !isTestFile(d.file));
  return {
    direct: code.filter((d) => direct.has(d.id)).length,
    indirect: code.filter((d) => !direct.has(d.id)).length,
    tests: all.length - code.length,
    files: new Set(code.map((d) => d.file)).size,
  };
}

function describeImpact(reach: Reach, level: Level): string {
  const { direct, indirect, tests, files } = reach;
  if (level === "pro") {
    return `${direct} direct, ${indirect} transitive, across ${plural(files, "file")}. ${tests ? `Reached by ${plural(tests, "test function")}.` : "No test found that reaches it."}`;
  }
  if (level === "beginner") {
    if (!direct && !indirect) return `We can’t see anything that would notice.${tests ? ` ${tests} automatic ${tests === 1 ? "check looks" : "checks look"} at it.` : ""}`;
    const far = indirect ? `, and ${indirect} more further along the line` : "";
    const checks = tests ? ` ${tests} automatic ${tests === 1 ? "check" : "checks"} would help catch a mistake.` : " We found no automatic checks for it.";
    return `${direct} ${direct === 1 ? "piece uses" : "pieces use"} it directly${far}. They could be affected.${checks}`;
  }
  if (!direct && !indirect) return `No callers would be affected, as far as we can trace. ${tests ? `${plural(tests, "test")} would run it.` : "We found no tests for it."}`;
  return `Could affect ${plural(direct, "direct caller")}${indirect ? ` and ${indirect} more through them` : ""}, in ${plural(files, "file")}. ${tests ? `${plural(tests, "test")} would run it.` : "We found no tests for it."}`;
}

export function explain(def: Def, view: ProjectView, level: Level): Explanation {
  const simple = level === "beginner";
  const { facts } = def;
  const guess = def.kind === "module" ? "" : guessFromName(def);
  const lead = def.doc ? sentence(simple ? firstSentence(def.doc) : def.doc)
    : guess ? `Judging by its name, it ${guess}.`
    : simple ? "The author left no note about this one." : "No description in the code.";
  const reach = reachOf(def, view);
  const result: Explanation = {
    lead, origin: def.doc ? "author" : guess ? "name" : "none", details: [], metrics: [], steps: [], impact: describeImpact(reach, level),
  };
  const inside = view.defsIn(def.file).filter((d) => d.startLine >= def.startLine && d.endLine <= def.endLine && d !== def);

  if (!facts) {
    const functions = inside.filter((d) => d.kind !== "class").length;
    if (def.kind === "module") {
      result.details.push(simple ? `This is a file with ${plural(functions, "piece")} inside.` : `A file with ${plural(functions, "function")}.`);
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
    result.metrics = [
      ["Fan-in", String(view.graph.in.get(def.id)?.length ?? 0)], ["Fan-out", String(view.graph.out.get(def.id)?.length ?? 0)],
      ["Complexity", String(facts.complexity)], ["Params", String(params.filter((p) => !/^(self|cls)$/.test(p.name)).length)],
      ["Lines", String(def.endLine - def.startLine + 1)],
    ];
    return result;
  }
  result.details = [describeInputs(facts, level), describeOutput(facts, level)];
  if (!simple) result.details.push(describeShape(facts));
  if (simple && facts.isAsync) result.details.push("It can wait for slow things, such as the internet, without freezing everything else.");
  result.steps = describeSteps(def, view, level);
  return result;
}

export const originNote = (origin: Explanation["origin"], def: Def, level: Level): string =>
  origin === "author" ? (level === "beginner" ? "From the author’s own notes" : `From the comments in ${basename(def.file)}`) : "";
