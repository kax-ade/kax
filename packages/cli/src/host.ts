import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  AdapterRegistry,
  GitProvider,
  JsonProjectStore,
  FsAuthorizer,
  FsManager,
  fsRootsFrom,
  localOwnerRoleResolver,
  ClaudeLiveness,
  CodexLiveness,
  MirrorDiscovery,
  NoneProvider,
  PerforceProvider,
  ProjectManager,
  SessionManager,
  ShellManager,
  ShellProcessRegistry,
  SqliteConversationStore,
  TranscriptVault,
  VcsRegistry,
  VendorLiveness,
  type AdapterAdvertisement,
  type ConversationStore,
  type LivenessProbe,
  type SessionKeyStore,
  type SessionManagerArchiveDeps,
} from "cadred";
import { ClaudeAdapter, ClaudePtyAdapter, CodexSdkAdapter, CodexAppServerAdapter, ClaudeTailAdapter, loadNodePty, locateClaude, CodexTailAdapter, locateCodex } from "@cadre/adapter";
import type { Vendor } from "@cadre/protocol";
import { defaultConfigDir } from "./pair.js";

/**
 * Registry with the real adapters. Constructing them has no side effects (no session is started).
 *
 * The `pty` adapter is registered **only if `node-pty` actually loads**, and that probe is deliberate
 * rather than lazy. Its presence is what makes `mode: "pty"` a legal rebind destination, and a T1
 * rebind stops the running agent *before* it starts the replacement — so an adapter that fails at
 * `start()` on a machine with no addon would kill the conversation it was asked to move. Probing here
 * turns that into an upfront "mode pty has no adapter on this daemon", which is both true and cheap:
 * `node-pty` ships prebuilds for darwin and win32, so the load is a `require` of an existing binary.
 */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
  try {
    loadNodePty();
    registry.register(new ClaudePtyAdapter());
  } catch (err) {
    // Said once, at boot, naming the consequence — not swallowed, and not fatal.
    console.warn(
      `[cadre] terminal (pty) mode is unavailable on this installation: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return registry;
}

export function createVcsRegistry(): VcsRegistry {
  const registry = new VcsRegistry();
  registry.register(new GitProvider());
  registry.register(new PerforceProvider());
  registry.register(new NoneProvider());
  return registry;
}

export function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

/** Claude maps a cwd to a project directory by replacing `[:\\/]` with `-` and dots with `-`.
 *  Example: `C:\Users\ADMIN` -> `C--Users-ADMIN` (the colon + backslash collapse via the rule). */
export function claudeProjectHashFor(cwd: string): string {
  return cwd.replace(/[:\\/.]/g, "-");
}

export function codexSessionsRoot(): string {
  return join(homedir(), ".codex", "sessions");
}

/**
 * Where a vendor transcript *would* live, computed rather than found.
 *
 * This is the one question `locateTranscript` cannot answer: durability layer 3 (§2.2) restores a
 * transcript the vendor has already swept, so by definition there is no file to search for. Claude's
 * layout is derivable — `~/.claude/projects/<mangled cwd>/<sessionId>.jsonl`; Codex's is not, because
 * its rollout filename embeds the creation timestamp, so a swept Codex rollout cannot be put back
 * under a name `codex resume` will look for. Returning undefined there is honest: layer 3 is
 * Claude-only until Codex gains a resume-by-path surface.
 */
export function vendorTranscriptPath(vendor: Vendor, nativeSessionId: string, cwd: string): string | undefined {
  if (vendor !== "claude") return undefined;
  return join(claudeProjectsRoot(), claudeProjectHashFor(cwd), `${nativeSessionId}.jsonl`);
}

export async function locateTranscriptById(vendor: Vendor, sessionId: string, vendorSessionId?: string): Promise<string | null> {
  const targetId = vendorSessionId ?? sessionId;
  const roots = vendor === "claude" ? [claudeProjectsRoot()] : [codexSessionsRoot()];
  const locate = vendor === "claude" ? locateClaude : locateCodex;
  // Codex multi-rollout sessions can continue in a new JSONL file; T3 tails only this single path.
  // T5 fork-resume should rotate the archive path when a new rollout starts.
  for (const root of roots) {
    for (const path of await jsonlFiles(root)) {
      const name = basename(path);
      if (vendor === "claude" && name !== `${targetId}.jsonl`) continue;
      if (vendor === "codex" && !name.endsWith(`-${targetId}.jsonl`)) continue;
      const found = await locate(path).catch(() => null);
      if (found?.sessionId === targetId) return path;
    }
  }
  return null;
}

/** `~/.cadre/config.json` (honouring CADRE_CONFIG_DIR): all optional, absent file
 * means every default. The bounds are per daemon, never per vendor source. */
const MirrorConfigSchema = z.object({
  enabled: z.boolean().optional(),
  freshnessHours: z.number().positive().optional(),
  maxLiveMirrors: z.number().int().positive().optional(),
  maxListedMirrors: z.number().int().positive().optional(),
  backfillBytes: z.number().int().positive().optional(),
  rescanMs: z.number().int().positive().optional(),
});
const CadreConfigSchema = z.object({ mirror: MirrorConfigSchema.optional() });
export type MirrorConfig = z.infer<typeof MirrorConfigSchema>;

export function cadreConfigPath(configDir: string): string {
  return join(configDir, "config.json");
}

/** Read the optional mirror section of config.json. An unreadable or invalid file
 * falls back to defaults rather than failing the daemon's start. */
export function readMirrorConfig(configDir: string): MirrorConfig {
  let raw: string;
  try {
    raw = readFileSync(cadreConfigPath(configDir), "utf8");
  } catch {
    return {};
  }
  try {
    return CadreConfigSchema.parse(JSON.parse(raw)).mirror ?? {};
  } catch {
    console.error("[cadre] config.json is invalid -- ignoring it and using mirror defaults");
    return {};
  }
}

export interface SessionHostOptions {
  /** Enable discovery of conversations started outside CADRE. Off by default so
   * tests do not scan the real home directory. */
  mirror?: boolean;
  machineId?: string;
  mirrorBindingId?: string;
  stateDir?: string;
  worktreeRoot?: string;
  adapterRegistry?: AdapterRegistry;
  sessionKeyStore?: SessionKeyStore;
  archive?: SessionManagerArchiveDeps;
  onSessionKeyRotated?: (sessionId: string, newKey: string) => void | Promise<void>;
  /** Mirror bounds; read from config.json under stateDir when omitted. */
  mirrorConfig?: MirrorConfig;
  /**
   * What tells `occupied` from `dead`. Injected by tests, which cannot publish real
   * `~/.claude/sessions` entries without racing every other Claude on the machine.
   */
  liveness?: LivenessProbe;
  /** Conversation/binding metadata store (§2.2). Defaults to SQLite under `stateDir`. */
  conversations?: ConversationStore;
  /** Local transcript durability (§2.2). Defaults to `<stateDir>/transcripts`. */
  vault?: TranscriptVault;
}

export interface SessionHostHandle {
  manager: SessionManager;
  /**
   * What this machine can run — the vendor list, its `(vendor, mode)` refinement and the vendors that
   * are supported but not launchable, for `daemon.info` and the relay uplink.
   *
   * One accessor rather than three, and deliberately: each is a pass over the adapter probes, so
   * three would walk `PATH` three times per `daemon.info` and could answer the same question
   * differently in one message. `AdapterRegistry` still exposes the parts for callers that want one.
   */
  advertisement: () => AdapterAdvertisement;
  discovery?: MirrorDiscovery;
  projectManager: ProjectManager;
  fsManager: FsManager;
  shellManager: ShellManager;
}

export function createSessionHost(options: SessionHostOptions = {}): SessionManager {
  return createSessionHostHandle(options).manager;
}

export function createSessionHostHandle(options: SessionHostOptions = {}): SessionHostHandle {
  const stateDir = options.stateDir ?? defaultConfigDir();
  const worktreeRoot = options.worktreeRoot ?? join(stateDir, "worktrees");
  const statePath = join(stateDir, "state.json");
  const vcs = createVcsRegistry();
  const store = new JsonProjectStore(statePath);
  const projectManager = new ProjectManager({ vcs, store, worktreeRoot });
  // An FsManager with no authorizer denies every root-scoped operation - stat, read, write, mkdir,
  // delete, rename - to *everyone*, including this machine's own user, because deny-by-default is
  // the daemon's policy and a missing policy grants nothing. Only browsing survives, so the
  // symptom is an Explorer that lists a tree and then cannot open a single file in it. The policy
  // therefore has to be stated here, in the one place that knows both the projects and the shares.
  //
  // `localOwnerRoleResolver` says: a direct connection is this machine's user, so `owner`; a relay
  // connection gets whatever share the relay stamped, and nothing if it has none. Roots are re-read
  // per request, so a project added mid-session is usable immediately and one removed stops being
  // usable immediately. `manager` is referenced before its declaration on purpose - these are
  // callbacks, invoked per request, long after it exists.
  //
  // **Worktrees are their own grant**, not a corollary of their project: a sidecar worktree lives
  // under `worktreeRoot` (`~/.cadre/worktrees`), which is outside every project directory, so
  // without this a file in one is refused before a session starts there and again after it ends -
  // the session cwd below covers only the window in between. The grant is per worktree, from the
  // records the daemon holds; granting `worktreeRoot` itself would be one grant covering every
  // worktree of every project, which is precisely the "no way to grant `**`" the model forbids.
  //
  // There is no `checkouts` source because this daemon has no checkout records: a checkout is a
  // relay/org object (`OrgCheckoutInfo`), and every client path that creates one registers its path
  // as a daemon project first and files the resulting `daemonProjectId` on the checkout
  // (`client/src/components/{SpawnFlow,ExplorerSection}.tsx`). A checkout therefore reaches this
  // list as a project, already granted.
  const fsManager = new FsManager({
    authorizer: new FsAuthorizer({
      roots: fsRootsFrom({
        projects: () => projectManager.listProjects().map((p) => ({ projectId: p.projectId, path: p.path, name: p.name })),
        worktrees: () => projectManager.knownWorktrees().map((w) => ({ worktreeId: w.worktreeId, path: w.path, ref: w.ref })),
        sessions: () => manager.listSessionSummaries().map((s) => ({ sessionId: s.sessionId, cwd: s.cwd, name: s.name })),
      }),
      roleFor: localOwnerRoleResolver((userId) => manager.machineRoleFor(userId)),
    }),
  });
  const registry = options.adapterRegistry ?? createAdapterRegistry();
  const mirrorConfig = options.mirrorConfig ?? readMirrorConfig(stateDir);
  const managerDeps: ConstructorParameters<typeof SessionManager>[0] = {
    registry,
    resolveTarget: (target) => projectManager.resolveSpawnTarget(target),
    // The conversation/binding split's durable half (§2.2). Both open lazily — the SQLite file is
    // not created until something is written, so a host constructed and thrown away (every test
    // that calls this) leaves no database behind.
    conversations: options.conversations ?? new SqliteConversationStore(join(stateDir, "cadre.db")),
    vault: options.vault ?? new TranscriptVault(join(stateDir, "transcripts")),
    locateTranscript: locateTranscriptById,
    vendorTranscriptPath,
    // What tells `occupied` from `dead` for a conversation this daemon does not execute. Always
    // constructed, never conditional on mirroring being on: without it every discovered session
    // reads `occupied` forever, which is the cautious answer but also a permanently unusable one.
    liveness: options.liveness ?? new VendorLiveness({ claude: new ClaudeLiveness(), codex: new CodexLiveness() }),
  };
  if (options.sessionKeyStore !== undefined) managerDeps.sessionKeyStore = options.sessionKeyStore;
  if (options.archive !== undefined) managerDeps.archive = options.archive;
  if (options.onSessionKeyRotated !== undefined) managerDeps.onSessionKeyRotated = options.onSessionKeyRotated;
  if (mirrorConfig.maxLiveMirrors !== undefined) managerDeps.maxLiveMirrors = mirrorConfig.maxLiveMirrors;
  const manager = new SessionManager(managerDeps);
  // Plain shell terminals. The role resolver is deliberately the *same* one the filesystem uses -
  // relay principals get whatever the machine-level share said, everyone else is this machine's own
  // user - and it is deliberately **not** the locality check. `ShellManager` requires both an
  // owner-role principal and a server-verified local transport (`ReplyContext.local`, set from the
  // accepted socket), so a relay principal that has been shared this machine as `owner` still cannot
  // open a terminal on it. Two facts, two sources: the share table here, the peer address there.
  const shellManager = new ShellManager({
    roleFor: localOwnerRoleResolver((userId) => manager.machineRoleFor(userId)),
    // A shell opened for a project starts in the project's directory; anything else starts in the
    // user's home, which is where a terminal opened from a menu bar starts everywhere else.
    cwdForProject: (projectId) => projectManager.listProjects().find((p) => p.projectId === projectId)?.path,
    defaultCwd: () => homedir(),
    registry: new ShellProcessRegistry(join(stateDir, "shells.json")),
  });
  const advertisement = () => registry.advertisement();
  // --no-mirror (options.mirror === false) wins over config.json, which wins over the default on.
  if (!options.mirror || mirrorConfig.enabled === false) return { manager, advertisement, projectManager, fsManager, shellManager };
  const discoveryOptions: ConstructorParameters<typeof MirrorDiscovery>[0] = {
    manager,
    machineId: options.machineId ?? "local",
    bindingId: options.mirrorBindingId,
    sources: [
      { vendor: "claude", roots: [claudeProjectsRoot()], locate: locateClaude, adapter: new ClaudeTailAdapter() },
      { vendor: "codex", roots: [codexSessionsRoot()], locate: locateCodex, adapter: new CodexTailAdapter() },
    ],
  };
  if (mirrorConfig.freshnessHours !== undefined) discoveryOptions.freshnessMs = mirrorConfig.freshnessHours * 60 * 60 * 1000;
  if (mirrorConfig.maxListedMirrors !== undefined) discoveryOptions.maxListedMirrors = mirrorConfig.maxListedMirrors;
  if (mirrorConfig.backfillBytes !== undefined) discoveryOptions.backfillBytes = mirrorConfig.backfillBytes;
  if (mirrorConfig.rescanMs !== undefined) discoveryOptions.rescanMs = mirrorConfig.rescanMs;
  const discovery = new MirrorDiscovery(discoveryOptions);
  return { manager, advertisement, discovery, projectManager, fsManager, shellManager };
}

async function jsonlFiles(root: string): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await jsonlFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}
