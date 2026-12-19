# Lithify

**Lithify turns loose JavaScript into solid TypeScript.**

Lithify migrates a JavaScript codebase to strict TypeScript automatically. Claude writes a repository-specific migration recipe once from a small covering set of files; cheap open models (through Nexus Auto) apply that recipe to every remaining file; the TypeScript compiler API checks every result for zero errors and zero escape hatches; and failures get a targeted teacher repair that feeds new rules back into the recipe. Everything happens on a new git branch in your repo, one commit per batch, with a resumable `.lithify/` state directory and a deterministic replay app.

![Lithify dependency map and recipe panel (public replay of the validator.js run)](docs/screenshots/map.png)

*Public replay of the real run on `validatorjs/validator.js`: 114 files in batch columns, the recipe/verification column, the cost strip and the replay timeline.*

## Real run at a glance (validator.js)

Run on 2026-12-18/19 against `validatorjs/validator.js` (MIT, pinned commit `9ff3424`, 114 source files, 323 mocha tests):

| Measure | Result |
|---|---|
| Files | 114 (3 covering set + 111 student) |
| Passed first try | 92 of 111 (82.9%) |
| Passed on retry | 2 |
| Repaired by teacher | 17 |
| Needs human | 0 |
| Escape hatches (`any`, `as any`, `as unknown as`, `@ts-ignore`, …) | 0 |
| `as never` type workarounds | 13 assertions on 12 lines in 6 files (reported, not failing) |
| Tests before / after | 323 passing / 323 passing, 0 failing |
| Runtime equivalence (types stripped vs original) | 114 identical, 0 changed |
| Student API cost (open models via Nexus Auto) | $0.9739 (113 calls) |
| Teacher estimate (Claude handoff, list prices) | $0.6002 (10 calls, estimate only) |
| **Lithify API-equivalent total** | **$1.5741** — known interactive Claude session costs ($4.03, incomplete) are already higher than the $0.60 teacher estimate |
| All-Claude estimate (from tokens, same list prices) | **$1.9288 – $9.7281 (estimate range)** — see below |
| User-entered Claude session costs | $4.03 known across 6 of 11 requests — **incomplete** (001–004, 007 unknown) |

First-try pass rate per batch (10 / 25 / 25 / 43 / 6 / 1 / 1 files): 80.0% · 84.0% · 84.0% · 83.7% · 83.3% · 0% (1 file, repaired) · 100%. The rate is steady across the run rather than climbing: the recipe's learned rules help, but each batch also reaches harder files.

The full report is generated from the logs by `lithify report` (`demo-run/LITHIFY_REPORT.md` and `demo-run/report.json` in a local checkout; nothing in `demo-run/` is committed). Cost lines are shown separately on purpose: student API spend is real; the teacher figure is an API-list-price estimate of handoff work; user-entered Claude Code session costs are separate and incomplete. The all-Claude estimate is a range, both ends priced at the teacher model's list price (`claude-opus-5-5`: $4/$0.20 cached/$20 per million input/cached/output):

- **Low ($1.9288)** — a one-pass Claude run: the logged student input tokens, output counted once (the token count of the final `.ts` files, ~52k tokens — the open models actually produced ~417k output tokens, and the 5 largest student calls alone are ~38% of student output), plus the teacher's covering-set and recipe work (requests 001–003). Assumes Claude needs no retries or repairs after the covering set.
- **High ($9.7281)** — every logged call's tokens at the same list prices, including retries, repairs and the unusually long student outputs.

A single "× cheaper" figure is not supportable from this run, so none is claimed.

## Quick start (mock provider, no keys)

Requires Node 20+ and git.

```bash
git clone <this repo> lithify && cd lithify
npm install
npm run build

# Scan and order the bundled fixture repo (no model calls):
npm run lithify -- scan fixtures/demo-js

# Full pipeline offline on a tiny temp repo with the deterministic mock provider:
npm run demo:mock
```

