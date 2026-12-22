# Whocalls

See who calls a function, and what it calls, in Python, JavaScript and TypeScript projects.

![Whocalls showing Flask's url_for, with its callers on the left and the functions it calls on the right](docs/screenshot.png)

Open a folder or type a public GitHub repository, then click from function to function. Each step shows the callers on the left, the callees on the right, and the source with every traced call highlighted.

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
| `src/app/` | The interface: loading, map and panels |
| `test/` | Small multi-file projects with the exact links expected |

Run the tests with `npm test`.

## License

[MIT](LICENSE)
