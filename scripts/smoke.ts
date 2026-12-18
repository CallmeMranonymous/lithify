/**
 * Live smoke test for the `nexus` provider: one student call through Nexus
 * Auto and one teacher call (Claude via Fireworks first, then Anthropic
 * direct). Run with `npm run smoke` once FIREWORKS_API_KEY (and, for the
 * teacher, an Anthropic key with credit) are set in the environment or .env.
 *
 * Keys are read from env/.env at runtime and never printed. Provider error
 * messages are redacted before they reach this script.
 */
import { loadConfig, loadCredentials } from "../src/config.ts";
import { createNexusProvider } from "../src/providers/nexus.ts";

const PROMPT = "Reply with exactly: lithify smoke ok";

async function main(): Promise<void> {
  const config = loadConfig({ dir: process.cwd() });
  const credentials = loadCredentials(process.cwd());

  console.log("lithify smoke — key presence (values are never printed):");
  console.log(`  FIREWORKS_API_KEY: ${credentials.fireworksApiKey !== undefined ? "set" : "MISSING"}`);
  console.log(`  ANTHROPIC_API_KEY: ${credentials.anthropicApiKey !== undefined ? "set" : "MISSING"}`);
  if (credentials.fireworksApiKey === undefined) {
    console.error("Cannot run: FIREWORKS_API_KEY is not set (env or .env).");
    process.exitCode = 1;
    return;
  }

  const provider = createNexusProvider(config, credentials, {
    lithifyDir: ".lithify",
    onWarn: (message) => console.warn(`  warn: ${message}`),
  });

  let studentOk = false;
  console.log("\n[student] Nexus Auto (model: auto; no x-anthropic-api-key header)");
  try {
    const res = await provider.complete({
      role: "student",
      system: "You are a connectivity test. " + PROMPT,
      messages: [{ role: "user", content: PROMPT }],
      maxTokens: 64,
    });
    studentOk = true;
    console.log(`  ok: model=${res.modelUsed} (${res.modelClass})`);
    console.log(
      `  tokens in/out=${res.inputTokens}/${res.outputTokens} ` +
        `cost=${res.costUsd === null ? "unpriced" : `$${res.costUsd}`} (source: ${res.costSource})`,
    );
    console.log(`  reply: ${res.text.trim().slice(0, 120)}`);
  } catch (err) {
    console.error(`  FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log("\n[teacher] Claude via Fireworks endpoint first, then Anthropic direct");
  try {
    const res = await provider.complete({
      role: "teacher",
      system: "You are a connectivity test. " + PROMPT,
      messages: [{ role: "user", content: PROMPT }],
      maxTokens: 64,
    });
    console.log(`  ok: model=${res.modelUsed} (${res.modelClass})`);
    console.log(
      `  tokens in/out=${res.inputTokens}/${res.outputTokens} ` +
        `cost=${res.costUsd === null ? "unpriced" : `$${res.costUsd}`} (source: ${res.costSource})`,
    );
    console.log(`  reply: ${res.text.trim().slice(0, 120)}`);
  } catch (err) {
    console.error(`  teacher unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(
    `\nsummary: student ${studentOk ? "OK" : "FAILED"}; ` +
      "teacher result is shown above (credit-dependent — rerun when Anthropic credit is available)",
  );
  process.exitCode = studentOk ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(`smoke failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
