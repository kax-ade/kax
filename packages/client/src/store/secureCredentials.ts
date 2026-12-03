import type { CredentialStore, LoadedAccount } from "./credentials.js";
import { deriveServerId, type JoinedServer } from "./context.js";

/**
 * The phone app's credential store: the iOS Keychain or the Android Keystore, behind the same
 * {@link CredentialStore} the desktop's `~/.cadre` store and the browser's `localStorage` implement.
 *
 * # Why the phone gets its own
 *
 * A browser tab has nothing better than `localStorage`. A phone does, and the secrets here are the
 * ones that matter most - the device's signing key, the `usk` and the recovery keys that archive
 * grants are sealed to, the refresh token - while a phone is the device most likely to be lost,
 * lent or backed up somewhere. A webview's storage is reachable through a device backup or a rooted
 * filesystem; the platform's secure store is not.
 *
 * # Shape
 *
 * One item per account, keyed by `(relayUrl, userId)`, holding the whole `JoinedServer` and the
 * `signedOut` flag. Not split into secret and non-secret halves: nothing reads the non-secret fields
 * before `load()` resolves, and two copies are exactly the disagreement `credentials.ts` was written
 * to remove.
 *
 * # Uninstall is not a sign-out on iOS
 *
 * Keychain items outlive the app. A reinstall must start signed out, so an **install marker** is kept
 * in the webview's own storage, which *is* deleted with the app: when it is missing, every item under
 * this store's prefix is removed before anything is read, and the marker is written.
 */
export interface SecureKeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** Whether this is the first launch since install. In the webview's storage, which uninstall clears. */
export interface InstallMarker {
  present(): boolean;
  write(): void;
}

const ACCOUNT_PREFIX = "account:";

interface StoredAccount {
  server: JoinedServer;
  signedOut: boolean;
}

function accountKey(relayUrl: string, userId: string): string {
  return `${ACCOUNT_PREFIX}${encodeURIComponent(deriveServerId({ relayUrl, userId }))}`;
}

export function createSecureCredentialStore(
  kv: SecureKeyValue,
  marker: InstallMarker,
  /**
   * Revoke a refresh token on its relay. Best effort: a sign-out that cannot reach the relay still
   * signs out here, as the desktop's does.
   */
  revoke: (relayUrl: string, refreshToken: string) => Promise<void>,
): CredentialStore {
  let installChecked: Promise<void> | undefined;
  /** Once per launch, before the first read: a reinstall must not find the last install's accounts. */
  function checkInstall(): Promise<void> {
    installChecked ??= (async () => {
      if (marker.present()) return;
      for (const key of await kv.keys()) await kv.remove(key);
      marker.write();
    })().catch((error: unknown) => {
      installChecked = undefined;
      throw error;
    });
    return installChecked;
  }

  async function read(key: string): Promise<StoredAccount | undefined> {
    const raw = await kv.get(key);
    if (raw === null) return undefined;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredAccount>;
      return parsed.server === undefined ? undefined : { server: parsed.server, signedOut: parsed.signedOut === true };
    } catch {
      return undefined; // a corrupt item is not an account; the next upsert of it replaces it
    }
  }

  return {
    external: true,
    async load(): Promise<LoadedAccount[]> {
      await checkInstall();
      const accounts: LoadedAccount[] = [];
      for (const key of await kv.keys()) {
        if (!key.startsWith(ACCOUNT_PREFIX)) continue;
        const stored = await read(key);
        if (stored !== undefined) accounts.push(stored);
      }
      return accounts;
    },
    async upsert(server: JoinedServer): Promise<void> {
      await checkInstall();
      const record: StoredAccount = { server, signedOut: false };
      await kv.set(accountKey(server.relayUrl, server.userId), JSON.stringify(record));
    },
    /**
     * What the desktop's sign-out does (`cadred`'s `sign_out_account`): drop the refresh token and
     * flag the record, and **keep** the device key, the `usk` and the recovery keys. Archive grants
     * are sealed to those (#180); deleting them would lose the account's archives with no error until
     * somebody opened a transcript. The token is revoked on the relay first, as `cadre logout` does.
     */
    async signOut(relayUrl: string, userId: string): Promise<void> {
      await checkInstall();
      const key = accountKey(relayUrl, userId);
      const stored = await read(key);
      if (stored === undefined) return;
      const { refreshToken, ...rest } = stored.server;
      if (refreshToken !== undefined) {
        try {
          await revoke(relayUrl, refreshToken);
        } catch { /* unreachable relay: signed out here regardless */ }
      }
      await kv.set(key, JSON.stringify({ server: rest, signedOut: true } satisfies StoredAccount));
    },
  };
}

/**
 * A store that holds accounts in memory only - what the phone app uses when the secure store cannot
 * be read. `external`, so nothing writes the accounts to `localStorage` in its place: on a phone the
 * fallback the desktop makes would quietly undo the reason the secure store exists. Sign-in still
 * works; it is not remembered, and the app says so.
 */
export function createMemoryCredentialStore(
  revoke: (relayUrl: string, refreshToken: string) => Promise<void> = (relayUrl, token) => revokeRefreshToken(relayUrl, token),
): CredentialStore {
  const accounts = new Map<string, StoredAccount>();
  return {
    external: true,
    async load() {
      return [...accounts.values()];
    },
    async upsert(server) {
      accounts.set(deriveServerId(server), { server, signedOut: false });
    },
    async signOut(relayUrl, userId) {
      const id = deriveServerId({ relayUrl, userId });
      const stored = accounts.get(id);
      if (stored === undefined) return;
      const { refreshToken, ...rest } = stored.server;
      // Revoked like the secure store's: an account that was never remembered still issued a token.
      if (refreshToken !== undefined) {
        try {
          await revoke(relayUrl, refreshToken);
        } catch { /* unreachable relay: signed out here regardless */ }
      }
      accounts.set(id, { server: rest, signedOut: true });
    },
  };
}

/** `POST /auth/logout {refreshToken}`: unauthenticated, as `cadre logout` calls it. */
export async function revokeRefreshToken(relayUrl: string, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/auth/logout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });
  if (!res.ok) throw new Error(`logout answered ${res.status}`);
}
