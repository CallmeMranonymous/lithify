import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDirectExecution, main, parseArgs } from "../src/cli.ts";

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("main: help and version", () => {
  it("--help with no command prints usage and exits 0", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(stdout).toContain("Usage: lithify");
    expect(stderr).toBe("");
  });

  it("--version with no command prints the package version and exits 0", async () => {
    expect(await main(["--version"])).toBe(0);
    const pkg = JSON.parse(
      fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    expect(stdout).toBe(`lithify ${pkg.version}\n`);
    expect(stderr).toBe("");
  });

  it("no arguments prints usage and exits 1", async () => {
    expect(await main([])).toBe(1);
    expect(stdout).toContain("Usage: lithify");
  });

  it("help wins over other errors (unknown flag with --help still helps)", async () => {
    expect(await main(["--help", "--bogus"])).toBe(0);
    expect(stdout).toContain("Usage: lithify");
  });
});

describe("main: flag validation", () => {
  it("rejects an unknown flag with a clear error", async () => {
    expect(await main(["run", "repo", "--bogus"])).toBe(1);
    expect(stderr).toContain('unknown flag "--bogus"');
  });

  it("rejects an invalid --provider value", async () => {
    expect(await main(["run", "repo", "--provider", "gpt4"])).toBe(1);
    expect(stderr).toContain("--provider must be one of nexus, direct, mock");
  });

  it("rejects --provider with no value", async () => {
    expect(await main(["run", "repo", "--provider"])).toBe(1);
    expect(stderr).toContain('flag "--provider" requires a value');
  });

  it("accepts --provider=mock in the inline form", async () => {
    expect(parseArgs(["run", "repo", "--provider=mock"]).flags.get("provider")).toBe("mock");
    // replay on a path with no run fails cleanly (and never hangs on a server).
    expect(await main(["replay", "no-such-run-dir", "--provider=mock", "--no-open"])).toBe(1);
    expect(stderr).toContain("Replay failed");
  });

  it("rejects an invalid --teacher value", async () => {
    expect(await main(["run", "repo", "--teacher", "robot"])).toBe(1);
    expect(stderr).toContain("--teacher must be one of api, handoff");
  });

  it("accepts --teacher handoff", async () => {
    expect(parseArgs(["run", "repo", "--teacher", "handoff"]).flags.get("teacher")).toBe("handoff");
  });

  it("rejects a non-numeric --limit", async () => {
    expect(await main(["run", "repo", "--limit", "all"])).toBe(1);
    expect(stderr).toContain("--limit must be a positive integer");
  });

  it("rejects --limit 0", async () => {
    expect(await main(["run", "repo", "--limit", "0"])).toBe(1);
    expect(stderr).toContain("--limit must be a positive integer");
  });

  it("rejects extra positional arguments", async () => {
    expect(await main(["run", "repo", "extra"])).toBe(1);
    expect(stderr).toContain("takes exactly one path argument");
  });
});

describe("main: --measure-baseline is a plain flag", () => {
  it("never swallows the repo path", async () => {
    const parsed = parseArgs(["run", "fixtures/demo-js", "--measure-baseline"]);
    expect(parsed.command).toBe("run");
    expect(parsed.positional).toEqual(["fixtures/demo-js"]);
    expect(parsed.flags.get("measure-baseline")).toBe(true);
    // And end-to-end through main: the repo path is still the target (the
    // fixture has no finished run, so replay reports that instead of parsing
    // the flag as a path).
    expect(await main(["replay", "fixtures/demo-js", "--measure-baseline", "--no-open"])).toBe(1);
    expect(stderr).toContain("No Lithify run found");
  });

  it("sample size comes from config, not from a flag value", async () => {
    // If a value follows, it must NOT be consumed by the flag — it becomes a
    // stray positional, which is a loud error rather than a silent swallow.
    expect(await main(["replay", "repo", "--measure-baseline", "10"])).toBe(1);
    expect(stderr).toContain("takes exactly one path argument");
  });
});

describe("main: commands", () => {
  it("requires a path for every command", async () => {
    for (const command of ["scan", "recipe", "resume", "run", "replay", "report"]) {
      stdout = "";
      stderr = "";
      expect(await main([command])).toBe(1);
      expect(stderr).toContain(`${command} requires a path argument`);
    }
  });

  it("rejects an unknown command", async () => {
    expect(await main(["migrate", "repo"])).toBe(1);
    expect(stderr).toContain('unknown command "migrate"');
  });

  it("scan works end to end on a copy of the fixture repo", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-cli-scan-"));
    try {
      const repo = path.join(tmp, "demo-js");
      fs.cpSync(path.resolve("fixtures/demo-js"), repo, { recursive: true });
      expect(await main(["scan", repo])).toBe(0);
      expect(stdout).toContain("Scanned 18 files");
      const scanJson = JSON.parse(
        fs.readFileSync(path.join(repo, ".lithify", "scan.json"), "utf8"),
      ) as { batches: Array<{ files: string[] }> };
      expect(scanJson.batches.length).toBeGreaterThan(1);
      expect(stdout).toContain("Wrote");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resume with nothing to resume gives a clear error", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-cli-resume-"));
    try {
      expect(await main(["resume", tmp])).toBe(1);
      expect(stderr).toContain("Nothing to resume");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("replay fails cleanly on a path with no run", async () => {
    expect(await main(["replay", "some/repo", "--provider", "mock", "--no-open"])).toBe(1);
    expect(stderr).toContain("Replay failed");
  });
});

describe("parseArgs", () => {
  it("separates command, positionals and flags", () => {
    const parsed = parseArgs(["scan", "some/repo", "--ui", "--limit", "5"]);
    expect(parsed.command).toBe("scan");
    expect(parsed.positional).toEqual(["some/repo"]);
    expect(parsed.flags.get("ui")).toBe(true);
    expect(parsed.flags.get("limit")).toBe("5");
  });

  it("treats --ui and --measure-baseline as boolean flags", () => {
    const parsed = parseArgs(["--ui", "--measure-baseline"]);
    expect(parsed.flags.get("ui")).toBe(true);
    expect(parsed.flags.get("measure-baseline")).toBe(true);
    expect(parsed.command).toBeUndefined();
    expect(parsed.positional).toEqual([]);
  });

  it("does not let boolean flags eat a following positional", () => {
    const parsed = parseArgs(["run", "repo", "--ui", "not-a-flag"]);
    expect(parsed.flags.get("ui")).toBe(true);
    expect(parsed.positional).toEqual(["repo", "not-a-flag"]);
  });
});

describe("direct-execution check survives symlinks", () => {
  it("matches when invoked through a symlink (npx / npm link style)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-cli-symlink-"));
    try {
      const real = path.join(tmp, "real-cli.js");
      fs.writeFileSync(real, "// stand-in\n");
      expect(isDirectExecution(real, pathToFileURL(real).href)).toBe(true);
      expect(isDirectExecution(path.join(tmp, "other.js"), pathToFileURL(real).href)).toBe(false);
      const link = path.join(tmp, "link-cli.js");
      try {
        fs.symlinkSync(real, link, "file");
      } catch {
        return;
      }
      expect(link).not.toBe(real);
      expect(isDirectExecution(link, pathToFileURL(real).href)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
