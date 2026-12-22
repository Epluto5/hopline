import type { Def, Edge } from "../core/model";
import { basename, h, plural } from "./dom";
import type { ProjectView } from "./state";

const MAX_RESULTS = 100;
const MAX_FILES = 1000;
const MAX_SOURCE_LINES = 600;

type Select = (id: string) => void;

const row = (def: Def, selected: string | null, select: Select, detail: string) =>
  h("button", {
    className: "row", type: "button", title: `${def.qualname}\n${def.file}:${def.startLine}`,
    ariaCurrent: def.id === selected ? "true" : null, onclick: () => select(def.id),
  }, h("span", { className: "name" }, def.name), h("span", { className: "where" }, detail));

/** The class or function that `def` is defined in. */
const container = (def: Def) => def.qualname.slice(0, -def.name.length - 1);

export function renderList(root: HTMLElement, view: ProjectView, query: string, selected: string | null, select: Select) {
  if (query) {
    const results = view.search(query, MAX_RESULTS);
    root.replaceChildren(...results.map((d) => row(d, selected, select, d.kind === "module" ? d.file : `${basename(d.file)}:${d.startLine}`)));
    if (!results.length) root.append(h("p", { className: "note" }, `Nothing matches “${query}”.`));
    if (results.length === MAX_RESULTS) root.append(h("p", { className: "note" }, "Showing the first 100. Type more to narrow it down."));
    return;
  }
  const openFile = selected ? view.graph.defs.get(selected)?.file : null;
  const files = view.files();
  root.replaceChildren(...files.slice(0, MAX_FILES).map((file) => {
    const group = h("details", { open: file === openFile },
      h("summary", { title: file }, h("span", { className: "name" }, basename(file)), h("span", { className: "where" }, file.slice(0, -basename(file).length - 1))));
    const fill = () => {
      if (group.childElementCount > 1) return;
      const defs = view.defsIn(file);
      group.append(
        row(view.graph.defs.get(file)!, selected, select, "top-level code"),
        ...defs.map((d) => row(d, selected, select, container(d) || `line ${d.startLine}`)),
      );
    };
    if (group.open) fill();
    group.addEventListener("toggle", fill);
    return group;
  }));
  if (files.length > MAX_FILES) root.append(h("p", { className: "note" }, `Showing ${MAX_FILES} of ${files.length} files. Search to find the rest.`));
}

function linkList(title: string, side: "in" | "out", edges: Edge[], view: ProjectView, select: Select, empty: string) {
  const section = h("section", { className: `links ${side}` }, h("h3", {}, title, " ", h("span", { className: "count" }, String(edges.length))));
  if (!edges.length) section.append(h("p", { className: "note" }, empty));
  for (const edge of edges) {
    const def = view.graph.defs.get(side === "in" ? edge.from : edge.to)!;
    // For callers, the useful place is where the call happens.
    const at = side === "in" ? edge.lines[0] : def.startLine;
    section.append(h("button", { className: "row", type: "button", title: `${def.file}:${at}`, onclick: () => select(def.id) },
      h("span", { className: "name" }, def.kind === "module" ? `${def.name} (top level)` : def.qualname,
        !edge.certain && h("em", { title: "Linked by method name only: no other method in the project has this name." }, "likely")),
      h("span", { className: "where" }, `${basename(def.file)}:${at}`)));
  }
  return section;
}

function sourceView(def: Def, view: ProjectView): HTMLElement {
  const lines = (view.texts.get(def.file) ?? "").split("\n").slice(def.startLine - 1, def.endLine);
  const calls = new Set(view.callees(def.id).flatMap((e) => e.lines));
  const pre = h("pre", { tabIndex: 0 });
  lines.slice(0, MAX_SOURCE_LINES).forEach((text, i) => {
    const n = def.startLine + i;
    pre.append(h("span", { className: calls.has(n) ? "line call" : "line" }, h("span", { className: "n" }, String(n)), h("code", {}, text || " ")));
  });
  const section = h("section", {}, h("h3", {}, "Source"), pre);
  if (lines.length > MAX_SOURCE_LINES) section.append(h("p", { className: "note" }, `Showing the first ${MAX_SOURCE_LINES} of ${lines.length} lines.`));
  return section;
}

export function renderDetails(root: HTMLElement, view: ProjectView, id: string, select: Select) {
  const def = view.graph.defs.get(id)!;
  const hidden = view.hiddenCallers(id);
  const callers = linkList("Called by", "in", view.callers(id), view, select,
    def.kind === "module" ? "Top-level code runs when the file loads." : "No callers found. It may be an entry point, a callback, or unused.");
  if (hidden) callers.append(h("p", { className: "note" }, `${plural(hidden, "more caller")} in tests.`));

  const missed = new Map<string, number>();
  for (const { name, line } of view.graph.unplaced.get(id) ?? []) if (!missed.has(name)) missed.set(name, line);

  root.replaceChildren(
    h("header", {},
      h("h2", {}, def.kind === "module" ? def.name : def.qualname),
      h("p", { className: "where" }, `${def.kind === "module" ? "File" : def.kind[0].toUpperCase() + def.kind.slice(1)} · ${def.file}${def.kind === "module" ? "" : `:${def.startLine}`}`)),
    callers,
    linkList("Calls", "out", view.callees(id), view, select, "Calls nothing else in this project."),
  );
  if (missed.size) {
    root.append(h("section", {},
      h("h3", {}, "Couldn’t trace ", h("span", { className: "count" }, String(missed.size))),
      h("p", { className: "note" }, "These go through a variable, or several methods share the name."),
      h("ul", { className: "missed" }, ...[...missed].map(([name, line]) => h("li", {}, h("code", {}, `${name}()`), ` line ${line}`)))));
  }
  root.append(sourceView(def, view));
  root.scrollTop = 0;
}

export function renderSummary(root: HTMLElement, view: ProjectView) {
  const files = view.files();
  const ranked = [...view.graph.defs.values()]
    .filter((d) => d.kind !== "module" && view.shows(d))
    .map((def) => ({ def, n: view.callers(def.id).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.def.id.localeCompare(b.def.id))
    .slice(0, 12);
  return (select: Select) => {
    const top = h("section", { className: "links in" }, h("h3", {}, "Most called"));
    for (const { def, n } of ranked) {
      top.append(h("button", { className: "row", type: "button", title: def.file, onclick: () => select(def.id) },
        h("span", { className: "name" }, def.qualname), h("span", { className: "where" }, `${basename(def.file)} · ${plural(n, "caller")}`)));
    }
    if (!ranked.length) top.append(h("p", { className: "note" }, "No calls between functions were found."));
    root.replaceChildren(
      h("header", {}, h("h2", {}, "All files"), h("p", { className: "where" }, `${plural(files.length, "file")}. Pick one on the map, or start with a function below.`)),
      top,
    );
    const broken = view.graph.filesWithErrors;
    if (broken.length) {
      root.append(h("section", {}, h("h3", {}, "Partly read ", h("span", { className: "count" }, String(broken.length))),
        h("p", { className: "note" }, "These files use syntax the parser didn’t fully understand, so some links may be missing."),
        h("ul", { className: "missed" }, ...broken.slice(0, 50).map((f) => h("li", {}, h("code", {}, f))))));
    }
    root.scrollTop = 0;
  };
}
