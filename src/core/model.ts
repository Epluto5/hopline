export type DefKind = "function" | "method" | "class" | "module";

/** Something that can call or be called: a function, method, class, or a file's top-level code. */
export interface Def {
  id: string;
  name: string;
  /** Name with its enclosing classes and functions, such as `Cart.total`. */
  qualname: string;
  kind: DefKind;
  file: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  cls?: ClassInfo;
  /**
   * What it returns, when that is all it can return: `const db = () => require("./db")`.
   * A function that it makes and returns counts as part of itself.
   */
  result?: Member;
  /** Runs when it is read, without parentheses. */
  isProperty?: boolean;
  /** For functions and methods. */
  facts?: Facts;
  /** The author's own description, from a docstring or comment. */
  doc?: string;
}

export interface Param {
  name: string;
  type?: string;
  /** The default value, as written. */
  fallback?: string;
  optional: boolean;
  /** Collects any number of extra values: `*args`, `**options`, `...rest`. */
  rest: boolean;
}

/** One statement of a function, in the terms that explanations need. */
export interface Step {
  kind: "check" | "choose" | "repeat" | "attempt" | "borrow" | "return" | "fail" | "yield" | "define" | "set" | "do";
  line: number;
  endLine: number;
  /** The names involved, such as what a loop goes through or which variables are set. */
  subject?: string[];
  /** For checks: the function can end here. */
  ends?: "return" | "error";
  whileLoop?: boolean;
  /** A `return` without a value. */
  empty?: boolean;
}

export interface Facts {
  doc?: string;
  params: Param[];
  /** Parameters and return type as written, on one line. */
  signature: string;
  returns?: string;
  returnsValue: boolean;
  isAsync: boolean;
  isGenerator: boolean;
  branches: number;
  loops: number;
  /** Cyclomatic complexity: the number of independent paths. */
  complexity: number;
  raises: string[];
  steps: Step[];
}

export interface ClassInfo {
  members: Map<string, Def>;
  /** Types of attributes set from inside the class, such as `self.db = Database()`. */
  attrTypes: Map<string, TypeRef>;
  bases: TypeRef[];
}

/** A dotted name, looked up from the scope where it was written. */
export interface TypeRef {
  path: string[];
  scope: Scope;
}

/** How a dotted name starts when its head is a whole module: `require("./db").save`. */
export const moduleName = (source: string) => `require(${source})`;

/** The function that a value comes from. */
export interface Origin extends TypeRef {
  /** The value is what the function returned, not something reached from there. */
  direct: boolean;
  /** The part that is taken from the result: `const { save } = makeStore()`. */
  part?: string;
  /** The function may return something it was given, even if it is a library's. */
  passesOn?: boolean;
}

export interface ImportRef {
  source: string;
  /** Name in the other module, "default", or "*" for the whole module. */
  imported: string;
}

/** What an object holds under a name: a function, the name of one that is defined elsewhere, or another object. */
export type Member = Def | TypeRef | { members: Map<string, Member> };

export type Binding =
  | { t: "def"; def: Def }
  | { t: "import"; ref: ImportRef }
  | { t: "self"; cls: Def }
  | { t: "object"; members: Map<string, Member> }
  /** Another name for something: `const save = api.save`. */
  | { t: "ref"; ref: TypeRef }
  /** `from` names the function whose result this is: `const router = express.Router()`. */
  | { t: "local"; type?: TypeRef; from?: Origin };

export interface Scope {
  kind: "module" | "function" | "class";
  parent: Scope | null;
  names: Map<string, Binding>;
  /** What `this` or `super` refers to here. `undefined` means "ask the parent scope". */
  thisClass?: Def | null;
}

export interface Call {
  from: Def;
  /** `a.b.c()` is ["a", "b", "c"]. A head we can't name, as in `f().x()`, is "?". */
  path: string[];
  /** For `Foo().bar()`, the type of the "?" head. */
  headType?: TypeRef;
  /** For `make().bar()`, the function that the head comes from. */
  headFrom?: Origin;
  scope: Scope;
  line: number;
  /** The function is not called here, but handed over to be called later: `button.onclick = save`. */
  handoff?: boolean;
}

export interface ParsedFile {
  path: string;
  module: Def;
  defs: Def[];
  calls: Call[];
  scope: Scope;
  /** Exported name to where it comes from, when that differs from the top-level name. */
  exports: Map<string, Binding | { t: "alias"; name: string }>;
  starExports: string[];
  /** Every module this file loads, as written. */
  imports: Set<string>;
  hasSyntaxErrors: boolean;
}

export interface Edge {
  from: string;
  to: string;
  /** False when the link rests only on a method name that is unique in the project. */
  certain: boolean;
  /** True when the caller only hands the function over, as a callback, and never calls it itself. */
  handoff: boolean;
  lines: number[];
}

export interface CodeGraph {
  defs: Map<string, Def>;
  edges: Edge[];
  out: Map<string, Edge[]>;
  in: Map<string, Edge[]>;
  /** Calls that look like project code but could not be linked, by caller. */
  unplaced: Map<string, { name: string; line: number }[]>;
  files: string[];
  /** Files that a package names as its way in. */
  mains: string[];
  /** The project files that each file loads. */
  imports: Map<string, string[]>;
  filesWithErrors: string[];
}
