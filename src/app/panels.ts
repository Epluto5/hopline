import { languageFor } from "../core/languages";
import type { Def, Edge } from "../core/model";
import { basename, h, plural } from "./dom";
import { explain, originNote, titleOf } from "./explain";
import { highlight } from "./highlight";
import type { ProjectView } from "./state";
import { WORDS, type Level } from "./words";

const MAX_RESULTS = 100;
const MAX_FILES = 1000;
const MAX_SOURCE_LINES = 600;
/** How many callers or callees to list before asking to see the rest. */
const MAX_STOPS = 8;

type Select = (id: string | null) => void;

const dot = (view: ProjectView, file: string) => h("span", { className: `dot ${view.lineOf(file)}`, ariaHidden: "true" });
const note = (text: string) => h("p", { className: "note" }, text);

/** The class or function that `def` is defined in. */
const container = (def: Def) => def.qualname.slice(0, -def.name.length - 1);

/** Turns `code` in backticks into code elements. */
const rich = (text: string) => text.split("`").map((part, i) => (i % 2 ? h("code", {}, part) : part));

function marked(text: string, query: string) {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? [text] : [text.slice(0, at), h("mark", {}, text.slice(at, at + query.length)), text.slice(at + query.length)];
}

export function renderResults(root: HTMLElement, view: ProjectView, query: string, level: Level, select: Select) {
  const results = view.search(query, MAX_RESULTS);
  root.replaceChildren(...results.map((def) => {
    const place = def.kind === "module" ? def.file : level === "beginner" ? `${def.qualname} in ${view.labelOf(def.file)}` : `${def.file}:${def.startLine}`;
    return h("button", { className: "result", type: "button", onclick: () => select(def.id) },
      h("span", { className: "name" }, ...marked(titleOf(def, level), query)), h("span", { className: "where" }, place));
  }));
  if (!results.length) root.append(note(`Nothing matches “${query}”.`));
  if (results.length === MAX_RESULTS) root.append(note("Showing the first 100. Type more to narrow it down."));
}

export function renderFiles(root: HTMLElement, view: ProjectView, selected: string | null, level: Level, select: Select) {
  const openFile = selected ? view.graph.defs.get(selected)?.file : null;
  const files = view.files();
  const folders = new Map<string, string[]>();
  for (const file of files.slice(0, MAX_FILES)) {
    const folder = file.slice(0, -basename(file).length - 1);
    folders.set(folder, [...(folders.get(folder) ?? []), file]);
  }
  const item = (def: Def, label: string, detail: string) =>
    h("button", {
      className: "stop", type: "button", title: `${def.qualname}\nline ${def.startLine}`,
      ariaCurrent: def.id === selected ? "true" : null, onclick: () => select(def.id),
    }, h("span", { className: "name" }, label), detail && h("span", { className: "where" }, detail));

  root.replaceChildren(...[...folders].map(([folder, inside]) =>
    h("section", {}, h("h3", { title: folder }, folder || "Top folder"), ...inside.map((file) => {
      const group = h("details", { open: file === openFile, className: view.lineOf(file) },
        h("summary", { title: file }, dot(view, file), h("span", { className: "name" }, basename(file))));
      const fill = () => {
        if (group.childElementCount > 1) return;
        group.append(h("div", { className: "stops" },
          item(view.graph.defs.get(file)!, WORDS[level].topLevel, ""),
          ...view.defsIn(file).map((d) => item(d, level === "beginner" ? titleOf(d, level) : d.name, container(d)))));
      };
      if (group.open) fill();
      group.addEventListener("toggle", fill);
      return group;
    }))));
  if (files.length > MAX_FILES) root.append(note(`Showing ${MAX_FILES} of ${files.length} files. Search to find the rest.`));
}

/** One stop on the strip map: a caller or a callee. */
function stop(view: ProjectView, edge: Edge, side: "in" | "out", level: Level, select: Select) {
  const def = view.graph.defs.get(side === "in" ? edge.from : edge.to)!;
  // For callers, the useful places are where the calls happen.
  const lines = side === "in" ? edge.lines : [def.startLine];
  const at = `:${lines.slice(0, 3).join(", ")}${lines.length > 3 ? ` +${lines.length - 3}` : ""}`;
  return h("button", {
    className: `stop ${view.lineOf(def.file)}${edge.certain ? "" : " likely"}`, type: "button",
    title: `${def.file}:${lines.join(", ")}`, onclick: () => select(def.id),
  },
    h("span", { className: "name" }, titleOf(def, level)),
    h("span", { className: "where" }, `${view.labelOf(def.file)}${level === "beginner" ? "" : at}`,
      !edge.certain && h("em", { title: WORDS[level].likelyHint }, WORDS[level].likely)));
}

