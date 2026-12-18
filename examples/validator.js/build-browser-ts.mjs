// Lithify mixed-mode harness for validator.js (Lithify's own file — not part
// of validator.js). Mirrors the repo's build-browser.mjs (rollup + babel
// preset-env, UMD, same banner), and additionally:
//   - strips TypeScript with @babel/preset-typescript,
//   - resolves extensionless relative imports to .js or .ts,
//   - uses src/index.ts as the entry if src/index.js was migrated.
// Run from the repository root.
import fs from "fs";
import path from "path";
import { rollup } from "rollup";
import { babel } from "@rollup/plugin-babel";
import babelPresetEnv from "@babel/preset-env";
import babelPresetTypescript from "@babel/preset-typescript";

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const input = fs.existsSync(path.join(root, "src/index.ts")) ? "src/index.ts" : "src/index.js";

const resolveJsOrTs = {
  name: "lithify-resolve-js-or-ts",
  resolveId(source, importer) {
    if (importer === undefined || !source.startsWith(".")) return null;
    const base = path.resolve(path.dirname(importer), source);
    if (path.extname(base) !== "") return null;
    for (const ext of [".js", ".ts"]) {
      if (fs.existsSync(base + ext)) return base + ext;
    }
    return null;
  },
};

rollup({
  input,
  plugins: [
    resolveJsOrTs,
    babel({
      extensions: [".js", ".ts"],
      presets: [
        [babelPresetEnv, { modules: false, targets: { node: "0.10", ie: "11" } }],
        babelPresetTypescript,
      ],
      babelHelpers: "bundled",
      babelrc: false,
    }),
  ],
})
  .then((bundle) =>
    bundle.write({
      file: "validator.js",
      format: "umd",
      name: pkg.name,
      banner: `/*!\n${String(fs.readFileSync(path.join(root, "LICENSE")))
        .trim()
        .split("\n")
        .map((l) => ` * ${l}`)
        .join("\n")}\n */`,
    }),
  )
  .catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
