const JS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

const join = (dir: string, rest: string) => (dir && rest ? `${dir}/${rest}` : dir || rest);

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

function sharedDepth(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  return i;
}

/** Turns an import written in one file into the project file it points to. */
export class ModuleFinder {
  private readonly files: Set<string>;
  private readonly bySuffix = new Map<string, string[]>();

  constructor(paths: Iterable<string>) {
    this.files = new Set(paths);
    for (const path of this.files) {
      if (!path.endsWith(".py")) continue;
      const name = path.slice(path.lastIndexOf("/") + 1);
      const key = name === "__init__.py" ? dirname(path).split("/").pop()! : name.slice(0, -3);
      this.bySuffix.set(key, [...(this.bySuffix.get(key) ?? []), path]);
    }
  }

  find(from: string, source: string): string | null {
    return from.endsWith(".py") ? this.findPython(from, source) : this.findJavaScript(from, source);
  }

  private pythonAt(base: string): string | null {
    return [`${base}.py`, join(base, "__init__.py")].find((p) => this.files.has(p)) ?? null;
  }

  private findPython(from: string, source: string): string | null {
    const dots = source.match(/^\.*/)![0].length;
    const rest = source.slice(dots).split(".").filter(Boolean).join("/");
    if (dots > 0) {
      let dir = dirname(from);
      for (let i = 1; i < dots; i++) dir = dirname(dir);
      return rest ? this.pythonAt(join(dir, rest)) : this.pythonAt(dir);
    }
    // The folder that imports start from is unknown (`src`, the repo root, ...), so match on the ending.
    let best: string | null = null;
    for (const path of this.bySuffix.get(rest.split("/").pop()!) ?? []) {
      const module = path.replace(/(\/__init__)?\.py$/, "");
      if (module !== rest && !module.endsWith(`/${rest}`)) continue;
      const root = module.slice(0, module.length - rest.length).replace(/\/$/, "");
      // `import json` must not match `pkg/json.py`: inside a package that would be `pkg.json`.
      if (root && this.files.has(`${root}/__init__.py`)) continue;
      if (path !== from && (!best || sharedDepth(path, from) > sharedDepth(best, from))) best = path;
    }
    return best;
  }

  private findJavaScript(from: string, source: string): string | null {
    if (source.startsWith(".")) return this.javaScriptAt(normalize(join(dirname(from), source)));
    const alias = source.match(/^[@~]\/(.+)$/);
    if (!alias) return null;
    // The usual meaning of `@/x`: `src/x` in the nearest enclosing project.
    for (let dir = dirname(from); ; dir = dirname(dir)) {
      const hit = this.javaScriptAt(join(dir, `src/${alias[1]}`)) ?? this.javaScriptAt(join(dir, alias[1]));
      if (hit || !dir) return hit;
    }
  }

  private javaScriptAt(base: string): string | null {
    // TypeScript projects write `./x.js` for a file that is `x.ts` on disk.
    const bare = base.replace(/\.([cm]?)jsx?$/, "");
    const options = [
      base,
      ...JS_EXTENSIONS.map((e) => base + e),
      ...(bare !== base ? JS_EXTENSIONS.map((e) => bare + e) : []),
      ...JS_EXTENSIONS.map((e) => join(base, `index${e}`)),
    ];
    return options.find((p) => this.files.has(p)) ?? null;
  }
}
