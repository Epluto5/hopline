import { expect, test } from "vitest";
import { applyPatch, compare, diffLines, matchVersions, readDiff, type TextFile } from "../src/core/diff";
import { analyzer } from "./helpers";

const OLD = `import os

def keep():
    return 1

def edit(a):
    x = a
    return x

def drop():
    return "a function that is long enough"

class Box:
    def open(self):
        return 1
`;
const NEW = `import os

def keep():
    return 1

def edit(a):
    x = a + 1
    return x

class Box:
    def open(self):
        return 1

    def close(self):
        return 2
`;
const DIFF = `diff --git a/pkg/a.py b/pkg/a.py
index 1..2 100644
--- a/pkg/a.py
+++ b/pkg/a.py
@@ -4,12 +4,12 @@ def keep():
     return 1

 def edit(a):
-    x = a
+    x = a + 1
     return x

-def drop():
-    return "a function that is long enough"
-
 class Box:
     def open(self):
         return 1
+
+    def close(self):
+        return 2
diff --git a/pkg/b.py b/pkg/b.py
new file mode 100644
--- /dev/null
+++ b/pkg/b.py
@@ -0,0 +1,4 @@
+def taken():
+    return "a function that is long enough"
+class Fresh:
+    def go(self): pass
diff --git a/pkg/old.py b/pkg/old.py
deleted file mode 100644
--- a/pkg/old.py
+++ /dev/null
@@ -1 +0,0 @@
-def bye(): pass
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`;
const B = `def taken():
    return "a function that is long enough"
class Fresh:
    def go(self): pass
`;

const changesOf = async (files: TextFile[]) => {
  const versions = matchVersions(files, readDiff(DIFF));
  const changes = await compare(versions, (f) => analyzer.parse(f));
  return changes.map((c) => `${c.how} ${c.file} ${c.qualname}${c.was ? ` (${c.was})` : ""}${c.isPart ? " part" : ""}`).sort();
};

test("reads a diff with changed, new, deleted and binary files", () => {
  expect(readDiff(DIFF).map((p) => `${p.how} ${p.path} ${p.hunks.length}${p.isPartial ? " partial" : ""}`)).toEqual([
    "edited pkg/a.py 1", "added pkg/b.py 1", "deleted pkg/old.py 1", "edited logo.png 0 partial",
  ]);
  const removedDashes = "--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1,1 @@\n--- a comment\n select\n";
  expect(readDiff(removedDashes)).toMatchObject([{ path: "x.sql", hunks: [{ lines: ["--- a comment", " select"] }] }]);
});

test("runs a patch in both directions, and refuses a file that it doesn't fit", () => {
  const [patch] = readDiff(DIFF);
  expect(applyPatch(NEW, patch, "back")).toBe(OLD);
  expect(applyPatch(OLD, patch, "forward")).toBe(NEW);
  expect(applyPatch(OLD.replaceAll("\n", "\r\n"), patch, "forward")).toBe(NEW.replaceAll("\n", "\r\n"));
  expect(applyPatch("something else", patch, "back")).toBeNull();
});

test("finds the functions that changed, whether the project is the new version or the old one", async () => {
  const expected = [
    "changed pkg/a.py edit", "new pkg/a.py Box.close", "new pkg/b.py Fresh", "new pkg/b.py Fresh.go part",
    "removed pkg/old.py bye", "renamed pkg/b.py taken (drop)",
  ];
  expect(await changesOf([{ path: "pkg/a.py", text: NEW }, { path: "pkg/b.py", text: B }])).toEqual(expected);
  expect(await changesOf([{ path: "pkg/a.py", text: OLD }, { path: "pkg/old.py", text: "def bye(): pass\n" }])).toEqual(expected);
});

test("matches a diff to a folder further down in the repository", () => {
  const { before, unknown } = matchVersions([{ path: "a.py", text: NEW }], readDiff(DIFF));
  expect(before.get("a.py")?.text).toBe(OLD);
  expect(unknown).toEqual([]);
});

test("lines up two versions line by line", () => {
  expect(diffLines("a\nb\nc", "a\nx\nc\nd").map((l) => `${l.how[0]}${l.text}`)).toEqual(["sa", "gb", "nx", "sc", "nd"]);
});
