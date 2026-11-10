import { z } from "./zod.js";
import { SessionId } from "./primitives.js";
import { TerminalId } from "./shell.js";

/** An explicit human action on a settled reply. IDs deduplicate retries for this daemon's lifetime. */
export const ReplyCommandRun = z.object({
  type: z.literal("reply.command.run"),
  runId: z.string().min(1).max(128),
  sessionId: SessionId,
  sourceId: z.string().min(1).max(512),
  command: z.string().min(1).max(8192),
});
export type ReplyCommandRunMsg = z.infer<typeof ReplyCommandRun>;
export const ReplyCommandAttach = z.object({
  type: z.literal("reply.command.attach"), runId: z.string().min(1).max(128),
});
export const ReplyCommandStop = z.object({
  type: z.literal("reply.command.stop"), runId: z.string().min(1).max(128),
});
export const ReplyCommandDetach = z.object({
  type: z.literal("reply.command.detach"), runId: z.string().min(1).max(128),
});
export const ReplyCommandInput = z.object({
  type: z.literal("reply.command.input"), runId: z.string().min(1).max(128),
  dataB64: z.string().max(65536),
});
export const ReplyCommandResize = z.object({
  type: z.literal("reply.command.resize"), runId: z.string().min(1).max(128),
  cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000),
});
export const ReplyCommandInfo = z.object({
  runId: z.string(), sessionId: SessionId, sourceId: z.string(), terminalId: TerminalId,
  command: z.string(), cwd: z.string(),
  status: z.enum(["running", "exited", "stopped"]),
  exitCode: z.number().int().optional(),
});
export type ReplyCommandInfo = z.infer<typeof ReplyCommandInfo>;
export const ReplyCommandState = z.object({
  type: z.literal("reply.command.state"), run: ReplyCommandInfo,
});
export const ReplyCommandError = z.object({
  type: z.literal("reply.command.error"), runId: z.string(), message: z.string(),
});
