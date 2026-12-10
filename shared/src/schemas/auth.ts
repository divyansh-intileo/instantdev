import { z } from "zod";
import { RoleSchema } from "../rbac/permissions.js";

export const RegisterSchema = z
  .object({
    email: z.string().email().max(254),
    password: z.string().min(10).max(128),
    name: z.string().min(1).max(120),
    orgName: z.string().min(1).max(120).optional(),
  })
  .strict();

export const LoginSchema = z
  .object({
    email: z.string().email(),
    password: z.string().min(1).max(128),
    totpCode: z.string().length(6).optional(),
  })
  .strict();

export const VerifyEmailSchema = z
  .object({
    token: z.string().min(16),
  })
  .strict();

export const DeviceCodeRequestSchema = z
  .object({
    clientId: z.literal("cli"),
    deviceName: z.string().min(1).max(120),
    os: z.string().min(1).max(60),
  })
  .strict();

export const DeviceCodeResponseSchema = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUri: z.string().url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});

export const DeviceTokenRequestSchema = z
  .object({
    clientId: z.literal("cli"),
    deviceCode: z.string().min(16),
    grantType: z
      .literal("urn:ietf:params:oauth:grant-type:device_code")
      .default("urn:ietf:params:oauth:grant-type:device_code"),
  })
  .strict();

export const DeviceApproveSchema = z
  .object({
    userCode: z.string().min(4).max(16),
    approve: z.boolean().default(true),
  })
  .strict();

export const DeviceTokenResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  tokenType: z.literal("Bearer"),
  expiresIn: z.number().int().positive(),
  deviceId: z.string(),
  user: z.object({
    id: z.string(),
    email: z.string().email(),
    name: z.string(),
    orgId: z.string(),
    role: RoleSchema,
  }),
  scopes: z.array(z.string()),
});

export type RegisterInput = z.infer<typeof RegisterSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type DeviceCodeRequest = z.infer<typeof DeviceCodeRequestSchema>;
export type DeviceCodeResponse = z.infer<typeof DeviceCodeResponseSchema>;
export type DeviceTokenRequest = z.infer<typeof DeviceTokenRequestSchema>;
export type DeviceTokenResponse = z.infer<typeof DeviceTokenResponseSchema>;
export type DeviceApproveInput = z.infer<typeof DeviceApproveSchema>;
