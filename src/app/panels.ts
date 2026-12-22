import { dedent, diffLines, type Change, type DiffLine } from "../core/diff";
import { languageFor } from "../core/languages";
import type { Def, Edge, TouchKind } from "../core/model";
import { isTestFile } from "../core/resolve";
import { basename, h, plural } from "./dom";
import { explain, originNote, type Explanation, reachOf, titleOf, TOUCH_KINDS, touchName } from "./explain";
import { highlight } from "./highlight";
import { affectedBy, leadsTo, testedIn, type TourStop } from "./journeys";
import type { Folder, Mode, ProjectView } from "./state";
import { WORDS, type Level } from "./words";

const MAX_RESULTS = 100;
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

/** In a project with more files than this, folders start closed. */
const MANY_FILES = 40;

/** The folder's name next to the folder that it is in. */
const folderName = (folder: Folder, outer: Folder) => folder.path.slice(outer.path.length, -1);

/** `here` is the file or folder that is on the map. */
export function renderFiles(root: HTMLElement, view: ProjectView, selected: string | null, here: string | null, level: Level, select: Select) {
  const openFile = selected ? view.graph.defs.get(selected)?.file : null;
  const item = (def: Def, label: string, detail: string) =>
    h("button", {
      className: "stop", type: "button", title: `${def.qualname}\nline ${def.startLine}`,
      ariaCurrent: def.id === selected ? "true" : null, onclick: () => select(def.id),
    }, h("span", { className: "name" }, label), detail && h("span", { className: "where" }, detail));

  /** A part that opens. Large projects have thousands of these, so each is filled when it first opens. */
  const fold = (className: string, open: boolean, summary: HTMLElement, fill: () => HTMLElement, remember?: string) => {
    const group = h("details", { open, className }, summary);
    const update = () => {
      if (group.open && group.childElementCount === 1) group.append(fill());
    };
    update();
    // Only what the person opens or closes counts, and not what opens along with the map.
    if (remember) summary.addEventListener("click", () => view.folds.set(remember, !group.open));
    group.addEventListener("toggle", update);
    return group;
  };
  const showFile = (file: string) =>
    fold(`file ${view.lineOf(file)}`, file === openFile, h("summary", { title: file }, dot(view, file), h("span", { className: "name" }, basename(file))), () =>
      h("div", { className: "stops" },
        item(view.graph.defs.get(file)!, WORDS[level].topLevel, ""),
        ...view.defsIn(file).map((d) => item(d, level === "beginner" ? titleOf(d, level) : d.name, container(d)))));
  const tree = view.tree();
  const inside = (folder: Folder): HTMLElement[] => [
    ...folder.folders.map((f) => {
      const open = (here?.startsWith(f.path) || view.folds.get(f.path)) ?? tree.size <= MANY_FILES;
      return fold("folder", open, h("summary", { title: f.path }, h("span", { className: "name" }, folderName(f, folder)), h("span", { className: "count" }, String(f.size))),
        () => h("div", { className: "inside" }, ...inside(f)), f.path);
    }),
    ...folder.files.map(showFile),
  ];
  root.replaceChildren(...(tree.path ? [h("h3", {}, tree.path.slice(0, -1))] : []), ...inside(tree));
}

