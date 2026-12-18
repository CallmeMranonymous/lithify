# Nexus notes — what we found and how Lithify talks to it

Status as of 2026-12-18. Facts marked **confirmed live** were observed by
running `npm run smoke` (see `scripts/smoke.ts`) against the real endpoints;
everything else is from the Fireworks docs (see `NEXUS-NOTES.md`) or is a
design decision.

## Student calls (open models through Nexus Auto)

- Endpoint: `POST https://api.fireworks.ai/inference/v1/chat/completions`
  (OpenAI Chat Completions format), `Authorization: Bearer <FIREWORKS_API_KEY>`.
- Model: `auto` (`config.models.nexusStudent`).
- **Confirmed live:** a Nexus key works from a script. The call returned 200.
  The response `model` field was `deepseek-v4p1-flash-1214-ultrafast`, which is
  how the call is labelled (never by role).
- **Header policy:** student calls never send `x-anthropic-api-key`. Without a
  per-request Anthropic credential, `auto` uses open models only. Also check
  that no Anthropic Provider Key is connected in the Nexus account — otherwise
  `auto` could pick Claude anyway.
- **Closed-model guard:** the label comes from the response `model` field. If a
  student response reports a Claude or GPT model it is counted as *closed*
  (`modelClass: "closed"` in `calls.jsonl` / `CompleteResponse`), never assumed
  open.

## Teacher calls (Claude)

- First attempt: the same Fireworks endpoint with a Claude model ID
  (`config.models.nexusTeacher`, default `claude-sonnet-5-5`) and the Anthropic
  key in the `x-anthropic-api-key` header.
- **Observed live (2026-12-18):** the Anthropic key is valid but has no credit
  yet. Claude through the Fireworks endpoint returned a generic `400
  invalid_request`. The cause is unknown — we do not assume pinning works, and
  we do not assume it fails.
- Fallback: if the Fireworks attempt returns an HTTP error, Lithify calls the
  Anthropic Messages API directly (`config.models.directTeacher`,
  `x-api-key`, `anthropic-version: 2023-06-01`).
- Insufficient Anthropic credit: reported with a clear message
  ("Anthropic credit balance is too low…") and **never retried** — a 400 is
  not a transient error.
- Rerun `npm run smoke` once Anthropic credit is available to see which path
  succeeds.

## Cost

- **Confirmed live:** responses include `usage.cost` (USD) and `usage.cost_details`
  (`uncached_input`, `cache_read`, `cache_write`, `output`), plus
  `reasoning_tokens`. Token usage is normalised the same way as everywhere else
  (Anthropic `input_tokens` excludes cache; OpenAI `prompt_tokens` includes it).
- Rule: use `usage.cost` when present (`costSource: "api"`), otherwise compute
  from token counts and `lithify.config.json` prices (`"config"`). If neither is
  possible the call is **unpriced** (`costUsd: null`, `costSource: "unpriced"`)
  and a warning is emitted; it is never shown as $0 and does not count toward
  `maxCostUsd`.
- `deepseek-v4p1-flash-1214-ultrafast` pricing (per 1M tokens: input / cached
  read / output): 0.375 / 0.0075 / 1.50.
- `config.maxCostUsd` (default 2) stops a run before its next call once the
  accumulated cost reaches the ceiling.

## Usage cap and resumability

- On Pro, Fireworks pauses turns when included usage runs out, until the window
  resets; the size is not published. Building and running Lithify may share it.
- Lithify treats HTTP 402, or a 429 whose body indicates an included-usage /
  quota limit (not a plain rate limit), as `UsageLimitError`: no retries, no
  sleeps, the run stops cleanly with a message. Plain 429/5xx are retried with
  capped exponential backoff (respecting `Retry-After`, capped at 30 s); other
  4xx are never retried.
- Runs are designed to be resumable from `.lithify/` state (milestone 5).

## `direct` provider (optional)

Needs a Fireworks **Platform** key (separate account) because Nexus Pro/Team
cannot pin an open model: student = pinned open model on the Fireworks inference
API (`config.models.directStudent`), teacher = Anthropic Messages API directly.
