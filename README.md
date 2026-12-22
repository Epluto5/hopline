# Hopline

See what each part of a program does and what uses it, explained at your level. For Python, JavaScript and TypeScript projects.

**[Try it in your browser](https://epluto5.github.io/hopline/)**. There is nothing to install, and your code stays on your computer.

![Hopline showing a function from Flask at the Beginner level, with the pieces that use it on the left and an explanation on the right](docs/screenshot.png)

Hop along the lines of your code. It is drawn like a transit map: every file is a colored line, and every function is a station. Open a folder or type a public GitHub repository, then travel from function to function. The callers are on the left, the functions it calls are on the right, and every traced call in the source is a link.

## Three levels

| Level | For | What you read |
| --- | --- | --- |
| **Beginner** | People who don't write code | Plain sentences: what it does, what happens in order, who uses it, and what a change could affect |
| **Intermediate** | People who know the basics | Parameters, return values, errors, and the steps with the functions they call |
| **Pro** | People who write code for a living | Signature, complexity, fan-in, fan-out, blast radius and unresolved calls |

The explanations come from the code itself: its structure, its comments and its names. There is no AI behind them, so nothing is made up. When the only clue is a function's name, the text says so. Click a step to see its lines.

They also say where the code meets the outside world: the internet, files, a database, other programs or the person using it.

## Find your way

- **Take the tour.** New to a project? Visit up to seven stops that matter most, one at a time, starting where the program most likely begins.
- **Find a route.** Pick two functions and see the chain of calls that leads from one to the other.
- **See what a change affects.** Pick a function and choose **Show on the map** to light up every file that depends on it, near or far.

Every view has its own address, so the back button works. The arrow keys move between stations, Enter opens one, and `/` jumps to the search.

## See what a change does

Choose **What changed** and paste a link to a pull request or a commit. Or paste the output of `git diff` for the project you have open:

![Hopline showing which functions a change edits, and every file that depends on them](docs/changes.png)

- The files that hold the change are dark, and everything that depends on them lights up.
- The panel lists what is new, changed, moved, renamed or removed. Each function shows its own before and after.
- **Not reached by any test** lists the changed functions that no test leads to.

A link such as `?repo=owner/repo&pull=12` opens a pull request right away, so you can put it in a review.

## The whole project

**All files** (called **Whole program** for beginners) shows how the whole project connects, from the files that start the work at the top to the ones everything relies on at the bottom:

![Hopline showing all of Flask's files as a transit map](docs/overview.png)

Only the strongest links are drawn. Point at a file to see the rest.

A large project opens as a map of its folders. Click one to go inside, and see what it uses and what uses it. Django, with 930 files, takes about 8 seconds to read:

![Hopline showing Django as a map of folders](docs/folders.png)

The download button saves any map as a PNG or SVG, or copies it.

Your code stays on your computer: parsing happens in the browser, and there is no server. The only network requests are to GitHub, when you load a repository from there. So that a reload doesn't lose your place, the browser keeps a copy of the last folder you opened. It is replaced by the next one, and deleted when you open Hopline a day or more later.

## Run it

You need Node.js 22 or newer.

```sh
npm install --ignore-scripts
npm run dev
```

`npm run build` makes a static site in `dist/`. `npm run build:single` makes one HTML file in `dist-single/` that opens with a double-click.

`--ignore-scripts` skips compiling the native parsers. Hopline uses their WebAssembly versions.

## How it links calls

1. [Tree-sitter](https://tree-sitter.github.io) parses each file. A walker for each language family collects definitions, calls, imports and variable scopes.
2. The resolver follows each call to its definition through imports, re-exports, `tsconfig.json` paths, workspace packages, `require()` and `import()` anywhere in the code, `self` and `this`, inheritance, and types it can see: annotations, JSDoc, `isinstance` checks, and what functions, lists and loops give back.
3. A function that is handed over instead of called, such as `button.onclick = save` or `map(clean, rows)`, is linked with a dotted line.
4. If the type is unknown but only one method in the project has that name, and both files belong to the same program, the link is drawn dashed and marked **likely**.
5. If several methods could match, Hopline doesn't pick one. It lists the call under **Couldn't trace**.

## How accurate it is

We compared the links with what full type checkers find: Pyright for Python, and TypeScript's own checker for the rest. This is the share of calls between a project's own functions that Hopline finds too:

| Project | Found | Project | Found |
| --- | --- | --- | --- |
| Starlette | 99.8% | Preact | 100% |
| Jinja | 97.9% | TanStack Query (core) | 99.2% |
| Click | 97.7% | Zod | 98.7% |
| HTTPie | 97.4% | Fastify | 98.4% |
| Flask | 93.3% | RxJS | 98.0% |
| | | Express | 97.8% |
| | | Commander | 94.1% |

Type checkers miss some calls as well, so this shows how close Hopline comes to them, not to the truth.

## What it misses

- Calls made by a framework, or by code outside the project.
- Functions looked up by a name that is only known while the program runs.
- Tests that work from outside, such as through a website or a command.
- Types it can't see, such as the result of a library call.
- Some very new TypeScript syntax. Affected files are listed under **Partly read**.

So "No callers found" is a hint, not proof that code is unused.

## Put it online

The workflow in `.github/workflows/pages.yml` publishes every push to GitHub Pages. Turn it on once under **Settings > Pages > Source: GitHub Actions**.

## Security

Your code never leaves your browser, and the page may only talk to GitHub. [SECURITY.md](SECURITY.md) says how that is enforced, and how to report a problem.

## Code layout

| Path | What it does |
| --- | --- |
| `src/core/python.ts`, `src/core/javascript.ts` | Collect definitions and calls from a syntax tree |
| `src/core/modules.ts` | Turns an import into a project file |
| `src/core/types.ts`, `src/core/values.ts` | Read written types, and follow a value to the function or class behind it |
| `src/core/resolve.ts` | Links calls to definitions |
| `src/core/diff.ts` | Reads diffs, and compares the functions before and after |
| `src/core/facts.ts`, `src/core/meaning.ts` | Read what a function takes, returns, asks and does, step by step |
| `src/app/explain.ts`, `src/app/words.ts` | Put those facts into words for each level |
| `src/app/journeys.ts` | Works out what a change affects, routes between functions, and the tour |
| `src/app/layout.ts` | Decides where stations and lines go |
| `src/app/map.ts`, `src/app/picture.ts` | Draw the map as SVG, with zooming and animation, and save it as a picture |
| `src/app/` | The rest of the interface: loading, panels and styles |
| `test/` | Small multi-file projects with the exact links expected |

Run the tests with `npm test`.

## License

[MIT](LICENSE). The bundled fonts, Gabarito, Figtree and JetBrains Mono, use the SIL Open Font License.
