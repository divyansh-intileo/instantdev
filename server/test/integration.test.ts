import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import request from "supertest";
import WebSocket from "ws";
import { resetEnvForTest } from "../src/config/env.js";
import { createApp } from "../src/app.js";
import { seedDefaultModels, TaskModel } from "../src/db/models.js";
import { createRedisClients } from "../src/lib/redis.js";
import { WsGateway } from "../src/ws/gateway.js";

let replSet: MongoMemoryReplSet;
let httpServer: http.Server;
let wsGateway: WsGateway;
let baseUrl: string;
let wsUrl: string;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const mongoUri = replSet.getUri();
  resetEnvForTest({
    NODE_ENV: "test",
    MONGO_URI: mongoUri,
    REDIS_URL: "memory",
    APP_URL: "http://localhost:5173",
  });
  await mongoose.connect(mongoUri);
  await seedDefaultModels();

  const redis = createRedisClients("memory");
  const app = createApp(redis);
  httpServer = http.createServer(app);
  wsGateway = new WsGateway(httpServer, redis);

  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
}, 60_000);

afterAll(async () => {
  await wsGateway?.close();
  httpServer?.close();
  await mongoose.disconnect();
  await replSet?.stop();
});

describe("@instantdev/server integration", () => {
  it("handles signup, CSRF protection, refresh rotation, and reuse detection", async () => {
    const agent = request.agent(baseUrl);
    const reg = await agent.post("/v1/auth/register").send({
      email: "alice@example.com",
      password: "super-secure-password-1",
      name: "Alice",
      orgName: "Alice Org",
    });
    expect(reg.status).toBe(201);
    const csrf1 = reg.body.csrfToken as string;
    expect(csrf1).toBeTruthy();

    // Mutating cookie request without X-CSRF fails
    const noCsrf = await agent.post("/v1/teams").send({ name: "Platform" });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe("AUTH_CSRF_INVALID");

    // With X-CSRF succeeds
    const withCsrf = await agent
      .post("/v1/teams")
      .set("X-CSRF", csrf1)
      .send({ name: "Platform" });
    expect(withCsrf.status).toBe(201);

    // Grab initial rt cookie before rotating
    const cookiesBefore = (reg.headers["set-cookie"] as unknown as string[]) ?? [];
    const oldRtCookie = cookiesBefore.find((c) => c.startsWith("rt="))!;

    // Refresh rotates token
    const ref1 = await agent.post("/v1/auth/refresh").set("X-CSRF", csrf1).send({});
    expect(ref1.status).toBe(200);

    // Presenting old rt again triggers reuse detection and revokes family
    const reuse = await request(baseUrl)
      .post("/v1/auth/refresh")
      .set("Cookie", oldRtCookie)
      .send({});
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe("AUTH_TOKEN_REUSE");
  });

  it("enforces tenant isolation across orgs and at Mongoose query layer", async () => {
    const agentA = request.agent(baseUrl);
    const regA = await agentA.post("/v1/auth/register").send({
      email: "org-a@example.com",
      password: "super-secure-password-a",
      name: "User A",
      orgName: "Org A",
    });
    const csrfA = regA.body.csrfToken as string;

    const teamsA = await agentA.get("/v1/teams");
    const teamAId = teamsA.body.teams[0].id as string;
    const projA = await agentA
      .post("/v1/projects")
      .set("X-CSRF", csrfA)
      .send({ name: "Repo A", teamId: teamAId });
    expect(projA.status).toBe(201);

    const taskA = await agentA
      .post("/v1/tasks")
      .set("X-CSRF", csrfA)
      .send({ projectId: projA.body.id, title: "Org A Secret Task" });
    expect(taskA.status).toBe(201);

    // Org B cannot read Org A's task
    const agentB = request.agent(baseUrl);
    await agentB.post("/v1/auth/register").send({
      email: "org-b@example.com",
      password: "super-secure-password-b",
      name: "User B",
      orgName: "Org B",
    });
    const readCrossTenant = await agentB.get(`/v1/tasks/${taskA.body.id}`);
    expect(readCrossTenant.status).toBe(404);

    // Mongoose plugin rejects queries without orgId
    await expect(TaskModel.find({}).lean()).rejects.toThrow(/TENANT_ISOLATION_VIOLATION/);
  });

  it("runs device flow, task lifecycle, WS replay, approvals, and device revocation", async () => {
    const webAgent = request.agent(baseUrl);
    const reg = await webAgent.post("/v1/auth/register").send({
      email: "dev@example.com",
      password: "super-secure-password-d",
      name: "Divyansh",
      orgName: "InstantDev",
    });
    const csrf = reg.body.csrfToken as string;

    // 1. CLI requests device code
    const dcRes = await request(baseUrl).post("/v1/auth/device/code").send({
      clientId: "cli",
      deviceName: "dev-laptop",
      os: "linux",
    });
    expect(dcRes.status).toBe(200);
    const { deviceCode, userCode } = dcRes.body;

    // Poll before approval -> authorization_pending
    const pendingRes = await request(baseUrl).post("/v1/auth/device/token").send({
      clientId: "cli",
      deviceCode,
    });
    expect(pendingRes.status).toBe(400);
    expect(pendingRes.body.error.code).toBe("authorization_pending");

    // Web user approves
    const appRes = await webAgent
      .post("/v1/auth/device/approve")
      .set("X-CSRF", csrf)
      .send({ userCode, approve: true });
    expect(appRes.status).toBe(200);

    // CLI polls and gets tokens
    const tokRes = await request(baseUrl).post("/v1/auth/device/token").send({
      clientId: "cli",
      deviceCode,
    });
    expect(tokRes.status).toBe(200);
    const cliToken = tokRes.body.accessToken as string;
    const deviceId = tokRes.body.deviceId as string;

    // 2. Create project & task via CLI bearer
    const teamsRes = await request(baseUrl)
      .get("/v1/teams")
      .set("Authorization", `Bearer ${cliToken}`);
    const teamId = teamsRes.body.teams[0].id as string;

    const projRes = await request(baseUrl)
      .post("/v1/projects")
      .set("Authorization", `Bearer ${cliToken}`)
      .send({ name: "instantdev-app", teamId });
    expect(projRes.status).toBe(201);

    const taskRes = await request(baseUrl)
      .post("/v1/tasks")
      .set("Authorization", `Bearer ${cliToken}`)
      .send({ projectId: projRes.body.id, title: "Add OTP resend limit" });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.id as string;

    // 3. Submit prompt -> ExecutionContract
    const promptRes = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/prompts`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        textMasked: "add OTP resend limit",
        promptHash: "a".repeat(32),
        cacheKey: "b".repeat(32),
        repoTreeHash: "c".repeat(32),
      });
    expect(promptRes.status).toBe(201);
    expect(promptRes.body.selectedModel).toBe("claude-sonnet-4-20250514");
    const promptId = promptRes.body.promptId as string;

    // 4. Ingest events (idempotent + seq)
    const evRes = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/events`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        events: [
          {
            type: "file.read",
            actor: { kind: "agent", id: "claude" },
            payload: { path: "src/auth/otp.ts" },
            idempotencyKey: "idem-key-1",
          },
          {
            type: "file.edited",
            actor: { kind: "agent", id: "claude" },
            payload: { path: "src/auth/otp.ts" },
            idempotencyKey: "idem-key-2",
          },
        ],
      });
    expect(evRes.status).toBe(201);
    expect(evRes.body.ingested).toBe(2);

    // 5. Connect WebSocket with lastSeq=1 and verify replay of seq 2 and 3
    const replayed: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(cliToken)}`);
      ws.on("open", () => {
        ws.send(JSON.stringify({ op: "sub", channel: `task:${taskId}`, lastSeq: 1 }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.op === "event") {
          replayed.push(msg.event.seq);
        }
        if (msg.op === "subscribed") {
          expect(msg.replayedCount).toBe(2);
          ws.close();
          resolve();
        }
      });
      ws.on("error", reject);
    });
    expect(replayed).toEqual([2, 3]);

    // 6. Record fileChanges & fetch grouped by prompt
    const fcRes = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/changes`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        changes: [
          { promptId, path: "src/auth/otp.ts", status: "modified", add: 12, del: 3 },
        ],
      });
    expect(fcRes.status).toBe(201);

    const byPromptRes = await request(baseUrl)
      .get(`/v1/tasks/${taskId}/changes?groupBy=prompt`)
      .set("Authorization", `Bearer ${cliToken}`);
    expect(byPromptRes.status).toBe(200);
    expect(byPromptRes.body.byPrompt[0].files[0].path).toBe("src/auth/otp.ts");

    // 6b. Store response cache & verify cache hit + savedTokens accounting
    const cacheStore = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/cache`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        cacheKey: "d".repeat(32),
        result: "Cached OTP answer",
        tokens: 150,
      });
    expect(cacheStore.status).toBe(201);

    const cachedPrompt = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/prompts`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        textMasked: "explain OTP resend",
        promptHash: "e".repeat(32),
        cacheKey: "d".repeat(32),
        repoTreeHash: "c".repeat(32),
      });
    expect(cachedPrompt.status).toBe(201);
    expect(cachedPrompt.body.cacheHit).toEqual({ result: "Cached OTP answer", savedTokens: 150 });

    const usageIngest = await request(baseUrl)
      .post("/v1/usage")
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        taskId,
        promptId: cachedPrompt.body.promptId,
        model: "claude-sonnet-4-20250514",
        tokens: { in: 0, out: 0, cached: 0 },
        costSource: "measured",
        savedTokens: { cacheHits: 150, contextPruning: 80, rolloverSummaries: 40 },
      });
    expect(usageIngest.status).toBe(201);

    const taskUsage = await request(baseUrl)
      .get(`/v1/usage/tasks/${taskId}`)
      .set("Authorization", `Bearer ${cliToken}`);
    expect(taskUsage.status).toBe(200);
    expect(taskUsage.body.savedTokens).toBe(270);

    // 6c. Policy-based prompt routing (autoRoute)
    const policyPut = await webAgent
      .put("/v1/policies")
      .set("X-CSRF", csrf)
      .send({
        scope: "org",
        rules: {
          allowedModels: ["claude-sonnet-4-20250514", "gemini-3.8-flash", "local-llama3"],
          taskRoutingRules: [
            { taskType: "frontend", preferredModel: "gemini-3.8-flash", allowCache: true },
            { taskType: "security_audit", preferredModel: "claude-sonnet-4-20250514", allowCache: false },
          ],
        },
      });
    expect(policyPut.status).toBe(200);

    const routedFrontend = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/prompts`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        textMasked: "update React dashboard modal CSS",
        promptHash: "f".repeat(32),
        cacheKey: "g".repeat(32),
        repoTreeHash: "c".repeat(32),
        autoRoute: true,
      });
    expect(routedFrontend.status).toBe(201);
    expect(routedFrontend.body.taskType).toBe("frontend");
    expect(routedFrontend.body.selectedModel).toBe("gemini-3.8-flash");
    expect(routedFrontend.body.routingReason).toContain("frontend");

    // 6d. Task plan creation & human approval
    const planCreate = await request(baseUrl)
      .post(`/v1/tasks/${taskId}/plan`)
      .set("Authorization", `Bearer ${cliToken}`)
      .send({
        summary: "Add OTP resend limit",
        goals: ["Prevent abuse"],
        acceptanceCriteria: ["429 after 3 tries"],
        openQuestions: [],
        workPackages: [
          {
            id: "WP-1",
            title: "Add Redis rate limiter",
            ownerRole: "backend",
            dependsOn: [],
            writeScope: ["server/src/modules/auth.ts"],
            acceptanceCriteria: ["Passes vitest"],
          },
        ],
      });
    expect(planCreate.status).toBe(201);
    expect(planCreate.body.plan.status).toBe("draft");

    const planApprove = await webAgent
      .post(`/v1/tasks/${taskId}/plan/approve`)
      .set("X-CSRF", csrf)
      .send({ decision: "approved" });
    expect(planApprove.status).toBe(200);
    expect(planApprove.body.plan.status).toBe("approved");

    // 7. Revoke device -> CLI bearer gets 401 AUTH_DEVICE_REVOKED
    const revRes = await webAgent
      .delete(`/v1/devices/${deviceId}`)
      .set("X-CSRF", csrf);
    expect(revRes.status).toBe(200);

    const afterRevoke = await request(baseUrl)
      .get("/v1/tasks")
      .set("Authorization", `Bearer ${cliToken}`);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.error.code).toBe("AUTH_DEVICE_REVOKED");
  });
});
