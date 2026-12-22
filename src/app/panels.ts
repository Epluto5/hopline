import { languageFor } from "../core/languages";
import type { Def, Edge } from "../core/model";
import { basename, h, plural } from "./dom";
import { highlight } from "./highlight";
import type { ProjectView } from "./state";

const MAX_RESULTS = 100;
const MAX_FILES = 1000;
const MAX_SOURCE_LINES = 600;

type Select = (id: string | null) => void;

const bullet = (view: ProjectView, file: string, size = "") => {
  const color = view.colorOf(file);
  return h("span", { className: `bullet ${size} line-${color} on-${color}`, ariaHidden: "true" }, view.badge(file));
};

const shownName = (def: Def) => (def.kind === "module" ? def.name : def.qualname);
/** The class or function that `def` is defined in. */
const container = (def: Def) => def.qualname.slice(0, -def.name.length - 1);

export function renderResults(root: HTMLElement, view: ProjectView, query: string, select: Select) {
  const results = view.search(query, MAX_RESULTS);
  root.replaceChildren(...results.map((def) =>
    h("button", { className: "result", type: "button", onclick: () => select(def.id) },
      bullet(view, def.file),
      h("span", { className: "name" }, shownName(def)),
      h("span", { className: "where" }, def.kind === "module" ? def.file : `${def.file}:${def.startLine}`))));
  if (!results.length) root.append(h("p", { className: "note" }, `Nothing matches “${query}”.`));
  if (results.length === MAX_RESULTS) root.append(h("p", { className: "note" }, "Showing the first 100. Type more to narrow it down."));
}

export function renderFiles(root: HTMLElement, view: ProjectView, selected: string | null, select: Select) {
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
      const group = h("details", { open: file === openFile, className: `line-${view.colorOf(file)}` },
        h("summary", { title: file }, bullet(view, file), h("span", { className: "name" }, basename(file))));
      const fill = () => {
        if (group.childElementCount > 1) return;
        group.append(h("div", { className: "stops" },
          item(view.graph.defs.get(file)!, "Top-level code", ""),
          ...view.defsIn(file).map((d) => item(d, d.name, container(d)))));
      };
      if (group.open) fill();
      group.addEventListener("toggle", fill);
      return group;
    }))));
  if (files.length > MAX_FILES) root.append(h("p", { className: "note" }, `Showing ${MAX_FILES} of ${files.length} files. Search to find the rest.`));
}

/** One stop on the strip map: a caller or a callee. */
function stop(view: ProjectView, edge: Edge, side: "in" | "out", select: Select) {
  const def = view.graph.defs.get(side === "in" ? edge.from : edge.to)!;
  // For callers, the useful place is where the call happens.
  const at = side === "in" ? edge.lines[0] : def.startLine;
  return h("button", {
    className: `stop line-${view.colorOf(def.file)}${edge.certain ? "" : " likely"}`, type: "button",
    title: `${def.file}:${at}`, onclick: () => select(def.id),
  },
    h("span", { className: "name" }, shownName(def)),
    h("span", { className: "where" }, `${basename(def.file)}:${at}`,
      !edge.certain && h("em", { title: "Linked by method name only: no other method in the project has this name." }, "likely")));
}

