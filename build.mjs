// Bundles src/ into dist/cli.js; npm dependencies stay external.
import { build } from "esbuild";
import { readFileSync, writeFileSync, rmSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync("src/version.ts", `// Replaced at build time from package.json.\nexport const VERSION = "${pkg.version}";\n`);
rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  packages: "external",
  logLevel: "warning",
  banner: { js: "#!/usr/bin/env node" },
});
console.log(`built tolla-pass ${pkg.version}`);
