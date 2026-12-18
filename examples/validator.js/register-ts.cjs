// Lithify mixed-mode test harness for validator.js (Lithify's own file — not
// part of validator.js). Same @babel/register transform the repo's own test
// script uses (its .babelrc: preset-env + add-module-exports), plus
// @babel/preset-typescript and the .ts extension, so migrated .ts sources run
// alongside unmigrated .js sources. Test files themselves are unchanged.
require("@babel/register")({
  extensions: [".js", ".jsx", ".es6", ".es", ".mjs", ".ts"],
  presets: ["@babel/preset-typescript"],
});
