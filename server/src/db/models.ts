import mongoose, { Schema } from "mongoose";

function tenantIsolationPlugin(schema: Schema) {
  if (!schema.path("orgId")) return;
  const enforceOrgId = function (this: mongoose.Query<unknown, unknown>) {
    const filter = this.getFilter();
    const opts = this.getOptions();
    if (opts?.skipTenantCheck) return;
    if (!filter.orgId) {
      throw new Error("TENANT_ISOLATION_VIOLATION: orgId filter is required on tenant-scoped query");
    }
  };
  schema.pre("find", enforceOrgId);
  schema.pre("findOne", enforceOrgId);
  schema.pre("countDocuments", enforceOrgId);
  schema.pre("updateOne", enforceOrgId);
  schema.pre("deleteOne", enforceOrgId);
}

const UserSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, required: true },
    passwordHash: { type: String, required: true },
    emailVerified: { type: Boolean, default: false },
    emailVerifyTokenHash: { type: String },
    mfa: {
      enabled: { type: Boolean, default: false },
      secret: { type: String },
      recoveryCodeHashes: [{ type: String }],
    },
    oidcSubjects: [{ provider: String, sub: String }],
    status: { type: String, enum: ["active", "locked", "disabled"], default: "active" },
  },
  { timestamps: true }
);
UserSchema.index({ email: 1 }, { unique: true });

const OrgSchema = new Schema(
  {
    name: { type: String, required: true },
    slug: { type: String, required: true },
    plan: { type: String, default: "free" },
    settings: { type: Schema.Types.Mixed, default: {} },
    ssoConfig: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
OrgSchema.index({ slug: 1 }, { unique: true });

const MembershipSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    role: {
      type: String,
      enum: ["owner", "admin", "team_lead", "developer", "auditor", "viewer"],
      required: true,
    },
    teamIds: [{ type: Schema.Types.ObjectId, ref: "Team" }],
  },
  { timestamps: true }
);
MembershipSchema.index({ orgId: 1, userId: 1 }, { unique: true });

const TeamSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    name: { type: String, required: true },
    budget: {
      tokens: { type: Number, default: 1_000_000 },
      usd: { type: Number, default: 100 },
      period: { type: String, enum: ["daily", "weekly", "monthly"], default: "monthly" },
    },
  },
  { timestamps: true }
);
TeamSchema.index({ orgId: 1, name: 1 }, { unique: true });
TeamSchema.plugin(tenantIsolationPlugin);

const InviteSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    email: { type: String, required: true, lowercase: true },
    role: { type: String, required: true },
    teamIds: [{ type: Schema.Types.ObjectId, ref: "Team" }],
    tokenHash: { type: String, required: true },
    acceptedAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
InviteSchema.index({ tokenHash: 1 });
InviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
InviteSchema.plugin(tenantIsolationPlugin);

const SessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    familyId: { type: String, required: true },
    tokenHash: { type: String, required: true },
    usedAt: { type: Date },
    revokedAt: { type: Date },
    deviceId: { type: Schema.Types.ObjectId, ref: "Device" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
SessionSchema.index({ tokenHash: 1 });
SessionSchema.index({ familyId: 1 });
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const DeviceSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true },
    os: { type: String, required: true },
    lastSeenAt: { type: Date, default: Date.now },
    revokedAt: { type: Date },
  },
  { timestamps: true }
);
DeviceSchema.index({ userId: 1, revokedAt: 1 });
DeviceSchema.plugin(tenantIsolationPlugin);

const DeviceCodeSchema = new Schema(
  {
    codeHash: { type: String, required: true },
    userCode: { type: String, required: true },
    deviceName: { type: String, required: true },
    os: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    orgId: { type: Schema.Types.ObjectId, ref: "Org" },
    deviceId: { type: Schema.Types.ObjectId, ref: "Device" },
    status: {
      type: String,
      enum: ["pending", "approved", "denied", "consumed"],
      default: "pending",
    },
    lastPollAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
DeviceCodeSchema.index({ userCode: 1 });
DeviceCodeSchema.index({ codeHash: 1 });
DeviceCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const ProjectSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    teamId: { type: Schema.Types.ObjectId, ref: "Team", required: true },
    name: { type: String, required: true },
    repo: {
      provider: { type: String, default: "github" },
      remoteId: { type: String, default: "" },
    },
    policyId: { type: Schema.Types.ObjectId, ref: "Policy" },
  },
  { timestamps: true }
);
ProjectSchema.index({ orgId: 1, teamId: 1 });
ProjectSchema.plugin(tenantIsolationPlugin);

const TaskSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true },
    status: { type: String, default: "queued" },
    spec: { type: String, default: "" },
    plan: { type: Schema.Types.Mixed },
    branch: { type: String },
    baseCommit: { type: String },
    pullRequest: {
      url: { type: String },
      number: { type: Number },
      branch: { type: String },
      baseBranch: { type: String },
      createdAt: { type: Date },
    },
    runner: {
      deviceId: { type: Schema.Types.ObjectId, ref: "Device" },
      leaseExpiresAt: { type: Date },
      fence: { type: Number, default: 0 },
    },
    lastSeq: { type: Number, default: 0 },
    lastPromptSeq: { type: Number, default: 0 },
  },
  { timestamps: true }
);
TaskSchema.index({ orgId: 1, projectId: 1, status: 1, updatedAt: -1 });
TaskSchema.plugin(tenantIsolationPlugin);

const PromptSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    seq: { type: Number, required: true },
    textMasked: { type: String, required: true },
    secretsMaskedCount: { type: Number, default: 0 },
    promptHash: { type: String, required: true },
    cacheKey: { type: String, required: true },
    modelRef: { type: String, required: true },
    usage: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, default: "running" },
    rolledBackAt: { type: Date },
  },
  { timestamps: true }
);
PromptSchema.index({ taskId: 1, seq: 1 }, { unique: true });
PromptSchema.index({ orgId: 1, cacheKey: 1 });
PromptSchema.plugin(tenantIsolationPlugin);

const FileChangeSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
    promptId: { type: Schema.Types.ObjectId, ref: "Prompt", required: true },
    path: { type: String, required: true },
    status: { type: String, enum: ["added", "modified", "deleted", "renamed"], required: true },
    add: { type: Number, default: 0 },
    del: { type: Number, default: 0 },
    preHash: { type: String },
    postHash: { type: String },
    diffRef: { type: String },
  },
  { timestamps: true }
);
FileChangeSchema.index({ taskId: 1, promptId: 1 });
FileChangeSchema.index({ orgId: 1, path: 1 });
FileChangeSchema.plugin(tenantIsolationPlugin);

const EventSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true, index: true },
  taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
  seq: { type: Number, required: true },
  type: { type: String, required: true },
  actor: {
    kind: { type: String, enum: ["user", "agent", "system"], required: true },
    id: { type: String, required: true },
    label: { type: String },
  },
  payload: { type: Schema.Types.Mixed, default: {} },
  prevHash: { type: String, required: true },
  hash: { type: String, required: true },
  idempotencyKey: { type: String },
  at: { type: Date, default: Date.now },
});
EventSchema.index({ taskId: 1, seq: 1 }, { unique: true });
EventSchema.index({ taskId: 1, idempotencyKey: 1 }, { unique: true, sparse: true });
EventSchema.plugin(tenantIsolationPlugin);

const ApprovalSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
    promptId: { type: Schema.Types.ObjectId, ref: "Prompt" },
    action: { type: String, required: true },
    risk: { type: String, required: true },
    scope: { type: String, default: "" },
    status: { type: String, enum: ["pending", "approved", "rejected", "expired"], default: "pending" },
    decidedBy: { type: Schema.Types.ObjectId, ref: "User" },
    decidedVia: { type: String, enum: ["cli", "web"] },
    reason: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
ApprovalSchema.index({ orgId: 1, status: 1, createdAt: -1 });
ApprovalSchema.plugin(tenantIsolationPlugin);

const PolicySchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    scope: { type: String, enum: ["org", "team", "project"], default: "org" },
    scopeId: { type: String },
    rules: { type: Schema.Types.Mixed, required: true },
    version: { type: Number, required: true, default: 1 },
  },
  { timestamps: true }
);
PolicySchema.index({ orgId: 1, scope: 1, version: -1 });
PolicySchema.plugin(tenantIsolationPlugin);

