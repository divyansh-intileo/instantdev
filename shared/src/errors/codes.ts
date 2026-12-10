import { z } from "zod";

export const ErrorCode = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  AUTH_REQUIRED: "AUTH_REQUIRED",
  AUTH_INVALID_CREDENTIALS: "AUTH_INVALID_CREDENTIALS",
  AUTH_TOKEN_EXPIRED: "AUTH_TOKEN_EXPIRED",
  AUTH_TOKEN_REUSE: "AUTH_TOKEN_REUSE",
  AUTH_MFA_REQUIRED: "AUTH_MFA_REQUIRED",
  AUTH_CSRF_INVALID: "AUTH_CSRF_INVALID",
  AUTH_DEVICE_REVOKED: "AUTH_DEVICE_REVOKED",
  DEVICE_AUTHORIZATION_PENDING: "authorization_pending",
  DEVICE_SLOW_DOWN: "slow_down",
  DEVICE_ACCESS_DENIED: "access_denied",
  DEVICE_EXPIRED_TOKEN: "expired_token",
  RBAC_FORBIDDEN: "RBAC_FORBIDDEN",
  TENANT_MISMATCH: "TENANT_MISMATCH",
  POLICY_DENIED: "POLICY_DENIED",
  BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
  RATE_LIMITED: "RATE_LIMITED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  SEQ_GAP: "SEQ_GAP",
  MODEL_LIMIT_REACHED: "MODEL_LIMIT_REACHED",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
  APPROVAL_REJECTED: "APPROVAL_REJECTED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.unknown().optional(),
  }),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
