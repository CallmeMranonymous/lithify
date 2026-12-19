# Demo repo: validator.js

- Repo: `validatorjs/validator.js` (MIT), pinned to commit
  `9ff342479591ca5a43cb30000195bcf55c1bbed9`, cloned **outside** this repo
  (e.g. `~/lithify-targets/validator.js` on Unix, `%USERPROFILE%\lithify-targets\validator.js` on Windows). None of its code is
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
$v = "$env:USERPROFILE\lithify-targets\validator.js"   # any path outside this repo
New-Item -ItemType Directory -Force "$v\.lithify\harness" | Out-Null
Copy-Item examples\validator.js\register-ts.cjs, examples\validator.js\build-browser-ts.mjs "$v\.lithify\harness\"
Copy-Item examples\validator.js\lithify.config.json "$v\.lithify\lithify.config.json"
```

`.lithify/` is excluded via `.git/info/exclude`, so this never dirties the
repo.

## Final run results (2026-12-18/19, handoff teacher)

Branch `lithify/20261218-150836` in the external clone (never committed here).
Generated from the logs by `lithify report`:

| Measure | Value |
|---|---|
| Files | 114 (3 covering + 111 student) |
| First-try / on retry / repaired / needs-human | 92 / 2 / 17 / 0 |
| Escape hatches | 0 (strictness 100) |
| `as never` type workarounds | 13 assertions on 12 lines in 6 files (reported, not failing) |
| Tests | 323 passing before and after, 0 failing |
| Runtime equivalence | 114 identical, 0 changed |
| Recipe | v9, 33 rules, ~2,817 tokens (13 rules learned from repairs) |
| Student API cost | $0.9739 (113 calls: glm-5p3, deepseek-v4p1-flash-1214, deepseek-v4p1-flash-1214-ultrafast) |
| Teacher list-price estimate | $0.6002 (10 handoff requests, claude-opus-5-5) |
| Lithify API-equivalent total | $1.5741 — known interactive Claude session costs ($4.03, incomplete) are already higher than the $0.60 teacher estimate |
| All-Claude estimate from tokens (range) | $1.9288 (low: one-pass run, output counted once from the final `.ts` files, plus teacher requests 001–003) to $9.7281 (high: every logged call's tokens at claude-opus-5-5 list prices, including retries and the runaway student calls) — estimate only |
| User-entered Claude session costs | $0.98 (005) + $0.35 (006) + $2.70 (008–011) = $4.03 known; incomplete (001–004, 007 unknown) |

First-try pass rate per batch: 80.0% (10 files), 84.0% (25), 84.0% (25),
83.7% (43), 83.3% (6), 0% (1 file, repaired), 100% (1). The rate is roughly
flat across the run, not climbing: later batches also contain harder files.

Notes: 7 passing student attempt records predate the explicit `firstTry` flag
and are counted as first-try (attempt 1, no repair); 2 files were accepted on
resume by rechecking a saved version with no model call (counted first-try);
the per-attempt cost log differs from `calls.jsonl` by $0.0080 because one
cut-off call was billed and logged only in `calls.jsonl`; the report uses
`calls.jsonl` as the source of truth.
