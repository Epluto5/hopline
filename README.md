# Whocalls

See what each part of a program does and what uses it, explained at your level. For Python, JavaScript and TypeScript projects.

![Whocalls showing Flask's url_for at the Beginner level, with the pieces that use it on the left and an explanation on the right](docs/screenshot.png)

Your code is drawn like a transit map: every file is a colored line, and every function is a station. Open a folder or type a public GitHub repository, then travel from function to function. The callers are on the left, the functions it calls are on the right, and every traced call in the source is a link.

## Three levels

| Level | For | What you read |
| --- | --- | --- |
| **Beginner** | People who don't write code | Plain sentences: what it does, what happens in order, who uses it, and what a change could affect |
| **Intermediate** | People who know the basics | Parameters, return values, errors, and the steps with the functions they call |
| **Pro** | People who write code for a living | Signature, complexity, fan-in, fan-out, blast radius and unresolved calls |

The explanations come from the code itself: its structure, its comments and its names. There is no AI behind them, so nothing is made up. When the only clue is a function's name, the text says so. Click a step to see its lines.

## The whole project

**All files** shows how the whole project connects, from the files that start the work at the top to the ones everything relies on at the bottom:

![Whocalls showing all of Flask's files as a transit map](docs/overview.png)

Only the strongest links are drawn. Point at a file to see the rest.

Your code stays on your computer: parsing happens in the browser, and there is no server. The only network requests are to GitHub, when you load a repository from there.

## Run it

You need Node.js 22 or newer.

```sh
npm install --ignore-scripts
npm run dev
```

`npm run build` makes a static site in `dist/`. `npm run build:single` makes one HTML file in `dist-single/` that opens with a double-click.

`--ignore-scripts` skips compiling the native parsers. Whocalls uses their WebAssembly versions.

## How it links calls

1. [Tree-sitter](https://tree-sitter.github.io) parses each file. A walker for each language family collects definitions, calls, imports and variable scopes.
2. The resolver follows each call to its definition through imports, re-exports, `self` and `this`, inheritance, and types it can see: `db = Database()`, `db: Database`, or `new Database()`.
3. If the type is unknown but only one method in the project has that name, the link is drawn dashed and marked **likely**.
4. If several methods could match, Whocalls doesn't pick one. It lists the call under **Couldn't trace**.

## What it misses

- Calls through callbacks, such as `button.onclick = save`.
- Property access that runs code, and calls made by a framework.
- Imports through `tsconfig.json` paths or workspace package names. Only `@/` and `~/` are understood.
- Some very new TypeScript syntax. Affected files are listed under **Partly read**.

So "No callers found" is a hint, not proof that code is unused.

## Code layout

| Path | What it does |
| --- | --- |
| `src/core/python.ts`, `src/core/javascript.ts` | Collect definitions and calls from a syntax tree |
| `src/core/modules.ts` | Turns an import into a project file |
| `src/core/resolve.ts` | Links calls to definitions |
| `src/core/facts.ts` | Reads what a function takes, returns and does, step by step |
| `src/app/explain.ts`, `src/app/words.ts` | Put those facts into words for each level |
| `src/app/layout.ts` | Decides where stations and lines go |
| `src/app/map.ts` | Draws the map as SVG, with zooming and animation |
| `src/app/` | The rest of the interface: loading, panels and styles |
| `test/` | Small multi-file projects with the exact links expected |

Run the tests with `npm test`.

## License

[MIT](LICENSE). The bundled fonts, Hanken Grotesk and JetBrains Mono, use the SIL Open Font License.
