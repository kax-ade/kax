import { signDetached } from "@cadre/crypto";
import { MachineInfo, RegistryEvent, type MachineInfo as MachineInfoData, type RegistryEvent as RegistryEventData } from "@cadre/protocol";
import { createRelayWsSocket } from "@cadre/transport/client";
import type { RelayIdentity, RelaySocket, RelaySocketFactory } from "@cadre/transport/client";

export interface RelayRegistryOptions {
  relayUrl: string;
  identity: RelayIdentity;
  onMachines(machines: MachineInfoData[]): void;
  onRegistryEvent(event: RegistryEventData): void;
  fetchImpl?: typeof fetch;
  /**
   * Test seam. Default: {@link createRelayWsSocket}, the relay's raw-WebSocket protocol.
   *
   * `getToken` is the challenge/verify round trip, handed over rather than called once: this
   * connection outlives its first token, and re-minting per attempt is what lets it come back
   * after an outage longer than the token's lifetime.
   */
  socketFactory?: RelaySocketFactory;
  /** Test seam: replaces ed25519 signing (default @cadre/crypto signDetached). */
  signImpl?: (nonceB64: string, secretKeyB64: string) => string;
  /**
   * How hard `start` tries for the opening snapshot. Defaults to
   * {@link REGISTRY_SNAPSHOT_ATTEMPTS} tries with {@link REGISTRY_RETRY_BASE_MS} doubling to
   * {@link REGISTRY_RETRY_MAX_MS}.
   */
  retry?: { attempts?: number; baseMs?: number; maxMs?: number };
  /** Test seam: how the wait between attempts happens. Default: a real timer. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Tries for the opening `/machines` snapshot before `start` gives up and rejects.
 *
 * More than one because this snapshot is the *only* thing that fills the machine list on a fresh
 * connection: the socket that follows carries `registry` events, which describe a *change*, so a
 * relay with nothing going on never resends the roster. One unlucky fetch therefore used to mean an
 * app with no machines in it — not even your own — for as long as the window stayed open.
 */
export const REGISTRY_SNAPSHOT_ATTEMPTS = 4;
/** First backoff step; doubles per attempt. Short, because the common case is a LAN blip. */
export const REGISTRY_RETRY_BASE_MS = 500;
/** Ceiling on the backoff step, so four attempts stay inside a few seconds. */
export const REGISTRY_RETRY_MAX_MS = 4_000;
/** What the user is told when the roster could not be fetched. Keyed on, so it replaces itself. */
export const MACHINE_LIST_UNAVAILABLE = "The machine list could not be loaded";

export interface RelayRegistry {
  start(): Promise<void>;
  stop(): void;
}

export function createRelayRegistry(options: RelayRegistryOptions): RelayRegistry {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sign = options.signImpl ?? signDetached;
  const attempts = Math.max(1, options.retry?.attempts ?? REGISTRY_SNAPSHOT_ATTEMPTS);
  const baseMs = options.retry?.baseMs ?? REGISTRY_RETRY_BASE_MS;
  const maxMs = options.retry?.maxMs ?? REGISTRY_RETRY_MAX_MS;
  let socket: RelaySocket | undefined;
  /**
   * Which attempt loop is allowed to publish.
   *
   * Bumped by every `start` and by `stop`, so an older loop that was mid-`await` when either
   * happened abandons at its next checkpoint. A boolean `stopped` flag covered the `stop` half only:
   * the Retry button on the machine-list notice can be pressed twice, and two loops racing would
   * each `openSocket` while only the last is remembered as `socket` - leaving the earlier one
   * delivering registry events that nothing can ever disconnect.
   */
  let generation = 0;
  /** Wakes the default backoff early, so `stop` leaves neither a timer nor a pending promise. */
  let wakeBackoff: (() => void) | undefined;
  const sleep = options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => wakeBackoff?.(), ms);
    wakeBackoff = () => {
      clearTimeout(timer);
      wakeBackoff = undefined;
      resolve();
    };
  }));

  async function authenticate(): Promise<string> {
    const challengeRes = await fetchImpl(`${options.relayUrl}/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: options.identity.publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
    const verifyRes = await fetchImpl(`${options.relayUrl}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature: sign(nonce, options.identity.secretKey) }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    return ((await verifyRes.json()) as { token: string }).token;
  }

  /**
   * The opening roster.
   *
   * A non-`ok` response **throws** rather than being skipped. It used to be ignored - the fetch sat
   * inside `if (machinesRes.ok)` with no `else` - so a 500 or a dropped connection left `onMachines`
   * uncalled, the roster empty, and nothing anywhere saying why. That is indistinguishable from a
   * relay that genuinely has no machines, which is why it went unnoticed: the app looked connected
   * and simply had nothing in it.
   */
  async function fetchSnapshot(token: string): Promise<MachineInfoData[]> {
    const res = await fetchImpl(`${options.relayUrl}/machines`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`relay machine list failed: ${res.status}`);
    return ((await res.json()) as unknown[]).flatMap((raw) => {
      const parsed = MachineInfo.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
  }

  function openSocket(token: string): void {
    // Spend the token the `/machines` snapshot just used on the first connection attempt, then
    // re-mint per attempt after that. Two challenge/verify round trips to open one socket is a
    // needless cost at every app start; a socket that never re-mints cannot survive an outage
    // longer than one token's life.
    let minted: string | undefined = token;
    const getToken = async (): Promise<string> => {
      if (minted !== undefined) {
        const spent = minted;
        minted = undefined;
        return spent;
      }
      return authenticate();
    };
    const factory = options.socketFactory
      ?? ((url, mint) => createRelayWsSocket({ relayUrl: url, getToken: mint }));
    socket = factory(options.relayUrl, getToken);
    socket.on("registry", (raw: unknown) => {
      const parsed = RegistryEvent.safeParse(raw);
      if (parsed.success) options.onRegistryEvent(parsed.data);
    });
  }

  return {
    async start() {
      const mine = ++generation;
      // This start supersedes whatever came before it, including the socket a previous one opened:
      // one registry means one socket, and re-dialling on top of a live one would double every
      // event it delivers.
      wakeBackoff?.();
      socket?.disconnect();
      socket = undefined;
      for (let attempt = 1; ; attempt += 1) {
        try {
          const token = await authenticate();
          const machines = await fetchSnapshot(token);
          // Checked after each await: `stop` is the effect cleanup, so a window closed mid-flight
          // must not publish a roster or open a socket nobody will ever disconnect.
          if (mine !== generation) return;
          options.onMachines(machines);
          openSocket(token);
          return;
        } catch (error) {
          // Rethrown on the last attempt rather than swallowed, so the caller has something to put
          // in front of the user. Retrying first is what makes the common case - one failed fetch
          // against a relay on somebody else's laptop - heal itself.
          // A stop is an unmount: there is nobody left to tell, so it abandons quietly rather than
          // rejecting into a handler whose component has gone.
          if (mine !== generation) return;
          if (attempt >= attempts) throw error;
          await sleep(Math.min(maxMs, baseMs * 2 ** (attempt - 1)));
          if (mine !== generation) return;
        }
      }
    },
    stop() {
      generation += 1;
      // Woken rather than left to expire: the loop is abandoned either way, but an armed timer and
      // an unsettled promise outlive the component that owned them.
      wakeBackoff?.();
      socket?.disconnect();
      socket = undefined;
    },
  };
}