const ModelResourceSchema = new Schema(
  {
    provider: { type: String, required: true },
    model: { type: String, required: true },
    limits: {
      contextWindow: { type: Number, default: 200_000 },
      rpm: { type: Number, default: 60 },
      tpm: { type: Number, default: 100_000 },
    },
    declaredPricing: {
      inPerMillionUsd: { type: Number, required: true },
      outPerMillionUsd: { type: Number, required: true },
      cachedPerMillionUsd: { type: Number, default: 0 },
      version: { type: String, default: "2026-11" },
    },
    health: { type: String, enum: ["healthy", "degraded", "unavailable"], default: "healthy" },
    approved: { type: Boolean, default: true },
  },
  { timestamps: true }
);
ModelResourceSchema.index({ provider: 1, model: 1 }, { unique: true });

const UsageRecordSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
  teamId: { type: Schema.Types.ObjectId, ref: "Team" },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
  promptId: { type: Schema.Types.ObjectId, ref: "Prompt", required: true },
  model: { type: String, required: true },
  tokens: {
    in: { type: Number, default: 0 },
    out: { type: Number, default: 0 },
    cached: { type: Number, default: 0 },
  },
  costUsd: { type: Number, default: 0 },
  costSource: { type: String, enum: ["measured", "estimated", "unavailable"], default: "measured" },
  savedTokens: {
    cacheHits: { type: Number, default: 0 },
    contextPruning: { type: Number, default: 0 },
    rolloverSummaries: { type: Number, default: 0 },
  },
  at: { type: Date, default: Date.now },
});
UsageRecordSchema.index({ orgId: 1, teamId: 1, at: -1 });
UsageRecordSchema.index({ userId: 1, at: -1 });
UsageRecordSchema.plugin(tenantIsolationPlugin);

const ResponseCacheSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
  cacheKey: { type: String, required: true },
  resultRef: { type: Schema.Types.Mixed, required: true },
  tokens: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
});
ResponseCacheSchema.index({ orgId: 1, cacheKey: 1 }, { unique: true });
ResponseCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
ResponseCacheSchema.plugin(tenantIsolationPlugin);

const CommandSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    taskId: { type: Schema.Types.ObjectId, ref: "Task", required: true },
    type: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    issuedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    ackAt: { type: Date },
  },
  { timestamps: true }
);
CommandSchema.index({ taskId: 1, ackAt: 1 });
CommandSchema.plugin(tenantIsolationPlugin);

const AuditLogSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
  actor: { type: String, required: true },
  action: { type: String, required: true },
  resource: { type: String, required: true },
  ip: { type: String, default: "" },
  outcome: { type: String, enum: ["allow", "deny", "success", "failure"], required: true },
  hash: { type: String, required: true },
  at: { type: Date, default: Date.now },
});
AuditLogSchema.index({ orgId: 1, at: -1 });
AuditLogSchema.plugin(tenantIsolationPlugin);

const NotificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, required: true },
    taskId: { type: Schema.Types.ObjectId, ref: "Task" },
    message: { type: String, required: true },
    readAt: { type: Date },
  },
  { timestamps: true }
);
NotificationSchema.index({ userId: 1, readAt: 1, createdAt: -1 });

const MemoryItemSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: "Org", required: true },
    scope: { type: String, enum: ["org", "project"], default: "project" },
    projectId: { type: Schema.Types.ObjectId, ref: "Project" },
    kind: {
      type: String,
      enum: ["convention", "architecture", "gotcha", "runbook"],
      default: "convention",
    },
    title: { type: String, required: true },
    content: { type: String, required: true },
    tags: [{ type: String }],
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "stale"],
      default: "pending",
    },
    retrievalMode: { type: String, enum: ["lexical"], default: "lexical" },
    provenance: {
      taskId: { type: Schema.Types.ObjectId, ref: "Task" },
      promptId: { type: Schema.Types.ObjectId, ref: "Prompt" },
      sourcePath: { type: String },
      proposedBy: { type: Schema.Types.ObjectId, ref: "User" },
      note: { type: String },
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    approvedAt: { type: Date },
    rejectedBy: { type: Schema.Types.ObjectId, ref: "User" },
    rejectedAt: { type: Date },
    decisionReason: { type: String },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date },
  },
  { timestamps: true }
);
MemoryItemSchema.index({ orgId: 1, scope: 1, projectId: 1, status: 1, updatedAt: -1 });
MemoryItemSchema.index({ title: "text", content: "text", tags: "text" });
MemoryItemSchema.plugin(tenantIsolationPlugin);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDoc = Record<string, any>;

