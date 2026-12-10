import type { TaskCategory } from "../schemas/org.js";

export interface ClassificationResult {
  taskType: TaskCategory;
  confidence: "high" | "medium" | "low";
  matchedKeywords: string[];
}

const CATEGORY_KEYWORDS: Record<Exclude<TaskCategory, "general">, string[]> = {
  security_audit: [
    "security",
    "audit",
    "vulnerability",
    "cve",
    "xss",
    "sqli",
    "csrf",
    "injection",
    "rbac",
    "pentest",
    "sanitize",
    "hardening",
  ],
  planning: [
    "plan",
    "architect",
    "architecture",
    "strategy",
    "roadmap",
    "prd",
    "specification",
    "decompose",
    "adr",
    "design doc",
  ],
  bug_fix: [
    "fix",
    "bug",
    "error",
    "crash",
    "failing",
    "failed",
    "broken",
    "exception",
    "stack trace",
    "regression",
    "debug",
    "stuck",
  ],
  frontend: [
    "ui",
    "ux",
    "react",
    "css",
    "tailwind",
    "component",
    "button",
    "modal",
    "dashboard",
    "layout",
    "responsive",
    "html",
    "vite",
    "frontend",
  ],
  backend: [
    "api",
    "endpoint",
    "route",
    "database",
    "mongo",
    "mongoose",
    "redis",
    "schema",
    "migration",
    "query",
    "express",
    "jwt",
    "webhook",
    "backend",
    "server",
  ],
  docs: [
    "readme",
    "docs",
    "documentation",
    "explain",
    "summarize",
    "summary",
    "comment",
    "guide",
    "markdown",
    "understand",
  ],
};

export function classifyPromptTaskType(
  promptText: string,
  filePaths: string[] = []
): ClassificationResult {
  const lower = promptText.toLowerCase();
  const scores = new Map<Exclude<TaskCategory, "general">, string[]>();

  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS) as Array<
    [Exclude<TaskCategory, "general">, string[]]
  >) {
    const matched: string[] = [];
    for (const kw of keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) {
        matched.push(kw);
      }
    }
    if (matched.length > 0) {
      scores.set(category, matched);
    }
  }

  // Light file-path tie-breaker
  if (filePaths.some((p) => p.includes("client/")) && !scores.has("frontend")) {
    // only add as tie-breaker if no other keywords matched
    if (scores.size === 0) scores.set("frontend", ["client/"]);
  }
  if (filePaths.some((p) => p.includes("server/")) && !scores.has("backend")) {
    if (scores.size === 0) scores.set("backend", ["server/"]);
  }

  let bestCategory: TaskCategory = "general";
  let bestMatches: string[] = [];
  for (const [cat, matches] of scores.entries()) {
    if (matches.length > bestMatches.length) {
      bestCategory = cat;
      bestMatches = matches;
    }
  }

  const confidence: "high" | "medium" | "low" =
    bestMatches.length >= 2 ? "high" : bestMatches.length === 1 ? "medium" : "low";

  return {
    taskType: bestCategory,
    confidence,
    matchedKeywords: bestMatches,
  };
}