/** One stop on a strip map. `where` says what is useful to know about its place. */
function stop(view: ProjectView, def: Def, where: string, level: Level, select: Select, edge?: Edge, badge?: string) {
  const words = WORDS[level];
  const likely = edge && !edge.certain;
  const handoff = edge?.handoff;
  // A file's own code already has the file as its name.
  if (def.kind === "module" && where === view.labelOf(def.file)) where = words.topLevel;
  return h("button", {
    className: `stop ${view.lineOf(def.file)}${likely ? " likely" : ""}${handoff ? " handoff" : ""}`, type: "button",
    title: `${def.file}:${def.startLine}`, onclick: () => select(def.id),
  },
    h("span", { className: "name" }, titleOf(def, level)),
    h("span", { className: "where" }, badge && h("b", { className: "badge" }, badge), where,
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

/** Unchanged lines to show around each change. */
const AROUND = 3;

/** Two versions of some code as one text, with what went and what came marked. */
function diffView(before: string, after: string, firstLine: number, file: string) {
  const language = languageFor(file) === "python" ? "python" : "javascript";
  const [old, now] = [before, after].map((text) => highlight(text, language));
  const lines = after ? diffLines(before, after) : before.split("\n").map((text): DiffLine => ({ how: "gone", text }));
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - AROUND), i + AROUND + 1).some((l) => l.how !== "same"));
  const pre = h("pre", { tabIndex: 0, className: "diff" });
  let [i, j] = [0, 0];
  let hidden = 0;
  const showHidden = () => {
    if (hidden) pre.append(h("span", { className: "code-line skipped" }, `${plural(hidden, "line")} unchanged\n`));
    hidden = 0;
  };
  lines.forEach(({ how }, k) => {
    const tokens = how === "gone" ? old[i] : now[j];
    const n = how === "gone" ? "" : String(firstLine + j);
    if (how !== "new") i++;
    if (how !== "gone") j++;
    if (!near[k]) return void hidden++;
    showHidden();
    pre.append(h("span", { className: `code-line ${how}` }, h("span", { className: "n" }, n),
      h("span", { className: "sign-mark" }, how === "new" ? "+" : how === "gone" ? "−" : " "),
      ...(tokens ?? []).map((t) => (t.kind && t.kind !== "name" ? h("span", { className: t.kind }, t.text) : t.text)), "\n"));
  });
  showHidden();
  return pre;
}

/** The code of a function as it is now. */
const codeOf = (def: Def, view: ProjectView) => dedent((view.texts.get(def.file) ?? "").split(/\r?\n/).slice(def.startLine - 1, def.endLine));

/** What a change did to this function. */
function changeSection(def: Def, change: Change, view: ProjectView, level: Level, show: Show) {
  const { how, before, was } = change;
  const text = how === "new" ? "It’s new." : how === "moved" ? `It moved here from ${was}, with the same code.`
    : how === "renamed" ? `It was called ${was}. The rest is the same.` : "";
  const after = def.kind === "module" ? view.texts.get(def.file) ?? "" : codeOf(def, view);
  return h("section", { className: "source changed" }, h("h3", {}, WORDS[level].diff), text && note(text),
    before !== undefined && diffView(before, after, def.startLine, def.file),
    h("div", { className: "actions" }, h("button", { type: "button", onclick: () => show(null, { t: "changes" }) }, "See the whole change")));
}

