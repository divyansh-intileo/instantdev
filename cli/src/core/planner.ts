import type { TaskPlan } from "@instantdev/shared";
import { apiRequest } from "./api.js";
import { collectWorkspaceContext } from "./context.js";
import { maskSecrets } from "./masking.js";
import { selectProviderAdapter } from "./providers.js";

export type DraftPlan = Omit<TaskPlan, "status" | "approvedBy" | "approvedAt">;

export function parseTaskPlan(rawText: string, fallbackTitle: string): DraftPlan {
  const jsonMatch = rawText.match(/```(?:json)?\s*\n([\s\S]*?)```/) ?? [null, rawText];
  const candidate = (jsonMatch[1] ?? rawText).trim();
  try {
    const parsed = JSON.parse(candidate) as Partial<DraftPlan>;
    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      return {
        summary: parsed.summary.trim(),
        goals: Array.isArray(parsed.goals) ? parsed.goals.map(String) : [],
        acceptanceCriteria: Array.isArray(parsed.acceptanceCriteria)
          ? parsed.acceptanceCriteria.map(String)
          : [],
        openQuestions: Array.isArray(parsed.openQuestions)
          ? parsed.openQuestions.map(String)
          : [],
        workPackages: Array.isArray(parsed.workPackages)
          ? parsed.workPackages.map((wp, idx) => ({
              id: String(wp.id || `WP-${idx + 1}`),
              title: String(wp.title || `Work package ${idx + 1}`),
              description: String(wp.description || ""),
              ownerRole: String(wp.ownerRole || "developer"),
              dependsOn: Array.isArray(wp.dependsOn) ? wp.dependsOn.map(String) : [],
              writeScope: Array.isArray(wp.writeScope) ? wp.writeScope.map(String) : [],
              acceptanceCriteria: Array.isArray(wp.acceptanceCriteria)
                ? wp.acceptanceCriteria.map(String)
                : [],
              status: "pending" as const,
            }))
          : [],
      };
    }
  } catch {
    // Fallback to text summary
  }

  return {
    summary: rawText.trim() || fallbackTitle,
    goals: [fallbackTitle],
    acceptanceCriteria: ["Relevant tests pass", "Changes verified independently"],
    openQuestions: [],
    workPackages: [
      {
        id: "WP-1",
        title: fallbackTitle.slice(0, 80),
        description: rawText.trim().slice(0, 400),
        ownerRole: "developer",
        dependsOn: [],
        writeScope: [],
        acceptanceCriteria: ["Tests pass"],
        status: "pending",
      },
    ],
  };
}

export async function generateAndSaveTaskPlan(params: {
  cwd: string;
  projectId: string;
  requestText: string;
  model: string;
  taskId?: string;
}): Promise<{ taskId: string; plan: DraftPlan }> {
  const { masked } = maskSecrets(params.requestText);
  const wsCtx = await collectWorkspaceContext(params.cwd, masked, { maxFiles: 4, maxChars: 12_000 });
  const adapter = selectProviderAdapter(params.model);

  const planningPrompt = [
    "Create a structured engineering execution plan for the following request.",
    "Return ONLY a JSON block in this exact format:",
    "```json",
    JSON.stringify(
      {
        summary: "Concise specification summary",
        goals: ["Goal 1"],
        acceptanceCriteria: ["Criterion 1"],
        openQuestions: [],
        workPackages: [
          {
            id: "WP-1",
            title: "Package title",
            description: "What to implement",
            ownerRole: "backend",
            dependsOn: [],
            writeScope: ["server/src/..."],
            acceptanceCriteria: ["Unit tests pass"],
          },
        ],
      },
      null,
      2
    ),
    "```",
    `Request: ${masked}`,
  ].join("\n");

  const res = await adapter.invoke({
    model: params.model,
    promptMasked: planningPrompt,
    contextSummary: wsCtx.workspaceContext,
  });

  const plan = parseTaskPlan(res.text, masked);
  let taskId = params.taskId;
  if (!taskId) {
    const created = await apiRequest<{ id: string }>("/v1/tasks", {
      method: "POST",
      body: {
        projectId: params.projectId,
        title: masked.slice(0, 120),
        spec: plan.summary,
      },
    });
    taskId = created.id;
  }

  await apiRequest(`/v1/tasks/${taskId}/plan`, {
    method: "POST",
    body: plan,
  });

  return { taskId, plan };
}
