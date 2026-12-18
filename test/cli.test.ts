import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDirectExecution, main, parseArgs } from "../src/cli.ts";

let stdout: string;
let stderr: string;
let writeSpyOut: ReturnType<typeof vi.spyOn>;
let writeSpyErr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = "";
  stderr = "";
  writeSpyOut = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  writeSpyErr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("main: help and version", () => {
  it("--help with no command prints usage and exits 0", () => {
    expect(main(["--help"])).toBe(0);
    expect(stdout).toContain("Usage: lithify");
    expect(stderr).toBe("");
  });

  it("--version with no command prints the package version and exits 0", () => {
    expect(main(["--version"])).toBe(0);
    const pkg = JSON.parse(
      fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    expect(stdout).toBe(`lithify ${pkg.version}\n`);
    expect(stderr).toBe("");
  });

  it("no arguments prints usage and exits 1", () => {
    expect(main([])).toBe(1);
    expect(stdout).toContain("Usage: lithify");
  });

  it("help wins over other errors (unknown flag with --help still helps)", () => {
    expect(main(["--help", "--bogus"])).toBe(0);
    expect(stdout).toContain("Usage: lithify");
  });
});

describe("main: flag validation", () => {
  it("rejects an unknown flag with a clear error", () => {
    expect(main(["run", "repo", "--bogus"])).toBe(1);
    expect(stderr).toContain('unknown flag "--bogus"');
  });

  it("rejects an invalid --provider value", () => {
    expect(main(["run", "repo", "--provider", "gpt4"])).toBe(1);
    expect(stderr).toContain("--provider must be one of nexus, direct, mock");
  });

  it("rejects --provider with no value", () => {
    expect(main(["run", "repo", "--provider"])).toBe(1);
    expect(stderr).toContain('flag "--provider" requires a value');
  });

  it("accepts --provider=mock in the inline form", () => {
    expect(main(["run", "repo", "--provider=mock"])).toBe(0);
    expect(stdout).toContain("provider=mock");
  });

  it("rejects a non-numeric --limit", () => {
    expect(main(["run", "repo", "--limit", "all"])).toBe(1);
    expect(stderr).toContain("--limit must be a positive integer");
  });

  it("rejects --limit 0", () => {
    expect(main(["run", "repo", "--limit", "0"])).toBe(1);
    expect(stderr).toContain("--limit must be a positive integer");
  });

  it("rejects extra positional arguments", () => {
    expect(main(["run", "repo", "extra"])).toBe(1);
    expect(stderr).toContain("takes exactly one path argument");
  });
});

describe("main: --measure-baseline is a plain flag", () => {
  it("never swallows the repo path", () => {
    const parsed = parseArgs(["run", "fixtures/demo-js", "--measure-baseline"]);
    expect(parsed.command).toBe("run");
    expect(parsed.positional).toEqual(["fixtures/demo-js"]);
    expect(parsed.flags.get("measure-baseline")).toBe(true);
    // And end-to-end through main: the repo path is still the target.
    expect(main(["run", "fixtures/demo-js", "--measure-baseline"])).toBe(0);
    expect(stdout).toContain('"run fixtures/demo-js"');
  });

  it("sample size comes from config, not from a flag value", () => {
    // If a value follows, it must NOT be consumed by the flag — it becomes a
    // stray positional, which is a loud error rather than a silent swallow.
    expect(main(["run", "repo", "--measure-baseline", "10"])).toBe(1);
    expect(stderr).toContain("takes exactly one path argument");
  });
});

describe("main: commands", () => {
  it("requires a path for every command", () => {
    for (const command of ["scan", "recipe", "run", "replay", "report"]) {
      stdout = "";
      stderr = "";
      expect(main([command])).toBe(1);
      expect(stderr).toContain(`${command} requires a path argument`);
    }
  });

  it("rejects an unknown command", () => {
    expect(main(["migrate", "repo"])).toBe(1);
    expect(stderr).toContain('unknown command "migrate"');
  });

  it("scan works end to end on a copy of the fixture repo", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-cli-scan-"));
    try {
      const repo = path.join(tmp, "demo-js");
      fs.cpSync(
        path.resolve("fixtures/demo-js"),
        repo,
        { recursive: true },
      );
      expect(main(["scan", repo])).toBe(0);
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
      // Direct invocation of the real file always matches.
      expect(isDirectExecution(real, pathToFileURL(real).href)).toBe(true);
      // A different file does not.
      expect(isDirectExecution(path.join(tmp, "other.js"), pathToFileURL(real).href)).toBe(false);
      // Through a symlink, the raw paths differ but the real paths match.
      const link = path.join(tmp, "link-cli.js");
      try {
        fs.symlinkSync(real, link, "file");
      } catch {
        // Symlinks need privileges on some Windows setups; the plain-path
        // comparison above already covers the matching logic.
        return;
      }
      expect(link).not.toBe(real);
      expect(isDirectExecution(link, pathToFileURL(real).href)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
