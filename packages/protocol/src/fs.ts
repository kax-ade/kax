import { z } from "zod";
import { MachineId, RequestId } from "./primitives.js";

export const FsListDirCmd = z.object({
  type: z.literal("fs.listDir"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
});
export type FsListDirCmdMsg = z.infer<typeof FsListDirCmd>;

export const FsRootsCmd = z.object({
  type: z.literal("fs.roots"),
  machineId: MachineId,
  requestId: RequestId,
});
export type FsRootsCmdMsg = z.infer<typeof FsRootsCmd>;

export const FsEntry = z.object({
  name: z.string(),
  path: z.string(),
  isDir: z.boolean(),
});
export type FsEntry = z.infer<typeof FsEntry>;

export const FsListDirResult = z.object({
  type: z.literal("fs.listDir.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(FsEntry),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
});
export type FsListDirResultMsg = z.infer<typeof FsListDirResult>;

export const FsRoot = z.object({ name: z.string(), path: z.string() });
export type FsRoot = z.infer<typeof FsRoot>;

export const FsRootsResult = z.object({
  type: z.literal("fs.roots.result"),
  requestId: RequestId,
  machineId: MachineId,
  home: z.string(),
  roots: z.array(FsRoot),
  separator: z.string(),
  error: z.string().optional(),
});
export type FsRootsResultMsg = z.infer<typeof FsRootsResult>;
