import { expect, test } from "vitest";
import { droppedFolder, parseChange, parseRepo } from "../src/app/load";

test("tells pull requests and commits from repositories", () => {
  const pull = { repo: "o/r.js", kind: "pull", id: "12" };
  for (const text of ["https://github.com/o/r.js/pull/12", " github.com/o/r.js/pull/12/files#diff-1 ", "o/r.js#12"]) expect(parseChange(text)).toEqual(pull);
  expect(parseChange("https://github.com/o/r/commit/1a2b3c4d")).toEqual({ repo: "o/r", kind: "commit", id: "1a2b3c4d" });
  expect(parseChange("o/r@1a2b3c4")).toMatchObject({ kind: "commit" });
  for (const text of ["o/r", "https://github.com/o/r", "https://github.com/o/r/pull/new", "o/r@main", "diff --git a/x b/x"]) expect(parseChange(text)).toBeNull();
  expect(parseRepo("https://github.com/o/r/tree/main/src")).toBe("o/r");
  // In an address, `..` would lead to another part of GitHub.
  for (const text of ["../..", "o/..", "./r"]) expect(parseRepo(text)).toBeNull();
  expect(parseChange("../..#12")).toBeNull();
});

/** A folder as the browser hands it over: at most two entries per read. */
const folder = (name: string, inside: unknown[]) => ({
  name, isDirectory: true,
  createReader: () => {
    const rest = [...inside];
    return { readEntries: (done: (entries: unknown[]) => void) => done(rest.splice(0, 2)) };
  },
});
const file = (name: string, text: string) => ({ name, isDirectory: false, file: (done: (file: File) => void) => done(new File([text], name)) });

test("reads a dropped folder, without what it should skip", async () => {
  const root = folder("shop", [
    file("a.py", "a = 1"), file("logo.png", ""), file("b.py", "b = 1"),
    folder("lib", [file("c.ts", "let c = 1")]), folder("node_modules", [file("x.js", "")]),
  ]);
  const project = await droppedFolder(root as unknown as FileSystemEntry, () => {});
  expect(project).toEqual({ name: "shop", note: undefined, files: [{ path: "a.py", text: "a = 1" }, { path: "b.py", text: "b = 1" }, { path: "lib/c.ts", text: "let c = 1" }] });
  expect(await droppedFolder(null, () => {})).toBeNull();
});