/** Lists what a pull request, a commit or a diff changes, and what depends on that. */
export function renderChanges(root: HTMLElement, view: ProjectView, level: Level, select: Select, another: () => void) {
  const words = WORDS[level];
  const { title, detail, url, changes, unknown, otherFiles } = view.change!;
  const news = changes.filter((c) => !c.isPart);
  const here = news.filter((c) => c.id !== undefined).map((c) => ({ change: c, def: view.graph.defs.get(c.id!)! }));
  const removed = news.filter((c) => c.id === undefined);
  const affected = [...affectedBy([...view.changeOf.keys()], view).keys()].map((id) => view.graph.defs.get(id)!).filter((d) => view.shows(d));
  const tested = testedIn(view);
  const untested = tested ? here.filter(({ def }) => /function|method/.test(def.kind) && !isTestFile(def.file) && !tested.has(def.id)) : [];
  const unit = level === "beginner" ? "piece" : "function";
  const show = ({ def, change }: (typeof here)[number]) =>
    stop(view, def, view.labelOf(def.file), level, select, undefined, words.how[change.how]);
  // A file's own code is mostly imports, so it comes after its functions.
  const order = (a: Def, b: Def) => a.file.localeCompare(b.file) || Number(a.kind === "module") - Number(b.kind === "module") || a.startLine - b.startLine;

  root.replaceChildren(
    header(title, [detail, ...(url ? [" · ", h("a", { href: url, target: "_blank", rel: "noreferrer" }, "Open on GitHub")] : [])]),
    h("section", { className: "impact" }, ...figures({
      figures: [
        [news.length, `${plural(news.length, unit).replace(/^\S+ /, "")} changed`],
        [affected.length, level === "beginner" ? "others could notice" : "others depend on them"],
        ...(tested ? [[untested.length, level === "beginner" ? "without a check" : "not reached by a test"] as [number, string]] : []),
      ],
    } as Explanation["impact"])),
    news.length ? strip(words.changedParts, here.sort((a, b) => order(a.def, b.def)).map(show))
      : h("section", {}, note("It changes no functions that we can read.")),
    ...(removed.length ? [h("section", { className: "removed" }, h("h3", {}, "Removed", h("span", { className: "count" }, String(removed.length))),
      ...removed.map((c) => h("details", { className: "source" }, h("summary", {}, h("span", { className: "name" }, c.qualname), h("span", { className: "where" }, c.file)),
        diffView(c.before ?? "", "", 1, c.file))))] : []),
    strip(words.affected, affected.map((d) => stop(view, d, view.labelOf(d.file), level, select)),
      !affected.length && note(level === "beginner" ? "Nothing else, as far as we can see." : "Nothing else that we can trace.")),
    ...(untested.length ? [strip(words.untested, untested.map(show), note(level === "beginner"
      ? "We follow the links we can see. A check that works from outside, such as through a website, doesn’t show up here."
      : "Going by the calls we can trace. Tests that work from outside, such as over HTTP, don’t show up here."))] : []),
  );
  const rest = [
    otherFiles && `It also changes ${plural(otherFiles, "file")} without code that we can read.`,
    unknown.length && `We couldn’t compare ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ""}, because the diff doesn’t match.`,
  ].filter(Boolean);
  root.append(h("section", {}, rest.length > 0 && note(rest.join(" ")),
    h("div", { className: "actions" }, h("button", { type: "button", onclick: another }, "Look at another change"))));
  root.scrollTop = 0;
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
  const change = view.changeOf.get(id);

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
    change && changeSection(def, change, view, level, show),
    isFile && view.graph.filesWithErrors.includes(def.file) && note("Some of this file uses syntax that we couldn’t read, so parts may be missing here."),
    !isFile && h("section", { className: "impact" }, h("h3", {}, words.impact), ...figures(about.impact),
      h("div", { className: "actions" },
        direct + indirect > 0 && h("button", { type: "button", onclick: () => show(id, { t: "impact" }) }, "Show on the map"),
        h("button", { type: "button", onclick: () => show(id, { t: "route", to: null, pick: 0 }) }, level === "pro" ? "Call path from here" : "Find a route from here"))),
    about.steps.length > 1 && h("section", { className: "steps" }, h("h3", {}, words.steps),
      h("ol", {}, ...about.steps.map((s) =>
        h("li", {}, h("button", { type: "button", title: "Show it in the code", onclick: () => showLines(s.line, s.endLine) }, h("span", {}, ...rich(s.text))))))),
    isFile && insideFile(view, def.file, level, select),
    strip(isFile ? words.runsFrom : words.callers, callers.map((e) => neighbor(view, e, "in", level, select)),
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

/** What a file holds, the most used first, and which other files use that. */
function insideFile(view: ProjectView, file: string, level: Level, select: Select) {
  const words = WORDS[level];
  const uses = new Map<string, number>();
  const pieces = view.defsIn(file).filter((d) => !view.isInner(d)).map((def) => {
    const outside = view.callers(def.id).map((e) => view.graph.defs.get(e.from)!.file).filter((f) => f !== file);
    for (const f of outside) uses.set(f, (uses.get(f) ?? 0) + 1);
    return { def, n: view.callers(def.id).length };
  }).sort((a, b) => b.n - a.n);
  const others = [...uses].sort((a, b) => b[1] - a[1]).map(([f]) => stop(view, view.graph.defs.get(f)!, "", level, select));
  return h("div", {},
    pieces.length > 0 && strip(words.inside, pieces.map(({ def, n }) => stop(view, def, n ? (level === "beginner" ? `used by ${n}` : plural(n, "caller")) : "", level, select))),
    others.length > 0 && strip(words.usedByFiles, others));
}

/** Tells about the whole project, or about one folder in it. */
export function renderSummary(root: HTMLElement, view: ProjectView, name: string, folder: Folder | null, level: Level, select: Select, show: Show, hasTour: boolean) {
  const isHere = (d: Def) => d.kind !== "module" && view.shows(d) && (!folder || d.file.startsWith(folder.path));
  const functions = [...view.graph.defs.values()].filter(isHere);
  const ranked = functions
    .map((def) => ({ def, n: view.callers(def.id).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.def.id.localeCompare(b.def.id))
    .slice(0, MAX_RESULTS)
    .filter((x) => !view.isInner(x.def))
    .slice(0, folder ? 8 : 12);
  const most = ranked[0]?.n ?? 1;
  const unit = level === "beginner" ? "piece" : "function";
  const steps = folder ? view.foldersTo(folder.path) : [];
  const outer = steps[steps.length - 2] ?? view.tree();
  const around = folder && view.around(folder);
  /** Files and folders outside this one, the most connected first. */
  const places = (counts: Map<string, number>) => [...counts].sort((a, b) => b[1] - a[1]).map(([path, n]) => {
    const isFolder = path.endsWith("/");
    return h("button", { type: "button", className: `stop ${view.lineOf(path)}`, title: path, onclick: () => (isFolder ? show(null, { t: "folder", path }) : select(path)) },
      h("span", { className: "name" }, isFolder ? path.slice(view.tree().path.length, -1) : view.labelOf(path)),
      h("span", { className: "where" }, level === "beginner" ? plural(n, "time") : plural(n, "call")));
  });
  root.replaceChildren(
    header(folder ? folderName(folder, outer) : name, [`${plural(folder?.size ?? view.files().length, "file")}, ${plural(functions.length, unit)}`]),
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
    ...(around ? [
      strip(WORDS[level].callers, places(around.usedBy), !around.usedBy.size && note("Nothing outside this folder, as far as we can see.")),
      strip(WORDS[level].callees, places(around.uses), !around.uses.size && note("Nothing outside this folder, as far as we can see.")),
    ] : []),
    outside(view, isHere, level, select),
  );
  const broken = folder ? [] : view.graph.filesWithErrors;
  if (broken.length) {
    root.append(h("details", { className: "missed" }, h("summary", {}, `Partly read ${plural(broken.length, "file")}`),
      note("These use syntax the parser didn’t fully understand, so some links may be missing."),
      h("ul", {}, ...broken.slice(0, 50).map((f) => h("li", {}, h("code", {}, f))))));
  }
  root.scrollTop = 0;
}

/** Where the program meets the outside world: the internet, files, a database and so on. */
function outside(view: ProjectView, isHere: (def: Def) => boolean, level: Level, select: Select) {
  const byKind = new Map(TOUCH_KINDS.map((kind): [TouchKind, Map<Def, Set<string>>] => [kind, new Map()]));
  for (const def of view.graph.defs.values()) {
    if (!isHere(def)) continue;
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
  const inner = leadsTo(tour[at].id, view).size;
  const go = (n: number) => show(null, { t: "tour", at: n });
  const unit = plural(count, level === "beginner" ? "other piece" : "other function");
  const isFirst = why === "start";
  const text = why !== "shared"
    ? level === "pro" ? `${isFirst ? "Likely entry point" : "Entry point of a separate program"}: no callers in the core code, reaches ${count} functions in ${plural(files, "file")}.`
      : `${!isFirst ? "Another part of the project starts here, separate from the first."
        : level === "beginner" ? "The program most likely starts here." : "This is most likely the main entry point."} It sets off ${unit}, in ${plural(files, "file")}.`
    // With only a few users, it is here for how much it does.
    : count < 3 && inner > 2 ? (level === "pro" ? `Reaches ${inner} functions. Fan-in ${count}.` : `Much of the work happens from here. It sets off ${plural(inner, level === "beginner" ? "other piece" : "other function")}.`)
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

/** The way back: the whole project, then every folder or stop on the way here. */
export function renderTrail(root: HTMLElement, steps: { label: string; go: () => void }[]) {
  root.replaceChildren(...steps.map(({ label, go }, i) =>
    h("button", { type: "button", ariaCurrent: i === steps.length - 1 ? "page" : null, title: label, onclick: go }, label)));
  root.scrollLeft = root.scrollWidth;
}

/** The names of the folders that lead to `path`, each without the ones before it. */
export function folderSteps(view: ProjectView, path: string, show: Show) {
  return view.foldersTo(path).map((folder, i, all) => ({
    label: folderName(folder, all[i - 1] ?? view.tree()), go: () => show(null, { t: "folder", path: folder.path }),
  }));
}
