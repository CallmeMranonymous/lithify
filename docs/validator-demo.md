# Demo repo: validator.js

- Repo: `validatorjs/validator.js` (MIT), pinned to commit
  `9ff342479591ca5a43cb30000195bcf55c1bbed9`, cloned **outside** this repo
  (e.g. `C:\Users\DELL\lithify-targets\validator.js`). None of its code is
  committed here; its files (including `AGENTS.md`) are treated as data.
- 114 source files in `src/` (pure ESM, extensionless relative imports), 15
  test files (mocha), a rollup browser build. Lithify detects it as a
  bundler-style repo → `Bundler` module resolution. Its `jsconfig.json`
  (`module: system`, `target: ES6`) is extended, not overwritten; the module
  settings are overridden because `system` implies Classic resolution. The
  source uses no post-ES2015 APIs, so the inherited ES6 lib is fine.
- `build-browser.mjs` is a build script and is excluded from migration
  (`"exclude"` in the config).

## Tests: before migration, and with mixed .js/.ts

Measured on 2026-12-18 after `npm install --ignore-scripts` in the clone:

| Run | Sources | Result |
|---|---|---|
| `npm test` unmodified (pretest: babel build + rollup + uglify + eslint; then nyc + mocha) | 114 `.js` | **323 passing, exit 0** |
| Lithify harness | 114 `.js` | **323 passing, exit 0** |
| Lithify harness, temporary mixed state (`src/index`, `src/lib/isEmail`, `src/lib/util/assertString` renamed to `.ts`, assertString given real type annotations) | 111 `.js` + 3 `.ts` | **323 passing, exit 0** (then reverted; clone back at the pinned commit) |

Why a harness: several tests import the *build outputs* (`../index`,
`../validator`, `../validator.min`), and the repo's babel CLI build and rollup
build ignore `.ts` files. The harness (Lithify's own files, in
[`examples/validator.js/`](../examples/validator.js/)) reproduces the repo's
build and test steps with TypeScript support added, without editing any
repo file or any test:

1. clean the build outputs (`rimraf`, as the repo's `clean:*` scripts);
2. node build: the repo's `babel src -d .` with `--extensions .js,.ts
   --presets @babel/preset-typescript` added (its `.babelrc` still applies);
3. browser build: `build-browser-ts.mjs` — the repo's rollup config plus
   TypeScript stripping and `.ts` resolution, same UMD output and banner;
4. the repo's `uglifyjs` minify command;
5. the **same mocha test files** with `@babel/register` (the repo's own test
   transform) extended to `.ts` via `register-ts.cjs`.

Lint (`eslint` 4 with `babel-eslint`) is part of the repo's `pretest`, not of
the tests, and cannot parse TypeScript; it is not part of the harness.

`@babel/preset-typescript@7` is the only extra dev dependency; Lithify
installs it with `--ignore-scripts` during setup (`extraDevDependencies`).

## Setup in the clone

```powershell
$v = "C:\Users\DELL\lithify-targets\validator.js"
New-Item -ItemType Directory -Force "$v\.lithify\harness" | Out-Null
Copy-Item examples\validator.js\register-ts.cjs, examples\validator.js\build-browser-ts.mjs "$v\.lithify\harness\"
Copy-Item examples\validator.js\lithify.config.json "$v\.lithify\lithify.config.json"
```

`.lithify/` is excluded via `.git/info/exclude`, so this never dirties the
repo.
