import { z } from "zod";

export const WsClientMessageSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("sub"),
    channel: z.string().min(1),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal("unsub"),
    channel: z.string().min(1),
  }),
  z.object({
    op: z.literal("ack"),
    commandId: z.string().min(1),
  }),
  z.object({
    op: z.literal("ping"),
  }),
]);

export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("subscribed"),
    channel: z.string(),
    replayedCount: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal("event"),
    channel: z.string(),
    event: z.record(z.unknown()),
  }),
  z.object({
    op: z.literal("command"),
    channel: z.string(),
    command: z.object({
      id: z.string(),
      taskId: z.string(),
      type: z.string(),
      payload: z.record(z.unknown()),
      issuedBy: z.string(),
    }),
  }),
  z.object({
    op: z.literal("pong"),
  }),
  z.object({
    op: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);

export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;
