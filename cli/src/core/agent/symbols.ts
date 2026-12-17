import path from "node:path";
import { z } from "zod";
import type { Language, Node } from "@vscode/tree-sitter-wasm";
import { maskSecrets } from "../masking.js";
import { loadWasm } from "./tree-sitter-assets.js";

const kinds = ["function", "method", "class", "interface", "type", "enum", "namespace", "variable"] as const;
export const symbolKind = z.enum(kinds);
export const symbolSchema = z.object({
  name: z.string().min(1).max(200),
  kind: symbolKind,
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type CodeSymbol = z.infer<typeof symbolSchema>;

const supported = new Map([
  [".js", "javascript"], [".jsx", "javascript"], [".mjs", "javascript"], [".cjs", "javascript"],
  [".ts", "typescript"], [".mts", "typescript"], [".cts", "typescript"], [".tsx", "tsx"],
  [".py", "python"], [".go", "go"], [".rs", "rust"],
]);

export function symbolLanguage(file: string) {
  return supported.get(path.extname(file).toLowerCase());
}

type Kind = CodeSymbol["kind"];
type Declarations = Record<string, Kind>;

const javascript: Declarations = {
  function_declaration: "function", generator_function_declaration: "function",
  method_definition: "method", class_declaration: "class", variable_declarator: "variable",
};
const typescript: Declarations = {
  ...javascript,
  abstract_class_declaration: "class", interface_declaration: "interface", type_alias_declaration: "type",
  enum_declaration: "enum", internal_module: "namespace", function_signature: "function",
  method_signature: "method", abstract_method_signature: "method",
};
const declarations = new Map<string, Declarations>([
  ["javascript", javascript], ["typescript", typescript], ["tsx", typescript],
  ["python", { function_definition: "function", class_definition: "class" }],
  ["go", { function_declaration: "function", method_declaration: "method", type_spec: "type", type_alias: "type", const_spec: "variable", var_spec: "variable" }],
  ["rust", { function_item: "function", struct_item: "type", enum_item: "enum", trait_item: "interface", type_item: "type", const_item: "variable", static_item: "variable", mod_item: "namespace" }],
]);

let runtime: Promise<typeof import("@vscode/tree-sitter-wasm")> | undefined;
function loadRuntime() {
  runtime ??= (async () => {
    // The package exports a CommonJS object. Node and the standalone bundle
    // both expose that object through the dynamic import's default export.
    const bindings = (await import("@vscode/tree-sitter-wasm")).default;
    const options = { wasmBinary: await loadWasm(""), locateFile: (file: string) => file };
    await bindings.Parser.init(options);
    return bindings;
  })().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}
const grammars = new Map<string, Promise<Language>>();

function definition(node: Node, rules: Declarations): CodeSymbol | undefined {
  if (!Object.hasOwn(rules, node.type)) return;
  let kind = rules[node.type]!;
  const name = node.childForFieldName("name");
  if (!name || name.isMissing || name.hasError || name.endIndex - name.startIndex > 200) return;
  const text = name.text;
  // Exclude destructuring patterns, computed names, and masked credentials.
  if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(text) || maskSecrets(text).count) return;
  if (node.type === "variable_declarator") {
    const value = node.childForFieldName("value")?.type;
    if (value === "arrow_function" || value === "function_expression" || value === "generator_function") kind = "function";
    if (value === "class") kind = "class";
  }
  if (node.type === "function_definition" && node.parent?.parent?.type === "class_definition") {
    kind = "method";
  }
  return {
    name: text, kind, line: name.startPosition.row + 1,
    column: name.startPosition.column + 1, endLine: node.endPosition.row + 1,
  };
}

export async function extractSymbols(language: string, source: string, signal: AbortSignal) {
  const rules = declarations.get(language);
  if (!rules) throw new Error("Unsupported symbol language.");
  signal.throwIfAborted();
  const { Parser, Language } = await loadRuntime();
  let grammar = grammars.get(language);
  if (!grammar) {
    grammar = loadWasm(language).then((wasm) => Language.load(wasm)).catch((error: unknown) => {
      grammars.delete(language);
      throw error;
    });
    grammars.set(language, grammar);
  }
  const loaded = await grammar;
  signal.throwIfAborted();
  const parser = new Parser();
  try {
    parser.setLanguage(loaded);
    const deadline = performance.now() + 500;
    const tree = parser.parse(source, null, {
      progressCallback: () => signal.aborted || performance.now() > deadline,
    });
    try {
      signal.throwIfAborted();
      if (!tree) return null;
      const symbols: CodeSymbol[] = [];
      const cursor = tree.walk();
      try {
        do {
          signal.throwIfAborted();
          const node = cursor.currentNode;
          const symbol = definition(node, rules);
          if (symbol) symbols.push(symbol);
          if (symbols.length === 1000) return { symbols, limited: true };
          if (cursor.gotoFirstChild()) continue;
          while (!cursor.gotoNextSibling()) {
            if (!cursor.gotoParent()) return { symbols, limited: false };
          }
        } while (true);
      } finally {
        cursor.delete();
      }
    } finally {
      tree?.delete();
    }
  } finally {
    parser.delete();
  }
}
