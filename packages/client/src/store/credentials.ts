import type { JoinedServer } from "./context.js";
import { deriveServerId } from "./context.js";

/**
 * Where this target keeps relay credentials.
 *
 * # Why there are two of these
 *
 * The desktop app used to keep the device secret key, the `usk`, the recovery keys and the refresh
 * token in one plaintext `localStorage` blob, while the CLI and the daemon kept their own accounts
 * under `~/.cadre`. One product, two credential stores, and they disagreed: signing out in the GUI
 * dropped a `localStorage` row, revoked nothing on the relay, and left the machine fully
 * authenticated. The desktop target now reads and writes the machine store instead.
 *
 * The web target cannot. A browser tab has no `~/.cadre` and no Rust in the page, so `localStorage`
 * is not a choice there but the only option — which is also why this interface exists rather than a
 * single implementation: the split is real and permanent, so it is named.
 *
 * What this does **not** buy, stated so it is not assumed: no encryption at rest. `~/.cadre` files
 * get `0600` only where the OS has modes, and `write_private_json` skips that on Windows, so the
 * account JSON there is as readable to a process running as you as the LevelDB it replaced. The wins
 * are one store instead of two, and a sign-out that revokes.
 */
export interface CredentialStore {
  /**
   * Whether the durable copy lives outside `localStorage`.
   *
   * The store consults this to decide whether to keep persisting `servers` itself: when the machine
   * holds the real copy, writing a second one into `localStorage` would recreate the very
   * disagreement this interface removes — and leave the secrets in the webview profile that the move
   * was meant to get them out of.
   */
  readonly external: boolean;
  /**
   * Every account this target holds, **including signed-out ones**, each flagged.
   *
   * Signed-out records are included deliberately, and this was a defect before it was a decision. When
   * `load` hid them, `resolveCredentials` could not tell "the machine has never seen this account" from
   * "the machine signed this account out", so it re-migrated the stale `localStorage` row over the top:
   * the account came back signed in *and* its `usk` was replaced by the row's absent one. Callers that
   * want identities filter on the flag; the migration decision needs the unfiltered set.
   */
  load(): Promise<LoadedAccount[]>;
  /** Create or update one account, keyed by `(relayUrl, userId)`. */
  upsert(server: JoinedServer): Promise<void>;
  /**
   * Sign one account out.
   *
   * Identified by the pair rather than by a `serverId`, because the two sides key an account
   * differently — `serverId` here is `${relayUrl}#${userId}`, `accountId` on the machine is
   * `sha256("{relayUrl}|{userId}")[..12]` — and re-deriving that hash in TypeScript would put the
   * file-naming rule in two languages. The pair is what both already hold.
   */
  signOut(relayUrl: string, userId: string): Promise<void>;
}

/** One account as a target holds it: the client's shape, plus whether it is still an identity. */
export interface LoadedAccount {
  server: JoinedServer;
  signedOut: boolean;
}

/**
 * Whether a Tauri IPC bridge is reachable from this page.
 *
 * **Exported, and the one copy.** This bundle runs in a packaged window, under `pnpm dev`, in the
 * scenario harness and in jsdom, and only the first has a host process to `invoke` — so the check is
 * needed in several places. It used to be duplicated here and in `platform/recovery-kit.ts`, whose
 * copy carried the standing instruction that a third appearance should collapse them into one export
 * here rather than add a fourth. `platform/appUpdate.ts` was that third.
 */
