import type { SourceFile } from "./analyze";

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

/** JSON with comments and trailing commas, as `tsconfig.json` allows. */
function readJson(text: string): Record<string, unknown> {
  const strip = (from: string, junk: string) => from.replace(new RegExp(`("(?:\\\\.|[^"\\\\])*")|${junk}`, "g"), "$1");
  try {
    const value: unknown = JSON.parse(strip(strip(text, "//.*|/\\*[^]*?\\*/"), ",(?=\\s*[}\\]])"));
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {}; // A broken config only means fewer links.
  }
}

/** Every path in a `package.json` "exports" value, whatever its conditions. */
const targetsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(targetsIn) : [];

/** A name with at most one `*`, and the paths it stands for. */
interface Shortcut {
  before: string;
  after: string;
  targets: string[];
}

function shortcuts(entries: Record<string, unknown>): Shortcut[] {
  return Object.entries(entries)
    .map(([pattern, value]) => {
      const [before, after] = pattern.split("*");
      // Without a `*`, `after` is missing and the whole name has to match.
      return { before, after: after ?? "=", targets: targetsIn(value) };
    })
    .sort((a, b) => b.before.length - a.before.length);
}

function expand(list: Shortcut[], name: string): string[] {
  return list.flatMap(({ before, after, targets }) => {
    if (after === "=") return name === before ? targets : [];
    if (name.length < before.length + after.length || !name.startsWith(before) || !name.endsWith(after)) return [];
    const middle = name.slice(before.length, name.length - after.length);
    return targets.map((t) => t.replaceAll("*", middle));
  });
}

interface Package {
  name: string;
  dir: string;
  exports: Shortcut[];
  /** `"imports"`: names that start with `#`, for use inside the package. */
  imports: Shortcut[];
  main: string[];
  bin: string[];
}

/** A function that a Python project offers as a command: `flask = "flask.cli:main"`. */
interface Command {
  /** The settings file that says so. */
  from: string;
  module: string;
  name: string;
}

