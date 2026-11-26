import { build } from "esbuild";

// One ESM file. typescript stays an external, regular dependency.
await build({
  entryPoints: ["src/bin.ts"],
  outfile: "dist/bin.js",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  external: ["typescript"],
  legalComments: "none",
});
