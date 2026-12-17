import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const resolve = createRequire(import.meta.url).resolve;

await build({
  entryPoints: ["src/bin/instantdev.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: "dist/instantdev.mjs",
  banner: { js: [
    'import { createRequire } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    'const require = createRequire(import.meta.url);',
    'const __filename = fileURLToPath(import.meta.url);',
  ].join(" ") },
  plugins: [{
    name: "embed-tree-sitter",
    setup(build) {
      build.onLoad({ filter: /[/\\]tree-sitter-assets\.ts$/ }, async () => {
        const files = ["", "javascript", "typescript", "tsx", "python", "go", "rust"];
        const assets = await Promise.all(files.map(async (name) => {
          const file = resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter${name ? "-" + name : ""}.wasm`);
          return [name, gzipSync(await fs.readFile(file)).toString("base64")];
        }));
        return { contents: `
          import { gunzipSync } from "node:zlib";
          const assets = ${JSON.stringify(Object.fromEntries(assets))};
          export async function loadWasm(name) {
            return gunzipSync(Buffer.from(assets[name], "base64"));
          }
        ` };
      });
    },
  }],
});
