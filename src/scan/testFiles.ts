const TEST_FILE_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/i;
const TEST_DIR_NAMES: ReadonlySet<string> = new Set(["__tests__", "test", "tests"]);

/**
 * True for test files: `*.test.*` / `*.spec.*`, or any file inside a
 * `__tests__/`, `test/` or `tests/` directory.
 */
export function isTestFile(relPath: string): boolean {
  const segments = relPath.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (TEST_FILE_NAME.test(base)) return true;
  return segments.slice(0, -1).some((segment) => TEST_DIR_NAMES.has(segment));
}