function sourceView(def: Def, view: ProjectView, select: Select): HTMLElement {
  const all = (view.texts.get(def.file) ?? "").split("\n").slice(def.startLine - 1, def.endLine);
  const language = languageFor(def.file) === "python" ? "python" : "javascript";
  const calls = new Map<number, Def[]>();
  for (const edge of view.callees(def.id)) {
    for (const n of edge.lines) calls.set(n, [...(calls.get(n) ?? []), view.graph.defs.get(edge.to)!]);
  }
  const pre = h("pre", { tabIndex: 0 });
  highlight(all.slice(0, MAX_SOURCE_LINES).join("\n"), language).forEach((tokens, i) => {
    const n = def.startLine + i;
    const targets = calls.get(n) ?? [];
    pre.append(h("span", { className: "code-line" }, h("span", { className: "n" }, String(n)), ...tokens.map((token, k) => {
      // In `const load = api.load()`, only the second `load` is the call.
      const isCall = /^\s*[(<]/.test(tokens[k + 1]?.text ?? "") || /[<@]$/.test(tokens[k - 1]?.text ?? "");
      const target = isCall ? targets.find((d) => d.name === token.text) : undefined;
      if (target) {
        return h("button", {
          type: "button", className: `call line-${view.colorOf(target.file)}`, title: `Go to ${target.qualname} in ${target.file}`,
          onclick: () => select(target.id),
        }, token.text);
      }
      return token.kind && token.kind !== "name" ? h("span", { className: token.kind }, token.text) : token.text;
    }), "\n"));
  });
  const section = h("section", { className: "source" }, h("h3", {}, "Source"), pre);
  if (all.length > MAX_SOURCE_LINES) section.append(h("p", { className: "note" }, `Showing the first ${MAX_SOURCE_LINES} of ${all.length} lines.`));
  return section;
}

function sign(title: string, detail: string, color = "", ...before: Node[]) {
  return h("header", { className: `sign ${color}` }, ...before, h("div", {}, h("h2", {}, title), h("p", {}, detail)));
}

export function renderDetails(root: HTMLElement, view: ProjectView, id: string, select: Select) {
  const def = view.graph.defs.get(id)!;
  const isFile = def.kind === "module";
  const callers = view.callers(id);
  const callees = view.callees(id);
  const hidden = view.hiddenCallers(id);
  const note = (text: string) => h("p", { className: "note" }, text);

  const missed = new Map<string, number>();
  for (const { name, line } of view.graph.unplaced.get(id) ?? []) if (!missed.has(name)) missed.set(name, line);

  root.replaceChildren(
    sign(shownName(def), isFile ? def.file : `${def.file}, line ${def.startLine}`,
      `line-${view.colorOf(def.file)} on-${view.colorOf(def.file)}`, bullet(view, def.file, "large")),
    h("section", { className: "strip" },
      h("h3", {}, callers.length ? `Called by ${callers.length}` : "Called by"),
      ...callers.map((e) => stop(view, e, "in", select)),
      !callers.length && note(isFile ? "Top-level code runs when the file loads." : "No callers found. It may be an entry point, a callback, or unused."),
      hidden > 0 && note(`${plural(hidden, "more caller")} in tests.`)),
    h("section", { className: "strip" },
      h("h3", {}, callees.length ? `Calls ${callees.length}` : "Calls"),
      ...callees.map((e) => stop(view, e, "out", select)),
      !callees.length && note("Nothing else in this project.")),
  );
  if (missed.size) {
    root.append(h("details", { className: "missed" },
      h("summary", {}, `Couldn’t trace ${plural(missed.size, "call")}`),
      note("These go through a variable, or several methods share the name."),
      h("ul", {}, ...[...missed].map(([name, line]) => h("li", {}, h("code", {}, `${name}()`), h("span", { className: "where" }, `line ${line}`))))));
  }
  root.append(sourceView(def, view, select));
  root.scrollTop = 0;
}

export function renderSummary(root: HTMLElement, view: ProjectView, name: string, select: Select) {
  const functions = [...view.graph.defs.values()].filter((d) => d.kind !== "module" && view.shows(d));
  const ranked = functions
    .map((def) => ({ def, n: view.callers(def.id).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.def.id.localeCompare(b.def.id))
    .slice(0, 12);
  const most = ranked[0]?.n ?? 1;
  root.replaceChildren(
    sign(name, `${plural(view.files().length, "file")}, ${plural(functions.length, "function")}`),
    h("section", { className: "busiest" }, h("h3", {}, "Busiest stations"),
      ...ranked.map(({ def, n }) => {
        const bar = h("i", { className: `line-${view.colorOf(def.file)}` });
        bar.style.width = `${(n / most) * 100}%`;
        return h("button", { type: "button", title: def.file, onclick: () => select(def.id) },
          h("span", { className: "name" }, def.qualname), h("span", { className: "where" }, plural(n, "caller")), h("span", { className: "bar" }, bar));
      }),
      !ranked.length && h("p", { className: "note" }, "No calls between functions were found.")),
  );
  const broken = view.graph.filesWithErrors;
  if (broken.length) {
    root.append(h("details", { className: "missed" }, h("summary", {}, `Partly read ${plural(broken.length, "file")}`),
      h("p", { className: "note" }, "These use syntax the parser didn’t fully understand, so some links may be missing."),
      h("ul", {}, ...broken.slice(0, 50).map((f) => h("li", {}, h("code", {}, f))))));
  }
  root.scrollTop = 0;
}