function strip(title: string, stops: HTMLElement[], ...notes: (Node | false)[]) {
  const section = h("section", { className: "strip" }, h("h3", {}, title, stops.length > 0 && h("span", { className: "count" }, String(stops.length))));
  const shown = stops.length > MAX_STOPS + 1 ? stops.slice(0, MAX_STOPS) : stops;
  const list = h("div", {}, ...shown);
  section.append(list);
  if (shown.length < stops.length) {
    const more = h("button", { type: "button", className: "show-more" }, `Show ${stops.length - shown.length} more`);
    more.onclick = () => {
      list.append(...stops.slice(shown.length));
      more.remove();
      stops[shown.length].focus();
    };
    section.append(more);
  }
  section.append(...notes.filter((n) => n !== false));
  return section;
}

function sourceView(def: Def, view: ProjectView, level: Level, select: Select): HTMLDetailsElement {
  const all = (view.texts.get(def.file) ?? "").split("\n").slice(def.startLine - 1, def.endLine);
  // The panel is narrow, so methods lose the indentation of their class.
  const indent = Math.min(...all.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  const language = languageFor(def.file) === "python" ? "python" : "javascript";
  const calls = new Map<number, Def[]>();
  for (const edge of view.callees(def.id)) {
    for (const n of edge.lines) calls.set(n, [...(calls.get(n) ?? []), view.graph.defs.get(edge.to)!]);
  }
  const pre = h("pre", { tabIndex: 0 });
  highlight(all.slice(0, MAX_SOURCE_LINES).map((l) => l.slice(indent)).join("\n"), language).forEach((tokens, i) => {
    const n = def.startLine + i;
    const targets = calls.get(n) ?? [];
    pre.append(h("span", { className: "code-line", id: `L${n}` }, h("span", { className: "n" }, String(n)), ...tokens.map((token, k) => {
      // In `const load = api.load()`, only the second `load` is the call.
      const isCall = /^\s*[(<]/.test(tokens[k + 1]?.text ?? "") || /[<@]$/.test(tokens[k - 1]?.text ?? "");
      const target = isCall ? targets.find((d) => d.name === token.text) : undefined;
      if (target) {
        return h("button", {
          type: "button", className: `call ${view.lineOf(target.file)}`, title: `Go to ${target.qualname} in ${target.file}`,
          onclick: () => select(target.id),
        }, token.text);
      }
      return token.kind && token.kind !== "name" ? h("span", { className: token.kind }, token.text) : token.text;
    }), "\n"));
  });
  const section = h("details", { className: "source", open: level !== "beginner" }, h("summary", {}, WORDS[level].source), pre);
  if (all.length > MAX_SOURCE_LINES) section.append(h("p", { className: "note" }, `Showing the first ${MAX_SOURCE_LINES} of ${all.length} lines.`));
  return section;
}

function header(title: string, detail: (Node | string)[], line = "") {
  return h("header", { className: `sign ${line}` }, h("h2", { tabIndex: -1 }, title), h("p", {}, ...detail));
}

/** Fills the side panel with everything there is to know about the chosen function. */
export function renderDetails(root: HTMLElement, view: ProjectView, id: string, level: Level, select: Select) {
  const def = view.graph.defs.get(id)!;
  const words = WORDS[level];
  const isFile = def.kind === "module";
  const callers = view.callers(id);
  const callees = view.callees(id);
  const hidden = view.hiddenCallers(id);
  const about = explain(def, view, level);
  const source = sourceView(def, view, level, select);

  const show = (line: number, endLine: number) => {
    source.open = true;
    for (const row of source.querySelectorAll<HTMLElement>(".code-line")) {
      const n = Number(row.id.slice(1));
      row.classList.toggle("marked", n >= line && n <= endLine);
    }
    source.querySelector(`#L${line}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const missed = new Map<string, number>();
  for (const { name, line } of view.graph.unplaced.get(id) ?? []) if (!missed.has(name)) missed.set(name, line);
  const origin = originNote(about.origin, def, level);

  root.replaceChildren(...[
    header(titleOf(def, level), isFile ? [def.file]
      : level === "beginner" ? [h("code", {}, def.qualname), ` in ${view.labelOf(def.file)}`] : [`${def.file}:${def.startLine}`], view.lineOf(def.file)),
    h("section", { className: "about" },
      h("h3", {}, words.purpose),
      about.signature && h("pre", { className: "signature" }, about.signature),
      !(level === "pro" && about.origin !== "author") && h("p", { className: about.origin === "none" ? "note" : level === "pro" ? "" : "lead" }, ...rich(about.lead)),
      origin && level !== "pro" && h("p", { className: "origin" }, origin),
      ...about.details.map((text) => h("p", {}, ...rich(text))),
      about.metrics.length > 0 && h("dl", {}, ...about.metrics.map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value))))),
    !isFile && h("section", { className: "impact" }, h("h3", {}, words.impact), h("p", {}, about.impact)),
    about.steps.length > 1 && h("section", { className: "steps" }, h("h3", {}, words.steps),
      h("ol", {}, ...about.steps.map((s) =>
        h("li", {}, h("button", { type: "button", title: "Show it in the code", onclick: () => show(s.line, s.endLine) }, h("span", {}, ...rich(s.text))))))),
    strip(words.callers, callers.map((e) => stop(view, e, "in", level, select)),
      !callers.length && note(isFile ? words.moduleCallers : words.noCallers),
      hidden > 0 && note(level === "beginner" ? `${plural(hidden, "automatic check")} also ${hidden === 1 ? "uses" : "use"} it.` : `${plural(hidden, "more caller")} in tests.`)),
    strip(words.callees, callees.map((e) => stop(view, e, "out", level, select)), !callees.length && note(words.noCallees)),
    missed.size > 0 && h("details", { className: "missed" },
      h("summary", {}, words.missed, h("span", { className: "count" }, String(missed.size))),
      note(words.missedHint),
      h("ul", {}, ...[...missed].map(([name, line]) => h("li", {}, h("code", {}, `${name}()`), h("span", { className: "where" }, `line ${line}`))))),
    source,
  ].filter((n): n is HTMLElement => !!n));
  root.scrollTop = 0;
}

export function renderSummary(root: HTMLElement, view: ProjectView, name: string, level: Level, select: Select) {
  const functions = [...view.graph.defs.values()].filter((d) => d.kind !== "module" && view.shows(d));
  const ranked = functions
    .map((def) => ({ def, n: view.callers(def.id).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.def.id.localeCompare(b.def.id))
    .slice(0, 12);
  const most = ranked[0]?.n ?? 1;
  const unit = level === "beginner" ? "piece" : "function";
  root.replaceChildren(
    header(name, [`${plural(view.files().length, "file")}, ${plural(functions.length, unit)}`]),
    h("section", { className: "busiest" }, h("h3", {}, WORDS[level].busiest),
      ...ranked.map(({ def, n }) => {
        const bar = h("i");
        bar.style.width = `${(n / most) * 100}%`;
        return h("button", { type: "button", title: def.file, onclick: () => select(def.id) },
          h("span", { className: "name" }, titleOf(def, level)),
          h("span", { className: "where" }, level === "beginner" ? `used by ${n}` : plural(n, "caller")), h("span", { className: "track" }, bar));
      }),
      !ranked.length && note("No calls between functions were found.")),
  );
  const broken = view.graph.filesWithErrors;
  if (broken.length) {
    root.append(h("details", { className: "missed" }, h("summary", {}, `Partly read ${plural(broken.length, "file")}`),
      note("These use syntax the parser didn’t fully understand, so some links may be missing."),
      h("ul", {}, ...broken.slice(0, 50).map((f) => h("li", {}, h("code", {}, f))))));
  }
  root.scrollTop = 0;
}

/** The way back: the whole project, then every stop on the way here. */
export function renderTrail(root: HTMLElement, view: ProjectView, name: string, trail: string[], level: Level, select: Select) {
  const steps: [string | null, string][] = [[null, name], ...trail.map((id): [string, string] => [id, titleOf(view.graph.defs.get(id)!, level)])];
  root.replaceChildren(...steps.map(([id, label], i) =>
    h("button", { type: "button", ariaCurrent: i === steps.length - 1 ? "page" : null, title: label, onclick: () => select(id) }, label)));
  root.scrollLeft = root.scrollWidth;
}
