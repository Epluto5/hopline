/** Reads diffs, and works out which functions a change adds, removes or edits. */

import { languageFor } from "./languages";
import type { Def, DefKind, ParsedFile } from "./model";

export interface Hunk {
  oldStart: number;
  newStart: number;
  /** As in the diff: each starts with a space, `+` or `-`. */
  lines: string[];
}

export interface FilePatch {
  /** The path after the change. For a deleted file, the path before it. */
  path: string;
  /** The path before the change, if that was another one. */
  from?: string;
  how: "added" | "deleted" | "edited";
  hunks: Hunk[];
  /** The diff leaves out what changed, for instance because the file is too large. */
  isPartial?: boolean;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Reads the `@@` parts of one file's diff. */
export function readHunks(lines: string[]): Hunk[] {
  const hunks: Hunk[] = [];
  let [oldLeft, newLeft] = [0, 0];
  for (const line of lines) {
    const start = line.match(HUNK);
    if (start) {
      hunks.push({ oldStart: Number(start[1]), newStart: Number(start[3]), lines: [] });
      [oldLeft, newLeft] = [Number(start[2] ?? 1), Number(start[4] ?? 1)];
    } else if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0] ?? " ";
      if (mark === "\\") continue; // "No newline at end of file"
      if (mark !== "+") oldLeft--;
      if (mark !== "-") newLeft--;
      // Editors like to strip the single space of an empty line.
      hunks[hunks.length - 1].lines.push(line || " ");
    }
  }
  return hunks;
}

