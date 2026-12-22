/** Reads written types, such as `Optional[User]`, `Map<string, User>` or `{User[]} users` in a comment. */

import type { Scope, TypeRef } from "./model";

/** Wrappers that say something about a value, but not what it is. */
const WRAPPERS = /^(Optional|Final|ClassVar|Annotated|Required|NotRequired|ReadOnly|Awaitable|Promise|PromiseLike|Readonly|NonNullable|Partial|DeepReadonly|MaybePromise|Ref|MutableRefObject|RefObject)$/;
const NOTHING = /^(None|null|undefined|void)$/;

const TOKEN = /\s*(=>|\.\.\.|\[\]|[[\]<>(){},|&?:!*=]|"[^"]*"|'[^']*'|[\w$.-]+(?:\.[\w$]+)*)/y;

/** Turns a type into what the resolver can look up. Parts that it can't read are left out. */
export function readType(text: string, scope: Scope): TypeRef | undefined {
  if (text.length > 600) return undefined;
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  for (let at = 0; at < text.trimEnd().length; at = TOKEN.lastIndex) {
    const token = TOKEN.exec(text);
    if (!token) return undefined;
    tokens.push(token[1]);
  }
  let i = 0;
  const take = (token: string) => tokens[i] === token && ++i > 0;

  /** Types between two brackets. The opening one is already taken. */
  function listUntil(close: string): (TypeRef | undefined)[] {
    const items: (TypeRef | undefined)[] = [];
    while (i < tokens.length && !take(close)) {
      items.push(union());
      if (!take(",") && tokens[i] !== close) skipTo(close);
    }
    return items;
  }

  function skipTo(close: string) {
    for (let depth = 0; i < tokens.length; i++) {
      if (depth === 0 && (tokens[i] === close || tokens[i] === ",")) return;
      if (/^[[<({]$/.test(tokens[i])) depth++;
      else if (/^[\]>)}]$/.test(tokens[i])) depth--;
    }
  }

  function union(): TypeRef | undefined {
    take("|");
    const options: (TypeRef | undefined)[] = [];
    let nothing = false;
    do {
      if (NOTHING.test(tokens[i] ?? "")) {
        i++;
        nothing = true;
      } else options.push(single());
    } while (take("|") || take("&"));
    const known = options.filter((o) => o !== undefined);
    if (known.length < 2) return known[0];
    return nothing || known.length ? { path: [], scope, options: known } : undefined;
  }

  function single(): TypeRef | undefined {
    while (/^(\?|!|readonly|keyof|typeof|asserts|abstract|new)$/.test(tokens[i] ?? "")) i++;
    let type = plain();
    while (i < tokens.length) {
      if (take("[]")) type = { path: ["Array"], scope, args: [type ?? { path: ["?"], scope }] };
      else if (tokens[i] === "=" || tokens[i] === "?") i++;
      else break;
    }
    return type;
  }

  function plain(): TypeRef | undefined {
    const token = tokens[i++];
    if (token === undefined) return undefined;
    if (/^["']/.test(token)) return readType(token.slice(1, -1), scope);
    if (token === "{") {
      let depth = 1;
      for (; i < tokens.length && depth; i++) depth += tokens[i] === "{" ? 1 : tokens[i] === "}" ? -1 : 0;
      return undefined;
    }
    if (token === "[") return { path: ["tuple"], scope, args: listUntil("]").map((t) => t ?? { path: ["?"], scope }) };
    if (token === "(") return parenthesized();
    if (!/^[A-Za-z_$]/.test(token)) return undefined;
    const path = token.split(".").filter(Boolean);
    const args = take("<") ? listUntil(">") : take("[") ? listUntil("]") : null;
    if (tokens[i] === "is") {
      skipTo(")");
      return undefined;
    }
    const name = path[path.length - 1];
    if (!args) return { path, scope };
    if (WRAPPERS.test(name)) return args[0];
    if (name === "Coroutine") return args[2];
    if (name === "Union") return { path: [], scope, options: args.filter((a) => a !== undefined) };
    // `Callable[[Request, User], Response]`
    if (name === "Callable") return { path: ["=>"], scope, takes: args[0]?.path[0] === "tuple" ? args[0].args : [], gives: args[1] };
    return { path, scope, args: args.map((a) => a ?? { path: ["?"], scope }) };
  }

  /** `(User | null)`, or a function such as `(user: User, next?: () => void) => Reply`. */
  function parenthesized(): TypeRef | undefined {
    const from = i;
    let depth = 1;
    for (; i < tokens.length && depth; i++) depth += /^[([{<]$/.test(tokens[i]) ? 1 : /^[)\]}>]$/.test(tokens[i]) ? -1 : 0;
    const end = i;
    if (!take("=>")) {
      i = from;
      const inner = union();
      i = end;
      return inner;
    }
    i = from;
    const takes: (TypeRef | undefined)[] = [];
    while (i < end - 1) {
      take("...");
      const isNamed = /^[A-Za-z_$][\w$]*$/.test(tokens[i]) && (tokens[i + 1] === ":" || (tokens[i + 1] === "?" && tokens[i + 2] === ":"));
      const isThis = isNamed && tokens[i] === "this";
      if (isNamed) i += tokens[i + 1] === "?" ? 3 : 2;
      const type = union();
      if (!isThis) takes.push(type);
      if (tokens[i] !== ",") skipTo(")");
      if (i < end - 1) i++;
    }
    i = end + 1;
    return { path: ["=>"], scope, takes: takes.map((t) => t ?? { path: ["?"], scope }), gives: union() };
  }

  return union();
}

/** The types that a comment gives: `@param {User} user`, `@returns {Promise<User>}` and `@type {User[]}`. */
export function readDocTypes(comment: string, scope: Scope): { params: Map<string, TypeRef>; returns?: TypeRef; type?: TypeRef } {
  const params = new Map<string, TypeRef>();
  const found: { params: Map<string, TypeRef>; returns?: TypeRef; type?: TypeRef } = { params };
  for (const [, tag, rest] of comment.matchAll(/@(param|arg|argument|returns?|type)\s*\{((?:[^{}\n]|\{[^{}]*\})+)\}(?=(.*))/g)) {
    const type = readType(rest, scope);
    if (!type) continue;
    if (/^returns?$/.test(tag)) found.returns = type;
    else if (tag === "type") found.type = type;
  }
  for (const [, type, name] of comment.matchAll(/@(?:param|arg|argument)\s*\{((?:[^{}\n]|\{[^{}]*\})+)\}\s*\[?([\w$]+)(?![\w$.])/g)) {
    const read = readType(type, scope);
    if (read) params.set(name, read);
  }
  return found;
}
