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
  /** What it returns otherwise, going by its written type or its code. */
  returns?: Flow;
  /** The written types of its parameters. */
  takes?: (TypeRef | undefined)[];
  /** Runs when it is read, without parentheses. */
  isProperty?: boolean;
  /** For functions and methods. */
  facts?: Facts;
  /** Where its own code reaches out of the program: files, the internet, and so on. */
  touches?: Touch[];
  /** The author's own description, from a docstring or comment. */
  doc?: string;
}

/** The ways in which code reaches out of the program. */
export type TouchKind = "network" | "files" | "database" | "storage" | "page" | "programs" | "person" | "settings" | "output" | "time" | "chance";

export interface Touch {
  kind: TouchKind;
  /** What is used for it, such as `requests.get`. */
  via: string;
  line: number;
}

/** One question that an `if` asks: `of` is a name in the code, and `than` a name or a value. */
export interface Test {
  of: string;
  is: "set" | "unset" | "empty" | "filled" | "same" | "different" | "more" | "less" | "atMost" | "atLeast" | "in" | "notIn" | "a" | "notA" | "yes" | "no";
  than?: string;
  /** `than` is a value as written, not a name. */
  literal?: boolean;
}

export interface Condition {
  tests: Test[];
  /** One of the tests is enough. */
  any: boolean;
  /** Something else is asked too, which isn't in the list. */
  more?: boolean;
}

/** What a function gives back, when all its `return`s agree. */
export interface Result {
  kind: "answer" | "text" | "number" | "list" | "record" | "several" | "view" | "function" | "new" | "named";
  names?: string[];
  /** Sometimes it gives back nothing. */
  maybe?: boolean;
}

export interface Param {
  name: string;
  /** What is taken out of it right away: `{ name, price }`. */
  parts?: string[];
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
  /** For checks: it always ends here when the answer is yes. */
  surely?: boolean;
  /** For checks: what is asked, in terms that can be put in words, and as written. */
  asks?: Condition;
  test?: string;
  /** For checks: something else happens when the answer is no. */
  otherwise?: boolean;
  /** For errors: the message, if it is written right there. */
  message?: string;
  /** For `return`: what it gives back here. */
  gives?: Result;
  /** Variables get a plain starting value, such as 0 or an empty list. */
  plain?: boolean;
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
  gives?: Result;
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
  /** What is stored in its attributes, such as `self.db = Database()`. */
  attrs: Map<string, Flow>;
  bases: TypeRef[];
}

/** A written type: a dotted name, looked up from the scope where it was written. */
export interface TypeRef {
  path: string[];
  scope: Scope;
  /** `User` in `list[User]`. */
  args?: TypeRef[];
  /** For `A | B`, which has no name of its own. */
  options?: TypeRef[];
  /** For a function type, whose path is `=>`. */
  takes?: TypeRef[];
  gives?: TypeRef;
}

/** How a dotted name starts when its head is a whole module: `require("./db").save`. */
export const moduleName = (source: string) => `require(${source})`;

/** Where a value comes from, to be followed once all files are read. */
export type Flow =
  | { f: "name"; path: string[]; scope: Scope }
  /** Something of this type. */
  | { f: "type"; type: TypeRef }
  /** `loose` means that the result may be ours, even if the function is a library's. */
  | { f: "call"; fn: Flow; loose?: boolean }
  | { f: "member"; of: Flow; name: string }
  /** What a loop gets, or `list[0]` and `map[key]`. */
  | { f: "each"; of: Flow; at?: "key" | "value" | number }
  | { f: "list" | "map" | "either"; of: Flow[] }
  /** What a function hands to the callback that it is given: `users.map((user) => ...)`. */
  | { f: "given"; fn: Flow; arg: number; at: number }
  /** Something with these members, as an interface or a type says. */
  | { f: "shape"; members: Map<string, Member> }
  | { f: "library" };

export interface ImportRef {
  source: string;
  /** Name in the other module, "default", or "*" for the whole module. */
  imported: string;
}

/** What an object holds under a name: a function, the name of one that is defined elsewhere, or another object. */
export type Member = Def | Flow | { members: Map<string, Member> };

export type Binding =
  | { t: "def"; def: Def }
  | { t: "import"; ref: ImportRef }
  | { t: "self"; cls: Def }
  | { t: "object"; members: Map<string, Member> }
  /** Another name for something: `const save = api.save`. */
  | { t: "ref"; ref: TypeRef }
  | { t: "local"; flow?: Flow };

export interface Scope {
  kind: "module" | "function" | "class";
  parent: Scope | null;
  names: Map<string, Binding>;
  /** A part of a function where some names have a more exact type. Names that are set there belong to the scope around it. */
  isNarrow?: boolean;
  /** What `this` or `super` refers to here. `undefined` means "ask the parent scope". */
  thisClass?: Def | null;
  /** What `this` holds in a method of a plain object: `app.start = function () { this.stop() }`. */
  thisObject?: Map<string, Member>;
}

export interface Call {
  from: Def;
  /** `a.b.c()` is ["a", "b", "c"]. A head that isn't a name, as in `f().x()`, is "?". */
  path: string[];
  /** Says what is called when the path can't. */
  flow?: Flow;
  scope: Scope;
  line: number;
  /** The function is not called here, but handed over to be called later: `button.onclick = save`. */
  handoff?: boolean;
  /** A value is only read here. That runs code when it is a property. */
  read?: boolean;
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
  /** The functions and files that start when someone runs the project as a command. */
  commands: string[];
  /** The project files that each file loads. */
  imports: Map<string, string[]>;
  filesWithErrors: string[];
}