const unquote = (path: string) => (path.startsWith('"') ? path.slice(1, -1).replace(/\\(.)/g, "$1") : path.replace(/\t.*$/, ""));
/** `a/src/x.py` is `src/x.py`, and `/dev/null` is no file at all. */
const cleanPath = (path: string) => (unquote(path) === "/dev/null" ? null : unquote(path).replace(/^[abciwo]\//, ""));

/** Reads the output of `git diff`, `git show`, `git format-patch` or `diff -u`. */
export function readDiff(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const patches: FilePatch[] = [];
  // Within a hunk, a removed line `-- x` looks like the start of a file. Counting lines tells them apart.
  for (let i = 0; i < lines.length;) {
    const isGit = lines[i].startsWith("diff --git ");
    if (!isGit && !(lines[i].startsWith("--- ") && lines[i + 1]?.startsWith("+++ "))) {
      i++;
      continue;
    }
    let from: string | null = null;
    let to: string | null = null;
    let [isNew, isGone, isBinary] = [false, false, false];
    if (isGit) {
      const same = lines[i].match(/^diff --git "?a\/(.+?)"? "?b\/\1"?$/);
      if (same) from = to = same[1];
      i++;
    }
    for (; i < lines.length && !lines[i].startsWith("@@") && !lines[i].startsWith("diff --git "); i++) {
      const line = lines[i];
      if (line.startsWith("new file")) isNew = true;
      else if (line.startsWith("deleted file")) isGone = true;
      else if (line.startsWith("rename from ") || line.startsWith("copy from ")) from = unquote(line.replace(/^\w+ from /, ""));
      else if (line.startsWith("rename to ") || line.startsWith("copy to ")) to = unquote(line.replace(/^\w+ to /, ""));
      else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) isBinary = true;
      else if (line.startsWith("--- ")) {
        from = cleanPath(line.slice(4));
        isNew ||= from === null;
      } else if (line.startsWith("+++ ")) {
        to = cleanPath(line.slice(4));
        isGone ||= to === null;
        i++;
        break;
      }
    }
    const start = i;
    let [oldLeft, newLeft] = [0, 0];
    for (; i < lines.length; i++) {
      const hunk = lines[i].match(HUNK);
      if (hunk) [oldLeft, newLeft] = [Number(hunk[2] ?? 1), Number(hunk[4] ?? 1)];
      else if (lines[i].startsWith("\\")) continue;
      else if (oldLeft <= 0 && newLeft <= 0) break;
      else {
        if (!lines[i].startsWith("+")) oldLeft--;
        if (!lines[i].startsWith("-")) newLeft--;
      }
    }
    const path = isGone ? from : to;
    if (!path) continue;
    patches.push({
      path, how: isGone ? "deleted" : isNew ? "added" : "edited", hunks: readHunks(lines.slice(start, i)),
      ...(from && from !== path && !isNew && { from }), ...(isBinary && { isPartial: true }),
    });
  }
  return patches;
}

/** Runs a patch over a file, backwards to get the text from before. Null when the file doesn't fit the patch. */
export function applyPatch(text: string, { hunks }: FilePatch, direction: "forward" | "back"): string | null {
  const isBack = direction === "back";
  const [drop, add] = isBack ? ["+", "-"] : ["-", "+"];
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const result: string[] = [];
  let at = 0;
  for (const hunk of hunks) {
    const wanted = hunk.lines.filter((l) => l[0] !== add).map((l) => l.slice(1));
    const fresh = hunk.lines.filter((l) => l[0] !== drop).map((l) => l.slice(1));
    const start = isBack ? hunk.newStart : hunk.oldStart;
    // With nothing to match, the number is the line before the gap.
    const from = wanted.length ? start - 1 : start;
    if (from < at || wanted.some((l, i) => lines[from + i]?.trimEnd() !== l.trimEnd())) return null;
    result.push(...lines.slice(at, from), ...fresh);
    at = from + wanted.length;
  }
  return [...result, ...lines.slice(at)].join(eol);
}

export interface TextFile {
  path: string;
  text: string;
}

export interface Versions {
  /** The project after the change. */
  files: TextFile[];
  /** What each changed file was before, by its path after the change. */
  before: Map<string, TextFile>;
  /** Files that the change deletes. */
  deleted: TextFile[];
  /** Files in the change that are new. */
  added: string[];
  /** Changed files that couldn't be compared. */
  unknown: string[];
}

/** Lines a patch up with a project, which can hold the code from after the change or from before it. */
export function matchVersions(files: TextFile[], patches: FilePatch[]): Versions {
  const known = new Map(files.map((f) => [f.path, f]));
  // The diff's paths start at the top of the repository, but the open folder may be further down.
  const strip = (path: string, n: number) => path.split("/").slice(n).join("/");
  const fits = (n: number) => patches.filter((p) => known.has(strip(p.path, n)) || (p.from && known.has(strip(p.from, n)))).length;
  const depth = [0, 1, 2, 3, 4].reduce((best, n) => (fits(n) > fits(best) ? n : best), 0);
  const moved = patches.map((p) => ({ ...p, path: strip(p.path, depth), ...(p.from && { from: strip(p.from, depth) }) })).filter((p) => p.path);

  const isAfter = (p: FilePatch) => !!known.get(p.path) && applyPatch(known.get(p.path)!.text, p, "back") !== null;
  const isBefore = (p: FilePatch) => !!known.get(p.from ?? p.path) && applyPatch(known.get(p.from ?? p.path)!.text, p, "forward") !== null;
  const edited = moved.filter((p) => p.how === "edited" && p.hunks.length);
  // Take the project as the older version only if the patch clearly runs that way.
  const isOld = edited.filter(isBefore).length > edited.filter(isAfter).length
    || (!edited.length && moved.some((p) => p.how === "deleted" ? known.has(p.path) : p.how === "added" && !known.has(p.path)) && !moved.some((p) => p.how === "added" && known.has(p.path)));

  const result: Versions = { files, before: new Map(), deleted: [], added: [], unknown: [] };
  const after = new Map(known);
  for (const patch of moved) {
    const { path, from = path, how } = patch;
    if (!languageFor(path)) continue;
    if (patch.isPartial) {
      result.unknown.push(path);
    } else if (how === "added") {
      if (isOld) after.set(path, { path, text: applyPatch("", patch, "forward") ?? "" });
      if (after.has(path)) result.added.push(path);
    } else if (how === "deleted") {
      result.deleted.push({ path, text: (isOld ? known.get(path)?.text : undefined) ?? applyPatch("", patch, "back") ?? "" });
      after.delete(path);
    } else {
      const now = known.get(isOld ? from : path);
      const other = now && applyPatch(now.text, patch, isOld ? "forward" : "back");
      if (!now) continue; // Not code, or outside the open folder.
      if (other == null) {
        result.unknown.push(path);
        continue;
      }
      result.before.set(path, { path: from, text: isOld ? now.text : other });
      if (isOld) {
        after.delete(from);
        after.set(path, { path, text: other });
      }
    }
  }
  result.files = [...after.values()];
  return result;
}

export interface Change {
  how: "new" | "changed" | "removed" | "moved" | "renamed";
  /** The function in the project as it is now. Removed ones have none. */
  id?: string;
  name: string;
  qualname: string;
  kind: DefKind;
  /** Where it is now, or was before it was removed. */
  file: string;
  /** Its code before the change. */
  before?: string;
  /** For what was moved or renamed: what it was called, or where it was. */
  was?: string;
  /** Part of a class or function that is new or removed as a whole. */
  isPart?: boolean;
}

/** Takes off the indentation that all lines share, so that code in a class compares and shows well. */
export function dedent(lines: string[]): string {
  const indent = lines.reduce((least, l) => (l.trim() ? Math.min(least, l.search(/\S/)) : least), Infinity);
  return lines.map((l) => l.slice(indent === Infinity ? 0 : indent)).join("\n");
}

const textOf = (def: Def, lines: string[]) => dedent(lines.slice(def.startLine - 1, def.endLine));

/** The code of a definition, without the functions and classes inside it, which count for themselves. */
function ownText(def: Def, inner: Def[], lines: string[]): string {
  const skipped = new Set<number>();
  for (const d of inner) {
    if (d === def || d.kind === "module" || d.startLine < def.startLine || d.endLine > def.endLine) continue;
    // Two functions can share a line, as in `const f = () => () => 1`.
    if (d.startLine === def.startLine && d.endLine === def.endLine) continue;
    for (let n = d.startLine; n <= d.endLine; n++) if (n !== def.startLine) skipped.add(n);
  }
  const own: string[] = [];
  for (let n = def.startLine; n <= def.endLine; n++) if (!skipped.has(n) && lines[n - 1]?.trim()) own.push(lines[n - 1].trimEnd());
  return dedent(own);
}

interface Piece {
  def: Def;
  key: string;
  own: string;
  text: string;
}

function piecesOf(parsed: ParsedFile | null, text: string): Piece[] {
  const lines = text.split(/\r?\n/);
  const seen = new Map<string, number>();
  return (parsed?.defs ?? []).map((def) => {
    // Overloads share a name, so the second one is `name 2`.
    const n = (seen.get(def.qualname) ?? 0) + 1;
    seen.set(def.qualname, n);
    return { def, key: def.kind === "module" ? "" : `${def.qualname} ${n}`, own: ownText(def, parsed!.defs, lines), text: def.kind === "module" ? text : textOf(def, lines) };
  });
}

/** Lists the functions, classes and files' own code that differ between two versions. */
export async function compare({ files, before, deleted, added }: Versions, parse: (file: TextFile) => Promise<ParsedFile | null>): Promise<Change[]> {
  const now = new Map(files.map((f) => [f.path, f]));
  const changes: Change[] = [];
  const gone: (Piece & { file: string })[] = [];
  const fresh: { piece: Piece; change: Change }[] = [];
  const toChange = (def: Def, how: Change["how"]): Change => ({ how, id: def.id, name: def.name, qualname: def.qualname, kind: def.kind, file: def.file });

  for (const path of [...before.keys(), ...added]) {
    const file = now.get(path);
    if (!file) continue;
    const old = before.get(path);
    const pieces = piecesOf(await parse(file), file.text);
    const olds = new Map((old ? piecesOf(await parse(old), old.text) : []).map((p) => [p.key, p]));
    for (const piece of pieces) {
      const past = olds.get(piece.key);
      olds.delete(piece.key);
      if (past && past.own === piece.own) continue;
      if (piece.def.kind === "module") {
        // A new file is its functions. Its own code only counts if there is any.
        if (past || pieces.length === 1) changes.push({ ...toChange(piece.def, past ? "changed" : "new"), ...(past && { before: past.text }) });
        continue;
      }
      const change: Change = { ...toChange(piece.def, past ? "changed" : "new"), ...(past && { before: past.text }) };
      changes.push(change);
      if (!past) fresh.push({ piece, change });
    }
    for (const past of olds.values()) if (past.def.kind !== "module") gone.push({ ...past, file: path });
  }
  for (const file of deleted) {
    for (const past of piecesOf(await parse(file), file.text)) if (past.def.kind !== "module") gone.push({ ...past, file: file.path });
  }

  // The same code in another place was moved, and under another name it was renamed.
  const plain = (p: Piece) => p.text.replace(new RegExp(`\\b${p.def.name.replace(/[^\w]/g, "\\$&")}\\b`, "g"), "\0").replace(/\s+/g, " ");
  for (const past of gone) {
    const twin = plain(past).length > 30 ? fresh.find(({ piece, change }) => change.how === "new" && piece.def.kind === past.def.kind && plain(piece) === plain(past)) : undefined;
    if (twin) {
      const isRenamed = twin.piece.def.name !== past.def.name;
      Object.assign(twin.change, { how: isRenamed ? "renamed" : "moved", was: isRenamed ? past.def.qualname : past.file === twin.change.file ? past.def.qualname : past.file });
    } else {
      const { name, qualname, kind } = past.def;
      changes.push({ how: "removed", name, qualname, kind, file: past.file, before: past.text });
    }
  }
  // A new class comes with all its methods, so only the class itself is news.
  const whole = new Set(changes.filter((c) => c.how === "new" || c.how === "removed").map((c) => `${c.how} ${c.file} ${c.qualname}`));
  for (const change of changes) {
    const outer = change.qualname.split(".").slice(0, -1);
    if (outer.some((_, i) => whole.has(`${change.how} ${change.file} ${outer.slice(0, i + 1).join(".")}`))) change.isPart = true;
  }
  return changes;
}

export interface DiffLine {
  how: "same" | "new" | "gone";
  text: string;
}

/** Above this many lines on both sides, showing one block after the other is quicker and as clear. */
const MAX_CELLS = 4_000_000;

/** Lines up two texts, line by line. */
export function diffLines(before: string, after: string): DiffLine[] {
  const [a, b] = [before.split(/\r?\n/), after.split(/\r?\n/)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [x, y] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  const line = (how: DiffLine["how"]) => (text: string): DiffLine => ({ how, text });
  const middle: DiffLine[] = [];
  if (x.length * y.length > MAX_CELLS) middle.push(...x.map(line("gone")), ...y.map(line("new")));
  else {
    // `common[i][j]` is how many lines the rest of both sides can share.
    const common = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) common[i][j] = x[i] === y[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
    let [i, j] = [0, 0];
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push(line("same")(x[i]));
        i++;
        j++;
      } else if (i < x.length && (j === y.length || common[i + 1][j] >= common[i][j + 1])) middle.push(line("gone")(x[i++]));
      else middle.push(line("new")(y[j++]));
    }
  }
  return [...a.slice(0, start).map(line("same")), ...middle, ...a.slice(a.length - end).map(line("same"))];
}
