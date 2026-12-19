# Teacher handoff mode

For people who have Claude (e.g. a Claude Pro plan) but no Anthropic API
credit. A person does the **teacher** work in their own interactive Claude Code
session; Lithify does everything else. **Student calls are unchanged** — they
still go through Nexus Auto.

## Guarantees

- Lithify never reads, stores or uses Claude login credentials.
- Lithify never launches the `claude` CLI. The person runs their own session.
- Target code in request files is wrapped in delimiters and marked as data,
  not instructions.
- The person is told to write **only** the response file and change nothing
  else.

## Flow

1. `lithify recipe <repo> --teacher handoff` (or `"teacherMode": "handoff"` in
   `lithify.config.json`).
2. When teacher work is needed, Lithify writes
   `.lithify/teacher/request-NNN.md` — the full prompt, a request `id`, an
   `inputHash` of the inputs, and the exact response path and format — saves
   `.lithify/run-state.json`, prints next steps, and exits with code **60**.
3. The person opens the request in their Claude Code session and writes
   `.lithify/teacher/response-NNN.md`:

   ```
   <!-- lithify-teacher-response
   id: req-…
   inputHash: …
   model: <the model you used>
   -->
   <lithify-file path="src/lib/format.ts">
   …complete file…
   </lithify-file>
   ```

   (Recipe requests take the recipe markdown as the body instead of file
   blocks. Proposed rules may be added as `<lithify-recipe-rule>…</lithify-recipe-rule>`.)

4. `lithify resume <repo>` validates the response — missing, malformed (bad
   header, no model) and stale (id or inputHash mismatch) responses are
   rejected with a clear message and nothing is applied — then puts the files
   through the same apply + strict compiler checks as an API reply.

Work is grouped to limit interruptions: one request for all covering-set files,
one for the recipe, and one repair request per group of failed files in a batch
(up to 8 files / ~60 KB each; a larger file goes alone). In the real validator.js
run that was 11 request files in total (3 recipe-step requests + 7 batch repairs
consumed; request 004 was superseded and replaced by a later request).

Resumes never repeat finished work: answered requests are replayed from their
response files by id, and the run state records where the step stopped.

## Cost accounting

Each consumed response is logged in `.lithify/calls.jsonl` with
`"mode": "handoff"`, the model **as reported in the response header**,
estimated tokens, and `"costSource": "handoff-estimate"` — an estimated cost at
API list prices. It is never a real charge, and never shown as $0: an unpriced
model is logged with `costUsd: null`.