`npm run demo:mock` creates a small JS repo in your temp directory, runs the whole pipeline (branch, strict tsconfig, covering set, recipe, student batches, compiler checks, the repo's `node --test` suite, report) with scripted deterministic mock responses, and prints the report path. No network and no API keys are used. Tests run with Vitest: `npm test`.

## Setup with real keys

1. Copy `.env.example` to `.env` and fill in:
   - `FIREWORKS_API_KEY` — Nexus key (student calls via `auto`; teacher calls pinned to Claude on the Fireworks endpoint).
   - `ANTHROPIC_API_KEY` — needed for API-mode teacher calls (Fireworks `x-anthropic-api-key` and the direct Anthropic fallback). Optional if you use handoff mode for the teacher.
   `.env` is git-ignored and keys are never written to config or logs.
2. In the target repo, add `lithify.config.json` (or `.lithify/lithify.config.json`). See `examples/validator.js/` for a real configuration, including a test harness that lets the repo's own mocha tests run against mixed `.js`/`.ts` sources without editing the repo.
3. Run:

```bash
npm run lithify -- run /path/to/target-repo --provider nexus
```

Student calls go to `model: "auto"` with no Anthropic header (so Auto stays on open models); the recorded model always comes from the response's `model` field. Teacher calls try the Claude model ID on the Fireworks endpoint first and fall back to the direct Anthropic Messages API. `docs/nexus.md` records what was confirmed live and what is still unknown.

For a teacher without Anthropic API credit, use **handoff mode** (`--teacher handoff`): Lithify writes `.lithify/teacher/request-NNN.md`, exits with code 60, and waits; you do the teacher work in your own Claude Code session and write the matching `response-NNN.md`, then run `lithify resume <repo>`. Lithify never reads or stores Claude login credentials and never launches the `claude` CLI. See [docs/handoff.md](docs/handoff.md).

## Commands

`npm run lithify -- <command> …` works from the repo; after `npm run build && npm link` (or `npm i -g`) `lithify …` works anywhere.

| Command | What it does |
|---|---|
| `lithify scan <repo>` | Discover `.js/.jsx/.mjs/.cjs` files (gitignore-aware), build the import graph with the TypeScript compiler API, detect patterns, topologically order into batches, write `.lithify/scan.json`. No model calls. |
| `lithify recipe <repo>` | Scan plus the teacher recipe step (covering set → `recipe.md` + `recipe.v1.md`). |
| `lithify run <repo> [--ui] [--provider nexus\|direct\|mock] [--teacher api\|handoff] [--limit N] [--measure-baseline] [--no-open]` | Full pipeline on a new branch `lithify/<timestamp>`, one commit per batch. `--ui` serves the live app at `http://localhost:4319` and streams events over Server-Sent Events. `--limit N` migrates only the next N files; run again to continue. |
| `lithify resume <repo>` | Continue a stopped, limited or handoff-paused run without repeating finished files. |
| `lithify replay <dir\|replay.json> [--speed 4] [--port 4319] [--no-open]` | Open the deterministic replay of a finished run from `.lithify/` logs (or a saved replay JSON) in the local app. |
| `lithify report <dir> [--out <dir>] [--session-costs <file>]` | Rebuild `report.json` and `LITHIFY_REPORT.md` entirely from the logs. `--session-costs` adds user-entered Claude session costs per teacher request (kept separate, marked incomplete until all requests are entered). |
| `lithify build-site <dir> [--out <dir>] [--session-costs <file>]` | Build the public static replay site (default `site/`): works offline, contains **no source code**, no recipe text and no diagnostics with code — only file names, statuses, numbers and compiler messages. |

The checked-in `site/` directory is the public static build of the validator.js run; open `site/index.html` directly (no server needed) or serve it statically.

## How the recipe and repair loop work

1. **Scan & order** — local imports become edges; strongly connected components are batched as one cycle; batches run leaves-first (depth 0 first). Test files stay in the graph but are not migrated by default, so the repo's own tests remain an independent behaviour check.
2. **Covering set & recipe (teacher, once)** — pick 2–3 representative files that together cover the most pattern types. The teacher migrates them as strict TypeScript (up to 2 repair rounds). Then the teacher writes `recipe.md` from the actual diffs, within a token budget (~3k by default). Every version is saved (`recipe.v1.md`, `v2`, …).
3. **Apply (open model, every other file)** — the student gets the recipe, the file's source, and the signatures/source of already-migrated imports. Output is written as `.ts`/`.tsx`, the original `.js` is removed, and import specifiers are adjusted only where module resolution needs it (e.g. NodeNext keeps `.js` extensions).
4. **Check** — the compiler API checks the file and its importers. A file passes only with zero compiler errors **and** zero escape hatches (detected with the AST, not regex): `any`, `as any`, `as unknown as`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, bodyless `declare module`. `as never` assertions are detected separately and reported as **type workarounds** — they do not fail a file, but they are counted per file in the report and UI.
5. **Repair & learn** — failed files in a batch go to the teacher in one grouped request (search/replace edits, or the whole file when the failed version is unusable), with only the failing regions and exact diagnostics. A passing repair may propose a general rule: duplicates and rules that would change runtime behaviour are rejected, the recipe token budget is enforced, and accepted rules bump the recipe version. After the cap (default 2 rounds) the file is `needs-human` and its original JS is restored byte for byte. Runtime equivalence (types stripped vs the original) is checked on every write.
6. **Deliver** — one commit per batch with tests run after each batch (reported, not blocking). Final whole-project check is the only basis for "every file passes".

## Configuration

All settings live in `lithify.config.json` (target repo root or `.lithify/`), with defaults in `src/config.ts`:

| Key | Default | Meaning |
|---|---|---|
| `provider` | `nexus` | `nexus`, `direct` (optional: needs a Fireworks Platform key) or `mock` |
| `teacherMode` | `api` | `api` or `handoff` |
| `models` | see config | `nexusStudent: "auto"`, `nexusTeacher`/`directTeacher: "claude-sonnet-5-5"`, `directStudent: "glm-latest"` |
| `pricing` | see config | USD per million tokens (input, output, cached read, cache write) keyed by response model ID |
| `concurrency` | `4` | Parallel student calls per batch |
| `timeoutMs` | `120000` | HTTP timeout and hard per-attempt deadline |
| `retry` | `{ maxRetries: 3, backoffMs: 1000 }` | Backoff on 429/5xx and network errors |
| `maxRepairAttempts` | `2` | Teacher repair rounds per file before `needs-human` |
| `recipeTokenBudget` | `3000` | Recipe size cap |
| `maxCostUsd` | `2` | Cost ceiling; reservations use observed usage × 1.5 safety margin and actual spend is always counted in full |
| `migrateTests`, `exclude` | `false`, `[]` | Test files / build scripts kept out of migration |
| `testCommand`, `testEachBatch` | `null`, `true` | Repo test command (auto-detected when `null`); run after each batch |
| `extraDevDependencies` | `[]` | Extra dev dependencies installed with `--ignore-scripts` |
| `uiPort`, `baselineSampleSize` | `4319`, `10` | UI port; sample size for baseline measurement |

## The app and replay

- `lithify replay <run-dir> --speed 4` opens the local replay app (reads `.lithify/` logs read-only). A saved `replay.json` (written under `demo-run/`, git-ignored) can also be passed directly: `npm run lithify -- replay demo-run/replay.json --speed 4`.
- Playback: **Space** plays/pauses and **← / →** step one event backward/forward. For screenshots and recording, the replay accepts URL parameters: `?t=<ms>` or `?t=end` opens at that point in the timeline, `?file=<path>` selects a file in the detail panel, and `?speed=<n>` sets the playback speed — e.g. `?t=end&file=src/lib/alpha.js` (works in the local app and in the static `site/` build). A file that failed the runtime check shows **"What the open model changed"** above its diff, taken from the runtime diff saved in `.lithify/teacher/request-NNN.md`, with the exact changed characters highlighted.
- The timeline is deterministic: events are derived from the logs in order with synthetic durations, so playback at 1×/4×/16× and scrubbing always land on the same state. Motion (state change circle→diamond, path lighting, compiler sweep, rule-learned slide/link, diff reveal) ends in a still state and is disabled under `prefers-reduced-motion`.
- The local replay shows validator.js code in the before/after diff and in the runtime-change section. The public static build (`site/`, produced by `lithify build-site`) contains none of it: only file names, statuses, diagnostics without code, numbers, and — for files whose behaviour change was caught — a plain note that a behaviour change was caught and repaired, with no code.
- Fonts (Space Grotesk, JetBrains Mono) and d3 are bundled locally, so both local and public replay work offline.

## Limits

- **JavaScript → TypeScript only.** Lithify adds types; it does not refactor or fix bugs. Any change in runtime behaviour after stripping types fails the file.
- **Behaviour is checked by the repo's own tests, reported but not blocking.** Test results are recorded before migration and after every batch; a failing test suite does not stop the run, but it is reported clearly. Test files are not migrated by default so they stay an independent witness.
- **`needs-human` files** are restored to their original JS byte for byte after the repair cap; they are listed in the report with reasons.
- **`as never` is a type workaround, not an escape hatch.** It is detected with the AST and reported (count and files), but does not fail the checker; the validator.js run has 13 occurrences on 12 lines in 6 files (one line has two).
- **Handoff mode** needs a person to do teacher work in their own Claude Code session; it is grouped to limit interruptions. Interactive session costs are not observable by Lithify, so any session costs shown are user-entered and marked incomplete until every request has one.
- **Costs**: API-mode teacher calls need Anthropic API credit (a claude.ai subscription cannot be used for raw API calls). Handoff teacher cost is a list-price estimate, not a bill. Unpriced models are warned about, never shown as $0.
- **Timeouts and network errors** leave a file pending (not failed); it is retried fresh on resume, and a hard per-attempt deadline aborts even a provider that ignores cancellation. When a run stops (usage limit, cost cap, auth) it says why immediately, cancels and names in-flight calls, prints a line per finished file and a waiting line every 30 s.
- **`--measure-baseline`** is accepted as a flag, but the shipped report's all-teacher figure is the token-based estimate computed from the logs (no extra model calls).

## How we built it with Nexus

- Lithify was built through **`nexus claude`**, which routes coding turns between open and closed models.
- Inside the product, Lithify sends its own **student calls through Nexus Auto** (`model: "auto"` on the Fireworks inference API; no Anthropic credential is attached to student calls so Auto stays on open models; the model is recorded from each response).
- Teacher calls use Claude: the Nexus teacher attempt pins a Claude model ID on the Fireworks endpoint with `x-anthropic-api-key`, falling back to the Anthropic Messages API; the real validator.js run used **handoff mode** so Claude did the teacher work in an interactive session. What was confirmed live vs unknown is in [docs/nexus.md](docs/nexus.md).

> **Screenshot placeholder 1 — Nexus session (`nexus claude` building Lithify):**  
> _Add `docs/screenshots/nexus-session.png` here (marked space reserved)._

> **Screenshot placeholder 2 — Nexus Auto routing Lithify's student calls / usage dashboard:**  
> _Add `docs/screenshots/nexus-auto.png` here (marked space reserved)._

> **Screenshot placeholder 3 — Nexus usage / cost view for the validator.js run:**  
> _Add `docs/screenshots/nexus-usage.png` here (marked space reserved)._

### AI assistance

Lithify was written with AI assistance (Claude Code, used through Nexus). The migration recipe for validator.js (`recipe.v1.md`) was written by Claude and **corrected on review before use**; later recipe versions (v2–v9) were learned from passing teacher repairs and logged in `.lithify/recipe-rules.json`. The model prompts are kept in individual files under `src/prompts/`.

## Third-party credits

- [validator.js](https://github.com/validatorjs/validator.js) — MIT; used only as the external demo target (not vendored here; its code is not committed).
- [d3](https://d3js.org/) — ISC licence; vendored in the replay app for rendering/transitions.
- [Space Grotesk](https://fonts.google.com/specimen/Space+Grotesk) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono) — SIL Open Font License 1.1; bundled for offline replay.
- [TypeScript](https://www.typescriptlang.org/) (Apache-2.0), [Vitest](https://vitest.dev/) (MIT), [tsx](https://github.com/privatenumber/tsx) (MIT), [ignore](https://github.com/kaelzhang/node-ignore) (MIT).

## Licence

MIT — see [LICENSE](LICENSE).
