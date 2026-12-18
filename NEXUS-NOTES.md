# Nexus facts to build against

Checked in the Fireworks docs on 2026-12-18 (nexus/auto.md, nexus/plans.md, nexus/metrics.md).
Where this differs from BRIEF.md, follow this file.

- **Student:** `model: "auto"`, base URL `https://api.fireworks.ai/inference/v1`, with a Nexus key in `FIREWORKS_API_KEY`. A Pro key should work from a script, but the docs never say so outright. Test this with one small call before building on it.
- **Keep the student on open models:** send no `x-anthropic-api-key` header on student calls. Also check that no Anthropic Provider Key is connected in the Nexus account, because `auto` could then pick Claude. Label each call from the response `model` field, never by role.
- **`direct` provider:** Nexus Pro and Team cannot pin an open model such as `glm-latest`. The `direct` student needs a Fireworks Platform key (separate account) or Enterprise. Treat it as optional.
- **Teacher:** the docs list Claude IDs such as `claude-sonnet-5-5` and `claude-opus-5-5` on the same endpoint, with the Anthropic key in `x-anthropic-api-key`. Without a credential it returns `400 no_credential`. The docs do not confirm this for Pro, so keep the direct-to-Anthropic fallback.
- **Anthropic key:** the docs show no way to use a claude.ai subscription for raw API calls, so teacher calls need an Anthropic API key.
- **Cost:** the docs do not mention a cost field in API responses. Compute cost from tokens and config prices.
- **Usage cap:** on Pro, Fireworks turns pause when included usage runs out, until the window resets. The size is not published. Building and running Lithify may share it, so make runs resumable, and stop cleanly with a clear message instead of retrying forever.
