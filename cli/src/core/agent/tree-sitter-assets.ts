import fs from "node:fs/promises";
import { createRequire } from "node:module";

const resolve = createRequire(import.meta.url).resolve;

export function loadWasm(name: string): Promise<Uint8Array> {
  return fs.readFile(resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter${name ? "-" + name : ""}.wasm`));
}