function model(name: string, schema: Schema): mongoose.Model<AnyDoc> {
  return (mongoose.models[name] as mongoose.Model<AnyDoc>) ?? mongoose.model<AnyDoc>(name, schema);
}

export const UserModel = model("User", UserSchema);
export const OrgModel = model("Org", OrgSchema);
export const MembershipModel = model("Membership", MembershipSchema);
export const TeamModel = model("Team", TeamSchema);
export const InviteModel = model("Invite", InviteSchema);
export const SessionModel = model("Session", SessionSchema);
export const DeviceModel = model("Device", DeviceSchema);
export const DeviceCodeModel = model("DeviceCode", DeviceCodeSchema);
export const ProjectModel = model("Project", ProjectSchema);
export const TaskModel = model("Task", TaskSchema);
export const PromptModel = model("Prompt", PromptSchema);
export const FileChangeModel = model("FileChange", FileChangeSchema);
export const EventModel = model("Event", EventSchema);
export const ApprovalModel = model("Approval", ApprovalSchema);
export const PolicyModel = model("Policy", PolicySchema);
export const ModelResourceModel = model("ModelResource", ModelResourceSchema);
export const UsageRecordModel = model("UsageRecord", UsageRecordSchema);
export const ResponseCacheModel = model("ResponseCache", ResponseCacheSchema);
export const CommandModel = model("Command", CommandSchema);
export const AuditLogModel = model("AuditLog", AuditLogSchema);
export const NotificationModel = model("Notification", NotificationSchema);
export const MemoryItemModel = model("MemoryItem", MemoryItemSchema);

export async function seedDefaultModels(): Promise<void> {
  const defaults = [
    {
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      limits: { contextWindow: 200_000, rpm: 60, tpm: 120_000 },
      declaredPricing: { inPerMillionUsd: 3, outPerMillionUsd: 15, cachedPerMillionUsd: 0.3, version: "2026-11" },
      health: "healthy",
      approved: true,
    },
    {
      provider: "antigravity",
      model: "antigravity-coding-1",
      limits: { contextWindow: 256_000, rpm: 60, tpm: 150_000 },
      declaredPricing: { inPerMillionUsd: 2, outPerMillionUsd: 10, cachedPerMillionUsd: 0.2, version: "2026-11" },
      health: "healthy",
      approved: true,
    },
    {
      provider: "gemini",
      model: "gemini-2.5-flash",
      limits: { contextWindow: 1_000_000, rpm: 60, tpm: 1_000_000 },
      declaredPricing: { inPerMillionUsd: 0.15, outPerMillionUsd: 0.6, cachedPerMillionUsd: 0.04, version: "2026-11" },
      health: "healthy",
      approved: true,
    },
    {
      provider: "gemini",
      model: "gemini-3.8-flash",
      limits: { contextWindow: 1_000_000, rpm: 60, tpm: 1_000_000 },
      declaredPricing: { inPerMillionUsd: 0.15, outPerMillionUsd: 0.6, cachedPerMillionUsd: 0.04, version: "2026-11" },
      health: "healthy",
      approved: true,
    },
    {
      provider: "local-llm",
      model: "local-llama3",
      limits: { contextWindow: 32_768, rpm: 1000, tpm: 1_000_000 },
      declaredPricing: { inPerMillionUsd: 0, outPerMillionUsd: 0, cachedPerMillionUsd: 0, version: "2026-11" },
      health: "healthy",
      approved: true,
    },
  ];
  for (const m of defaults) {
    await ModelResourceModel.updateOne(
      { provider: m.provider, model: m.model },
      { $setOnInsert: m },
      { upsert: true }
    );
  }
}