/** Finds the commands in `pyproject.toml`, `setup.cfg` or `setup.py`. All three write them as `name = module:function`. */
function commandsIn(path: string, text: string): Command[] {
  const start = text.search(path.endsWith(".toml") ? /^\[(project|tool\.poetry)\.(gui-)?scripts\]/m : /\b(console|gui)_scripts\b/);
  if (start < 0) return [];
  const rest = text.slice(start);
  // The list ends where the next section starts.
  const end = path.endsWith(".py") ? rest.search(/\]/) : rest.slice(1).search(/^\[/m) + 1;
  return [...rest.slice(0, end > 0 ? end : undefined).matchAll(/=\s*["']?([A-Za-z_][\w.]*):([A-Za-z_][\w.]*)/g)].map(([, module, name]) => ({ from: path, module, name }));
}

interface PathConfig {
  dir: string;
  baseUrl: string | null;
  paths: Shortcut[];
}

/** Folders that hold compiled copies of the source. */
const OUTPUT_DIR = /^(dist|build|lib|out|output|esm|cjs|es|umd|module|types)\//;

/** Turns an import written in one file into the project file it points to. */
export class ModuleFinder {
  private readonly files: Set<string>;
  private readonly bySuffix = new Map<string, string[]>();

  private readonly packages: Package[] = [];
  private readonly configs: PathConfig[] = [];
  private readonly scripts: Command[] = [];

  constructor(paths: Iterable<string>, configs: SourceFile[] = []) {
    this.files = new Set(paths);
    for (const { path, text } of configs) {
      if (path.endsWith(".json")) this.addConfig(dirname(path), path, readJson(text));
      else this.scripts.push(...commandsIn(path, text));
    }
    // Closest to the file first, then the longest name.
    this.packages.sort((a, b) => b.name.length - a.name.length);
    this.configs.sort((a, b) => b.dir.length - a.dir.length);
    for (const path of this.files) {
      if (!path.endsWith(".py")) continue;
      const name = path.slice(path.lastIndexOf("/") + 1);
      const key = name === "__init__.py" ? dirname(path).split("/").pop()! : name.slice(0, -3);
      this.bySuffix.set(key, [...(this.bySuffix.get(key) ?? []), path]);
    }
  }

  private addConfig(dir: string, path: string, json: Record<string, unknown>) {
    if (!path.endsWith("package.json")) {
      const { baseUrl, paths } = (json.compilerOptions ?? {}) as { baseUrl?: unknown; paths?: Record<string, unknown> };
      if (typeof baseUrl !== "string" && !paths) return;
      this.configs.push({
        dir, baseUrl: typeof baseUrl === "string" ? normalize(join(dir, baseUrl)) : null, paths: shortcuts(paths ?? {}),
      });
      return;
    }
    const { name, exports, imports } = json;
    if (typeof name !== "string") return;
    // `"exports": "./index.js"` and `{ "import": ... }` are short for `{ ".": ... }`.
    const isMap = !!exports && typeof exports === "object" && Object.keys(exports).some((k) => k.startsWith("."));
    this.packages.push({
      name, dir,
      exports: shortcuts(isMap ? exports as Record<string, unknown> : { ".": exports }),
      imports: shortcuts((imports ?? {}) as Record<string, unknown>),
      main: [json.source, json.module, json.main, json.types].filter((v) => typeof v === "string"),
      bin: targetsIn(json.bin),
    });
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
    const within = (dir: string) => !dir || from.startsWith(`${dir}/`);

    for (const { dir, baseUrl, paths } of this.configs) {
      if (!within(dir)) continue;
      const options = expand(paths, source).map((t) => join(baseUrl ?? dir, t));
      if (baseUrl !== null) options.push(join(baseUrl, source));
      const hit = this.firstOf(options);
      if (hit) return hit;
    }
    if (source.startsWith("#")) {
      const own = this.packages.filter((p) => within(p.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
      return own ? this.inPackage(own, expand(own.imports, source)) : null;
    }
    const pack = this.packages.find((p) => source === p.name || source.startsWith(`${p.name}/`));
    if (pack) {
      const sub = source.slice(pack.name.length + 1);
      const options = expand(pack.exports, sub ? `./${sub}` : ".");
      return this.inPackage(pack, sub ? [...options, sub, `src/${sub}`] : [...options, ...pack.main, "src/index", "index"]);
    }

    const alias = source.match(/^[@~]\/(.+)$/);
    if (!alias) return null;
    // Without a config, `@/x` usually means `src/x` in the nearest enclosing project.
    for (let dir = dirname(from); ; dir = dirname(dir)) {
      const hit = this.firstOf([join(dir, `src/${alias[1]}`), join(dir, alias[1])]);
      if (hit || !dir) return hit;
    }
  }

  /** The files that packages in this project name as their way in. */
  mains(): string[] {
    return this.packages.map((p) => this.inPackage(p, [...expand(p.exports, "."), ...p.main])).filter((path) => path !== null);
  }

  /** What starts when someone uses this project from a terminal: a file, or a function in it. */
  commands(): { file: string; name?: string }[] {
    const found = [
      ...this.packages.map((p) => ({ file: this.inPackage(p, p.bin) })),
      ...this.scripts.map(({ from, module, name }) => ({ file: this.findPython(from, module), name })),
    ];
    return found.filter((c): c is { file: string; name?: string } => c.file !== null);
  }

  private firstOf(options: string[]): string | null {
    for (const option of options) {
      const hit = this.javaScriptAt(normalize(option));
      if (hit) return hit;
    }
    return null;
  }

  /** Packages point at compiled files, which are not part of the project. Look for the source they came from. */
  private inPackage({ dir }: Package, targets: string[]): string | null {
    return this.firstOf(targets.flatMap((target) => {
      let rest = normalize(target).replace(/\.d(\.[cm]?ts)$/, "$1");
      const options = [rest];
      while (OUTPUT_DIR.test(rest)) options.push(rest = rest.replace(OUTPUT_DIR, ""));
      if (!rest.startsWith("src/")) options.push(`src/${rest}`);
      return options.map((o) => join(dir, o));
    }));
  }

  private javaScriptAt(base: string): string | null {
    // TypeScript projects write `./x.js` for a file that is `x.ts` on disk.
    const bare = base.replace(/\.[cm]?[jt]sx?$/, "");
    const options = [
      base,
      ...JS_EXTENSIONS.map((e) => base + e),
      ...(bare !== base ? JS_EXTENSIONS.map((e) => bare + e) : []),
      ...JS_EXTENSIONS.map((e) => join(base, `index${e}`)),
    ];
    return options.find((p) => this.files.has(p)) ?? null;
  }
}