export function hasTauriBridge(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** What {@link resolveCredentials} settled on, and whether the machine store answered. */
export interface ResolvedCredentials {
  servers: JoinedServer[];
  /**
   * `true` only when `~/.cadre` was read **successfully**. The store keys its own persistence off
   * this: it stops writing `servers` into `localStorage` only once something else is known to hold
   * them.
   */
  external: boolean;
  /** Why the machine store was not used, when it was meant to be. Logged, not thrown. */
  problem?: string;
}

/**
 * Decide where this launch's credentials come from, migrating `localStorage` into `~/.cadre` once.
 *
 * # The failure mode is the design
 *
 * A packaged window has the IPC bridge but may still fail to read the store — the bundled `cadre`
 * binary can be missing from a broken install, or a checkout may not have run `cargo build`. If that
 * is answered by throwing, the app starts signed out with credentials it can still see in
 * `localStorage`; if it is answered by redacting anyway, they are *destroyed*. So a failure falls back
 * to the `localStorage` copy with `external: false`, which is exactly the behaviour that shipped
 * before this change, and reports the problem for a log line.
 *
 * That is also why `external` is not simply "is there a bridge": the store must not stop persisting
 * `servers` on the strength of a machine store nobody has managed to read.
 */
export async function resolveCredentials(
  credentials: CredentialStore,
  localServers: JoinedServer[],
): Promise<ResolvedCredentials> {
  if (!credentials.external) return { servers: localServers, external: false };
  try {
    const onMachine = await credentials.load();
    /*
     * Migration, once: anything `localStorage` holds that the machine has **no record of at all**.
     *
     * `known` counts signed-out records too, which is the whole point. Keyed on `serverId` - the
     * `(relayUrl, userId)` pair - so an account the machine already holds is never overwritten by a
     * staler copy of itself, and an account the user signed out of is never resurrected by one.
     */
    const known = new Set(onMachine.map((account) => account.server.serverId));
    const missing = localServers.filter((server) => !known.has(server.serverId));
    for (const server of missing) await credentials.upsert(server);
    const settled = missing.length > 0 ? await credentials.load() : onMachine;
    return {
      servers: settled.filter((account) => !account.signedOut).map((account) => account.server),
      external: true,
    };
  } catch (error) {
    return {
      servers: localServers,
      external: false,
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * One account as `cadre accounts list --json` prints it — the machine store's shape.
 *
 * `null` rather than `undefined` for the absent optionals, because it is Rust `Option<T>` through
 * `serde_json`. Every one is tolerated as either, so a field that later stops being emitted does not
 * become a crash.
 */
interface MachineAccount {
  accountId: string;
  relayUrl: string;
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  deviceId?: string | null;
  usk?: string | null;
  recoveryPublicKey?: string | null;
  recoverySecretKey?: string | null;
  refreshToken?: string | null;
  relayOnly?: boolean | null;
  signedOut?: boolean | null;
}

/** `null` and `""` both mean "not set" on the way in; the client's optionals are `undefined`. */
function optional(value: string | null | undefined): string | undefined {
  return value === null || value === undefined || value === "" ? undefined : value;
}

/**
 * The machine's account shape to the client's.
 *
 * `serverId` is minted here rather than carried: the machine's `accountId` is a truncated hash used
 * as a file name, and the client keys contexts, pins and `lastContextId` on `${relayUrl}#${userId}`.
 * Substituting one for the other would orphan every pin.
 */
export function serverFromAccount(account: MachineAccount): JoinedServer {
  return {
    serverId: deriveServerId({ relayUrl: account.relayUrl, userId: account.userId }),
    relayUrl: account.relayUrl,
    userId: account.userId,
    publicKey: account.publicKey,
    secretKey: account.secretKey,
    displayName: account.displayName,
    deviceId: optional(account.deviceId),
    usk: optional(account.usk),
    recoveryPublicKey: optional(account.recoveryPublicKey),
    recoverySecretKey: optional(account.recoverySecretKey),
    refreshToken: optional(account.refreshToken),
    relayOnly: account.relayOnly ?? undefined,
  };
}

/**
 * The client's shape to the machine's, for `accounts upsert`.
 *
 * `accountId` is deliberately **not** sent. The CLI derives it and overwrites anything supplied,
 * because it is a file name and a caller that chose one could name another identity's file; sending
 * a value that is guaranteed to be ignored would only suggest it mattered.
 */
export function accountFromServer(server: JoinedServer): Record<string, unknown> {
  return {
    relayUrl: server.relayUrl,
    userId: server.userId,
    publicKey: server.publicKey,
    secretKey: server.secretKey,
    displayName: server.displayName,
    deviceId: server.deviceId ?? null,
    usk: server.usk ?? null,
    recoveryPublicKey: server.recoveryPublicKey ?? null,
    recoverySecretKey: server.recoverySecretKey ?? null,
    refreshToken: server.refreshToken ?? null,
    relayOnly: server.relayOnly ?? false,
    signedOut: false,
  };
}

/**
 * The credential store the web target uses, and the desktop target falls back to.
 *
 * `external: false`, so `saveSettings` keeps writing `servers` into `cadre.settings` exactly as it
 * always has: `load` reads what the store already persisted, and `upsert`/`signOut` are satisfied by
 * that same write rather than duplicating it. Browser mode is therefore byte-identical to before this
 * interface existed, which is the point — it is the target with no alternative, so it is the target
 * that must not regress.
 */
export function createLocalCredentialStore(
  readServers: () => JoinedServer[],
): CredentialStore {
  return {
    external: false,
    async load() {
      // Nothing here can be signed out: `localStorage` has no flag for it, and the mutation that would
      // have set one removes the row instead.
      return readServers().map((server) => ({ server, signedOut: false }));
    },
    async upsert() {
      // Persisted by `saveSettings`, which the mutation that called this already triggers.
    },
    async signOut() {
      // As above: `signOutServer` updates the state and `saveSettings` writes it.
    },
  };
}

/**
 * The desktop target's store: `~/.cadre`, reached through the three `cadre_credentials_*` commands.
 *
 * # The fallback is not a safety net, it is the dev path
 *
 * `tauriPlatform` is the default target for `pnpm dev`, the scenario harness and jsdom as well as for
 * a packaged window, and in the first three there is no IPC to call — the same asymmetry
 * `getAppVersion` and `openExternal` already branch on. Without the fallback every scenario and every
 * e2e run would start signed out. Inside a real window the bridge is always present, so the branch
 * costs the packaged app nothing.
 */
export function createTauriCredentialStore(
  fallback: CredentialStore,
  invoker: () => Promise<<T>(command: string, args?: Record<string, unknown>) => Promise<T>> = async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke as <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  },
): CredentialStore {
  return {
    external: hasTauriBridge(),
    async load() {
      if (!hasTauriBridge()) return fallback.load();
      const invoke = await invoker();
      const body = await invoke<string>("cadre_credentials_list");
      const parsed = JSON.parse(body) as MachineAccount[];
      // Every record, flag included. `resolveCredentials` needs the signed-out ones to avoid
      // resurrecting them; whoever wants identities filters.
      return parsed.map((account) => ({
        server: serverFromAccount(account),
        signedOut: account.signedOut === true,
      }));
    },
    async upsert(server) {
      if (!hasTauriBridge()) return fallback.upsert(server);
      const invoke = await invoker();
      await invoke<string>("cadre_credentials_upsert", {
        accountJson: JSON.stringify(accountFromServer(server)),
      });
    },
    async signOut(relayUrl, userId) {
      if (!hasTauriBridge()) return fallback.signOut(relayUrl, userId);
      const invoke = await invoker();
      await invoke<string>("cadre_credentials_sign_out", { relayUrl, userId });
    },
  };
}

/**
 * A store with no accounts, for fixtures that need a whole {@link Platform} and do not exercise
 * credentials.
 *
 * Named rather than repeated at each fixture so that adding a method to {@link CredentialStore} is one
 * edit here instead of one per test file — and so a fixture cannot quietly disagree with the real
 * local store about what an empty one does.
 */
export const emptyCredentialStore: CredentialStore = createLocalCredentialStore(() => []);
