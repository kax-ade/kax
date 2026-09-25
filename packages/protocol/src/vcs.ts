import { z } from "zod";
import { ProjectId, WorktreeId, MachineId, Timestamp } from "./primitives.js";

export const VcsIsolation = z.enum(["worktree", "workspace", "checkout", "clone", "none"]);
export type VcsIsolation = z.infer<typeof VcsIsolation>;

export const VcsCapabilities = z.object({
  isolation: VcsIsolation,
  branches: z.boolean(),
  aheadBehind: z.boolean(),
  merge: z.boolean(),
  fileStatus: z.boolean(),
  stage: z.boolean(),
  needsConnection: z.boolean(),
});
export type VcsCapabilities = z.infer<typeof VcsCapabilities>;

export const VcsDescriptor = z.object({
  kind: z.string(),                 // "git" | "perforce" | "none" | ...
  capabilities: VcsCapabilities,
  refKind: z.string(),              // UI label: "branch" | "stream"
  config: z.unknown().optional(),   // provider-defined (e.g. p4 connection)
});
export type VcsDescriptor = z.infer<typeof VcsDescriptor>;

export const VcsHealth = z.enum(["ok", "unreachable", "unauthenticated"]);
export type VcsHealth = z.infer<typeof VcsHealth>;

export const ProjectInfo = z.object({
  projectId: ProjectId,
  machineId: MachineId,
  name: z.string().min(1),
  path: z.string().min(1),
  vcs: VcsDescriptor,
  defaultRef: z.string().optional(),
  health: VcsHealth.default("ok"),
  /**
   * The project this folder is **filed under**, in the local workspace — absent for a folder that is
   * its own project, which is every folder until someone adds it to another (#914).
   *
   * A local project is a root folder plus every folder filed under it; the daemon's registry keeps
   * the tree one level deep and is the single writer of it, so "one folder, one project" holds here
   * the way the relay's unique index makes it hold in a shared workspace. Shared workspaces ignore
   * it: there an org project is the grouping.
   */
  parentProjectId: ProjectId.optional(),
});
export type ProjectInfo = z.infer<typeof ProjectInfo>;

export const WorktreeState = z.enum(["clean", "dirty", "conflict"]);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const WorktreeStatus = z.object({
  state: WorktreeState,
  changedFiles: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative().optional(),
  behind: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatus>;

export const WorktreeInfo = z.object({
  worktreeId: WorktreeId,
  projectId: ProjectId,
  ref: z.string().min(1),
  path: z.string().min(1),
  isPrimary: z.boolean(),
  status: WorktreeStatus,
  /**
   * When a session last did anything in this checkout — **absent when no session ever has**.
   *
   * The daemon answers it by joining its worktree listing against its session roster and taking the
   * newest `modifiedAt` (`startedAt` for a session that has emitted nothing) of the sessions that
   * belong here. So it dates a *person's* work, not the directory: a build that rewrites `target/`
   * does not move it, and neither does listing the worktree again.
   *
   * Optional because the common case has no honest answer. Most worktrees have never had a session
   * in them, and the field used to be stamped with the daemon's clock at the moment the struct was
   * built — so every worktree always read "now", which is exactly the value a staleness or cleanup
   * heuristic must never be handed (#367). Omission says "nothing known"; a caller that wants a
   * fallback picks one deliberately rather than being lied to.
   *
   * **The relaxation is one-directional on the wire.** A new client reads an old daemon's value
   * fine, but an old *client* — one whose copy of this schema still requires the field — drops the
   * whole enclosing `worktree.list.result`, because `decodeDaemonEvent` is a `safeParse` and a
   * failure is a silent drop. That is the same skew every schema change here carries and the
   * handshake in `version.ts` is what governs it; `PROTOCOL_VERSION` is deliberately not bumped,
   * matching the twenty schema changes before this one while the protocol is 0.x and the daemon
   * ships bundled with the app.
   */
  lastActivityAt: Timestamp.optional(),
});
export type WorktreeInfo = z.infer<typeof WorktreeInfo>;

export const FileEntryStatus = z.enum([
  "modified", "added", "untracked", "deleted", "renamed", "conflicted", "clean",
]);
export type FileEntryStatus = z.infer<typeof FileEntryStatus>;

export const FileStatusEntry = z.object({
  path: z.string(),
  status: FileEntryStatus,
});
export type FileStatusEntry = z.infer<typeof FileStatusEntry>;
