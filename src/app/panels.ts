import { languageFor } from "../core/languages";
import type { Def, Edge, TouchKind } from "../core/model";
import { basename, h, plural } from "./dom";
import { explain, originNote, type Explanation, reachOf, titleOf, TOUCH_KINDS, touchName } from "./explain";
import { highlight } from "./highlight";
import { affectedBy, type TourStop } from "./journeys";
import type { Mode, ProjectView } from "./state";
import { WORDS, type Level } from "./words";

const MAX_RESULTS = 100;
const MAX_FILES = 1000;
const MAX_SOURCE_LINES = 600;
/** How many callers or callees to list before asking to see the rest. */
const MAX_STOPS = 8;

type Select = (id: string | null) => void;
/** Shows something else about a function than the stop itself. */
type Show = (id: string | null, mode: Mode) => void;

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

export function renderResults(root: HTMLElement, view: ProjectView, query: string, level: Level, select: (id: string) => void) {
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

/** One stop on a strip map. `where` says what is useful to know about its place. */
function stop(view: ProjectView, def: Def, where: string, level: Level, select: Select, edge?: Edge) {
  const words = WORDS[level];
  const likely = edge && !edge.certain;
  const handoff = edge?.handoff;
  return h("button", {
    className: `stop ${view.lineOf(def.file)}${likely ? " likely" : ""}${handoff ? " handoff" : ""}`, type: "button",
    title: `${def.file}:${def.startLine}`, onclick: () => select(def.id),
  },
    h("span", { className: "name" }, titleOf(def, level)),
    h("span", { className: "where" }, where,
      likely && h("em", { title: words.likelyHint }, words.likely), handoff && h("em", { title: words.handoffHint }, words.handoff)));
}

/** A caller or a callee. For callers, the useful places are where the calls happen. */
function neighbor(view: ProjectView, edge: Edge, side: "in" | "out", level: Level, select: Select) {
  const def = view.graph.defs.get(side === "in" ? edge.from : edge.to)!;
  const lines = side === "in" ? edge.lines : [def.startLine];
  const at = `:${lines.slice(0, 3).join(", ")}${lines.length > 3 ? ` +${lines.length - 3}` : ""}`;
  return stop(view, def, `${view.labelOf(def.file)}${level === "beginner" ? "" : at}`, level, select, edge);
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

/** How much a change would touch, as three numbers. */
const figures = ({ figures, note: text }: Explanation["impact"]) => [
  h("dl", { className: "figures" }, ...figures.map(([n, label]) => h("div", { className: n ? "" : "zero" }, h("dd", {}, n.toLocaleString("en")), h("dt", {}, label)))),
  text && note(text),
];

function header(title: string, detail: (Node | string)[]) {
  return h("header", { className: "sign" }, h("h2", { tabIndex: -1 }, title), h("p", {}, ...detail));
}

/** Fills the side panel with everything there is to know about the chosen function. */
export function renderDetails(root: HTMLElement, view: ProjectView, id: string, level: Level, select: Select, show: Show) {
  const def = view.graph.defs.get(id)!;
  const words = WORDS[level];
  const isFile = def.kind === "module";
  const callers = view.callers(id).filter((e) => e.from !== id);
  const callees = view.callees(id);
  const hidden = view.hiddenCallers(id);
  const about = explain(def, view, level);
  const source = sourceView(def, view, level, select);

  const showLines = (line: number, endLine: number) => {
    source.open = true;
    for (const row of source.querySelectorAll<HTMLElement>(".code-line")) {
      const n = Number(row.id.slice(1));
      row.classList.toggle("marked", n >= line && n <= endLine);
    }
    source.querySelector(`#L${line}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const missed = new Map<string, number>();
  for (const { name, line } of view.graph.unplaced.get(id) ?? []) if (!missed.has(name)) missed.set(name, line);
  const { direct, indirect } = reachOf(def, view);
  const origin = originNote(about.origin, def, level);

  root.replaceChildren(...[
    header(titleOf(def, level), isFile ? [def.file]
      : level === "beginner" ? [h("code", {}, def.qualname), ` in ${view.labelOf(def.file)}`] : [`${def.file}:${def.startLine}`]),
    h("section", { className: "about" },
      h("h3", {}, words.purpose),
      about.signature && h("pre", { className: "signature" }, about.signature),
      !(level === "pro" && about.origin !== "author") && h("p", { className: about.origin === "none" ? "note" : level === "pro" ? "" : "lead" }, ...rich(about.lead)),
      origin && level !== "pro" && h("p", { className: "origin" }, origin),
      ...about.details.map((text) => h("p", {}, ...rich(text))),
      about.metrics.length > 0 && h("dl", {}, ...about.metrics.map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value))))),
    !isFile && h("section", { className: "impact" }, h("h3", {}, words.impact), ...figures(about.impact),
      h("div", { className: "actions" },
        direct + indirect > 0 && h("button", { type: "button", onclick: () => show(id, { t: "impact" }) }, "Show on the map"),
        h("button", { type: "button", onclick: () => show(id, { t: "route", to: null, pick: 0 }) }, level === "pro" ? "Call path from here" : "Find a route from here"))),
    about.steps.length > 1 && h("section", { className: "steps" }, h("h3", {}, words.steps),
      h("ol", {}, ...about.steps.map((s) =>
        h("li", {}, h("button", { type: "button", title: "Show it in the code", onclick: () => showLines(s.line, s.endLine) }, h("span", {}, ...rich(s.text))))))),
    strip(words.callers, callers.map((e) => neighbor(view, e, "in", level, select)),
      !callers.length && note(isFile ? words.moduleCallers : words.noCallers),
      hidden > 0 && note(level === "beginner" ? `${plural(hidden, "automatic check")} also ${hidden === 1 ? "uses" : "use"} it.` : `${plural(hidden, "more caller")} in tests.`)),
    strip(words.callees, callees.map((e) => neighbor(view, e, "out", level, select)), !callees.length && note(words.noCallees)),
    missed.size > 0 && h("details", { className: "missed" },
      h("summary", {}, words.missed, h("span", { className: "count" }, String(missed.size))),
      note(words.missedHint),
      h("ul", {}, ...[...missed].map(([name, line]) => h("li", {}, h("code", {}, `${name}()`), h("span", { className: "where" }, `line ${line}`))))),
    source,
  ].filter((n): n is HTMLElement => !!n));
  root.scrollTop = 0;
}

export function renderSummary(root: HTMLElement, view: ProjectView, name: string, level: Level, select: Select, show: Show, hasTour: boolean) {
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
    ...(hasTour ? [h("section", { className: "invite" }, h("p", {}, WORDS[level].tourIntro),
      h("button", { type: "button", className: "primary", onclick: () => show(null, { t: "tour", at: 0 }) }, "Take the tour"))] : []),
    h("section", { className: "busiest" }, h("h3", {}, WORDS[level].busiest),
      ...ranked.map(({ def, n }) => {
        const bar = h("i");
        bar.style.width = `${(n / most) * 100}%`;
        return h("button", { type: "button", title: def.file, onclick: () => select(def.id) },
          h("span", { className: "name" }, titleOf(def, level)),
          h("span", { className: "where" }, level === "beginner" ? `used by ${n}` : plural(n, "caller")), h("span", { className: "track" }, bar));
      }),
      !ranked.length && note("No calls between functions were found.")),
    outside(view, level, select),
  );
  const broken = view.graph.filesWithErrors;
  if (broken.length) {
    root.append(h("details", { className: "missed" }, h("summary", {}, `Partly read ${plural(broken.length, "file")}`),
      note("These use syntax the parser didn’t fully understand, so some links may be missing."),
      h("ul", {}, ...broken.slice(0, 50).map((f) => h("li", {}, h("code", {}, f))))));
  }
  root.scrollTop = 0;
}

/** Where the program meets the outside world: the internet, files, a database and so on. */
function outside(view: ProjectView, level: Level, select: Select) {
  const byKind = new Map(TOUCH_KINDS.map((kind): [TouchKind, Map<Def, Set<string>>] => [kind, new Map()]));
  for (const def of view.graph.defs.values()) {
    if (!view.shows(def)) continue;
    for (const { kind, via } of def.touches ?? []) {
      const places = byKind.get(kind)!;
      places.set(def, (places.get(def) ?? new Set()).add(via));
    }
  }
  const kinds = [...byKind].filter(([, places]) => places.size);
  return h("section", { className: "outside", hidden: !kinds.length }, h("h3", {}, WORDS[level].outside),
    ...kinds.map(([kind, places]) => {
      const group = h("details", {}, h("summary", {}, h("span", { className: "name" }, touchName(kind, level)), h("span", { className: "count" }, String(places.size))));
      // Projects can have hundreds of these, so they are only listed when asked for.
      group.addEventListener("toggle", () => {
        if (group.childElementCount > 1) return;
        const shown = [...places].slice(0, MAX_RESULTS);
        group.append(h("div", { className: "strip" }, h("div", {}, ...shown.map(([def, via]) =>
          stop(view, def, level === "beginner" ? view.labelOf(def.file) : `${[...via].slice(0, 2).join(", ")} in ${view.labelOf(def.file)}`, level, select)))),
          ...(places.size > shown.length ? [note(`Showing the first ${MAX_RESULTS} of ${places.size}.`)] : []));
      });
      return group;
    }), note(WORDS[level].outsideHint));
}

/** Lists everything that a change to one function could affect, nearest first. */
export function renderImpact(root: HTMLElement, view: ProjectView, id: string, level: Level, select: Select) {
  const def = view.graph.defs.get(id)!;
  const words = WORDS[level];
  const byStep = new Map<number, Def[]>();
  for (const [n, step] of affectedBy(id, view)) {
    const other = view.graph.defs.get(n)!;
    if (view.shows(other)) byStep.set(step, [...(byStep.get(step) ?? []), other]);
  }
  const titles = level === "pro" ? ["Direct callers", "Depth"] : level === "beginner" ? ["Use it directly", "Steps away"] : ["Call it directly", "Levels away"];
  root.replaceChildren(
    header(titleOf(def, level), [words.impact]),
    h("section", { className: "impact" }, ...figures(explain(def, view, level).impact),
      h("div", { className: "actions" }, h("button", { type: "button", onclick: () => select(id) }, "Back to its details"))),
    ...[...byStep].map(([step, defs]) =>
      strip(step === 1 ? titles[0] : level === "pro" ? `Depth ${step}` : `${step} ${titles[1].toLowerCase()}`,
        defs.map((d) => stop(view, d, view.labelOf(d.file), level, select)))),
  );
  root.scrollTop = 0;
}

/** A box to search for a function, which then shows the chosen one. */
function picker(view: ProjectView, label: string, id: string | null, level: Level, pick: (id: string) => void) {
  const chosen = id ? view.graph.defs.get(id)! : null;
  const name = chosen ? titleOf(chosen, level) : "";
  const results = h("div", { className: "results", hidden: true });
  const input = h("input", {
    type: "search", value: name, placeholder: WORDS[level].search, autocomplete: "off", spellcheck: false, ariaLabel: label,
    className: chosen ? "" : "missing",
  });
  const search = () => {
    const query = input.value.trim();
    results.hidden = !query || query === name;
    if (!results.hidden) renderResults(results, view, query, level, pick);
  };
  input.oninput = search;
  input.onfocus = () => input.select();
  const field = h("div", { className: "picker" }, h("span", { ariaHidden: "true" }, label), h("div", { className: "finder" }, input, results));
  field.addEventListener("keydown", (event) => moveThrough(event, input, results));
  field.addEventListener("focusout", (event) => {
    if (field.contains(event.relatedTarget as Node | null)) return;
    results.hidden = true;
    input.value = name;
  });
  return field;
}

/** Arrow keys move through search results, starting from the search box. Enter takes the first one. */
export function moveThrough(event: KeyboardEvent, input: HTMLInputElement, results: HTMLElement) {
  const items = [...results.querySelectorAll<HTMLButtonElement>("button")];
  if (event.key === "Enter" && event.target === input && !results.hidden) items[0]?.click();
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const next = items.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowDown" ? 1 : -1);
  (next < 0 ? input : items[next])?.focus();
}

interface RoutePlan {
  from: string | null;
  to: string | null;
  routes: Edge[][];
  pick: number;
  /** There is no route this way, but there is one back. */
  onlyBack: boolean;
}

export function renderRoute(root: HTMLElement, view: ProjectView, plan: RoutePlan, level: Level, select: Select, show: Show) {
  const words = WORDS[level];
  const { from, to, routes, pick, onlyBack } = plan;
  const go = (a: string | null, b: string | null, n = 0) => show(a, { t: "route", to: b, pick: n });
  const swap = () => go(to, from);
  const defOf = (id: string) => view.graph.defs.get(id)!;
  const name = (id: string) => titleOf(defOf(id), level);
  const route = routes[pick];

  const result: HTMLElement[] = [];
  if (from && to && from === to) result.push(note("Those are the same. Pick two different ones."));
  else if (route) {
    const between = route.length - 1;
    const text = level === "pro" ? `${plural(route.length, "edge")}${routes.length > 1 ? `, ${routes.length} paths of equal length` : ""}.`
      : between ? `“${name(from!)}” leads to “${name(to!)}” through ${plural(between, level === "beginner" ? "other piece" : "other function")}.`
      : `“${name(from!)}” ${level === "beginner" ? "uses" : "calls"} “${name(to!)}” directly.`;
    const verb = (e: Edge) => (e.handoff ? (level === "beginner" ? "handed over" : "passed") : level === "beginner" ? "used" : "called");
    result.push(
      h("section", {}, h("p", {}, text),
        routes.length > 1 && h("div", { className: "actions" }, h("button", { type: "button", onclick: () => go(from, to, (pick + 1) % routes.length) },
          `Route ${pick + 1} of ${routes.length}: show the next`))),
      strip("Stops", [
        stop(view, defOf(from!), view.labelOf(defOf(from!).file), level, select),
        ...route.map((e) => stop(view, defOf(e.to), level === "beginner" ? view.labelOf(defOf(e.to).file)
          : `${verb(e)} at ${view.labelOf(defOf(e.from).file)}:${e.lines[0]}`, level, select, e)),
      ]),
    );
  } else if (from && to) {
    result.push(h("section", {}, h("p", {}, onlyBack ? `“${name(from)}” doesn’t lead to “${name(to)}”, but the other way round works.` : words.noRoute),
      onlyBack && h("div", { className: "actions" }, h("button", { type: "button", onclick: swap }, "Turn it around"))));
  }
  root.replaceChildren(
    header(words.route, [words.routeIntro]),
    h("section", { className: "route-form" },
      picker(view, "From", from, level, (id) => go(id, to)), picker(view, "To", to, level, (id) => go(from, id)),
      h("button", { type: "button", className: "swap", ariaLabel: "Swap from and to", title: "Swap", onclick: swap }, "⇅")),
    ...result,
  );
  root.scrollTop = 0;
}

/** Puts the tour's own card above the details of the stop. */
export function renderTour(root: HTMLElement, view: ProjectView, tour: TourStop[], at: number, level: Level, show: Show, leave: () => void) {
  const { why, count, files } = tour[at];
  const go = (n: number) => show(null, { t: "tour", at: n });
  const unit = plural(count, level === "beginner" ? "other piece" : "other function");
  const isFirst = why === "start";
  const text = why !== "shared"
    ? level === "pro" ? `${isFirst ? "Likely entry point" : "Entry point of a separate program"}: no callers in the core code, reaches ${count} functions in ${plural(files, "file")}.`
      : `${!isFirst ? "Another part of the project starts here, separate from the first."
        : level === "beginner" ? "The program most likely starts here." : "This is most likely the main entry point."} It sets off ${unit}, in ${plural(files, "file")}.`
    : level === "pro" ? `Fan-in ${count}, from ${plural(files, "file")}.`
    : `${unit[0].toUpperCase() + unit.slice(1)} in ${plural(files, "file")} ${count === 1 ? "relies" : "rely"} on this one, so it’s worth knowing early.`;
  const last = at === tour.length - 1;
  root.prepend(h("section", { className: "tour-card" },
    h("div", { className: "tour-line" }, ...tour.map((s, i) => {
      const def = view.graph.defs.get(s.id)!;
      return h("button", { type: "button", title: titleOf(def, level), ariaLabel: `Stop ${i + 1}: ${titleOf(def, level)}`, ariaCurrent: i === at ? "step" : null, onclick: () => go(i) });
    })),
    h("p", {}, h("b", {}, `Stop ${at + 1} of ${tour.length}. `), text),
    at === 0 && h("p", { className: "note" }, "We picked these stops from how the code connects. The author might choose others."),
    h("div", { className: "actions" },
      h("button", { type: "button", className: "primary", onclick: () => (last ? leave() : go(at + 1)) }, last ? "Finish" : "Next stop"),
      at > 0 && h("button", { type: "button", onclick: () => go(at - 1) }, "Back"),
      !last && h("button", { type: "button", onclick: leave }, "Leave the tour"))));
}

/** The way back: the whole project, then every stop on the way here. */
export function renderTrail(root: HTMLElement, view: ProjectView, name: string, trail: string[], level: Level, select: Select) {
  const steps: [string | null, string][] = [[null, name], ...trail.map((id): [string, string] => [id, titleOf(view.graph.defs.get(id)!, level)])];
  root.replaceChildren(...steps.map(([id, label], i) =>
    h("button", { type: "button", ariaCurrent: i === steps.length - 1 ? "page" : null, title: label, onclick: () => select(id) }, label)));
  root.scrollLeft = root.scrollWidth;
}
