import { signDetached } from "@cadre/crypto";
import { MachineInfo, RegistryEvent, type MachineInfo as MachineInfoData, type RegistryEvent as RegistryEventData } from "@cadre/protocol";
import { RelayCredentialRefusedError, type RelayCredentials, createRelayWsSocket, relayChallengeNonce, relayVerifyFailure } from "@cadre/transport/client";
import type { RelayIdentity, RelaySocket, RelaySocketFactory } from "@cadre/transport/client";
import type { RelayReachability } from "../store/context.js";

export interface RelayRegistryOptions {
  relayUrl: string;
  identity: RelayIdentity;
  onMachines(machines: MachineInfoData[]): void;
  onRegistryEvent(event: RegistryEventData): void;
  /**
   * Whether the relay can be reached, as this registry learns it.
   *
   * **This component is the authority** because it is the only per-relay thing holding both halves
   * of the answer: an HTTP snapshot that either lands or exhausts its retries, and a long-lived
   * socket whose own redial reports coming back. A separate probe beside it could disagree with it,
   * and two sources would then need a tie-break nobody could justify.
   *
   * Reported once per *transition* the caller can act on, not once per attempt: a retry in progress
   * is not yet an outage, so `offline` waits for the last attempt to fail. Recovery needs no polling
   * — the socket re-mints a token per attempt and says `connect` when it is back.
   *
   * Optional, so every existing caller and every fixture compiles unchanged.
   */
  onReachability?(state: RelayReachability): void;
  /**
   * The live socket's reconnect was refused for good (#203 §F): this device was revoked, or the
   * account suspended, while the socket was down. The socket has stopped redialling; this is the
   * only place that hears why, since `start` has long since resolved.
   */
  onRefused?(error: RelayCredentialRefusedError): void;
  fetchImpl?: typeof fetch;
  /** Shared token cache across registry, org tree, and machine transport. */
  credentials?: RelayCredentials;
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
  /**
   * Fetch the opening roster and open the event socket.
   *
   * Resolves `"started"` when this call is the one that did it, and **`"superseded"`** when a later
   * `start` or a `stop` overtook it — which is not the same thing and must not be read as success.
   * A caller that cannot tell them apart clears its own failure notice and resets its backoff on
   * behalf of a loop that abandoned: two `start`s race routinely now that a retry timer sits beside
   * the Retry button, and the surviving one may still be failing. Raised by a second review.
   */
  start(): Promise<"started" | "superseded">;
  /**
   * Ask `/machines` again, **leaving the event socket alone**.
   *
   * The socket carries changes, not the roster: a machine that was enrolled, or a workspace whose
   * machines this caller could not see a moment ago, produces no `registry` event addressed to
   * somebody who was not entitled to hear about it yet. So the snapshot is the only thing that can
   * answer "what can I see *now*", and until this existed nothing could ask twice — `start` was
   * called once per server and the roster was frozen for the life of the window.
   *
   * That is two defects, both of them on the first-join path and both of them fixed by asking again:
   *
   * - **Your own machine is missing after you enrol it.** The relay mints the row during
   *   `POST /enroll/machine`; this client had already fetched the roster and never asked again, so
   *   the sidebar went on offering to enrol a box that was already enrolled.
   * - **Everybody else's machine is a bare id.** `GET /machines` returns the machines of workspaces
   *   you are a *member* of, and at boot you were a member of none. Every row then fell back to the
   *   machine id, and the names only appeared on the next launch — which is what made this look like
   *   a restart being required.
   *
   * Rejects like `start`, so a caller can put the same notice up. It does **not** retry internally:
   * the roster this replaces is still on screen and still the best answer available, and the trigger
   * (a membership change, an enrolment) will not repeat itself.
   */
  refresh(): Promise<void>;
  stop(): void;
}

/**
 * Whoever is holding a registry, told that the roster it fetched may be out of date.
 *
 * A module-level signal rather than store state or a controller method, for the shape of the
 * problem: the thing that *knows* the roster is stale is the controller (a workspace was joined) or
 * a hook (this machine was enrolled), and the thing that can *do* something about it is an effect in
 * `AppShell` that owns the registry for the active server. Neither can reach the other, and neither
 * should have to — this is the same pattern `workbench/problems.ts` uses for the same reason.
 *
 * A listener that throws is not allowed to stop the others: this is a fan-out to independent
 * subscribers, and in a test more than one shell can be mounted at once.
 *
 * **Deliberately not scoped to a server**, which an independent review asked about. Exactly one
 * registry is mounted at a time - the effect that owns it is keyed on the *active* server - so the
 * only thing a signal raised for a relay the user has since left can do is ask the relay they are on
 * now for its roster. That is one idempotent GET, and it is the right answer rather than a wasted
 * one: a switch is itself a moment when what this client may see has changed. Carrying a server id
 * would buy nothing and would need the enrolment hook, which knows a relay url, to derive one.
 */
const staleListeners = new Set<() => void>();

/** Subscribe to {@link machineRosterIsStale}. Returns the unsubscribe. */
export function onMachineRosterStale(listener: () => void): () => void {
  staleListeners.add(listener);
  return () => staleListeners.delete(listener);
}

/**
 * Something happened that can change which machines this user may see. Ask again.
 *
 * Callers: a workspace joined or left ({@link ../store/controller.ts}'s org refresh, which is where
 * the membership change is observed) and this machine being enrolled
 * (`daemon/useEnrolThisMachine.ts`). Both are moments when the relay's answer changes and nothing on
 * the wire says so.
 */
export function machineRosterIsStale(): void {
  for (const listener of [...staleListeners]) {
    try {
      listener();
    } catch {
      // A subscriber's problem, not this signal's.
    }
  }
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
  /** Which {@link RelayRegistry.refresh} is allowed to publish. See its own note. */
  let refreshSeq = 0;
  let startupRetry: AbortController | undefined;
  let reconnectRetry: AbortController | undefined;
  /**
   * Publish a reachability transition, if this loop still speaks for the relay.
   *
   * Generation-guarded like every other publish here. Without it, switching relays would leave the
   * old registry's socket reporting - and its `disconnect` would mark the relay the user has just
   * moved *to* as offline, because the store writes against the active context.
   */
  const reachable = (state: RelayReachability, mine: number): void => {
    if (mine !== generation) return;
    options.onReachability?.(state);
  };
  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      if (options.sleepImpl) void Promise.resolve().then(() => {
        if (!signal.aborted) return options.sleepImpl?.(ms);
      }).then(done, done);
      else timer = setTimeout(done, ms);
    });
  }

  function stopSocket(): void {
    reconnectRetry?.abort();
    reconnectRetry = undefined;
    const previous = socket;
    socket = undefined;
    previous?.disconnect();
  }

  async function authenticate(): Promise<string> {
    if (options.credentials) return options.credentials.get();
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
      body: JSON.stringify({ challengeId, signature: sign(relayChallengeNonce(nonce), options.identity.secretKey) }),
    });
    // The transport's mapping, not a second one: a revoked device or a suspended account has to be
    // recognised as terminal here exactly as it is on the session connection (#203 §F).
    if (!verifyRes.ok) throw await relayVerifyFailure(verifyRes, options.relayUrl);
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
    if (res.status === 401) options.credentials?.invalidate(token);
    if (!res.ok) throw new Error(`relay machine list failed: ${res.status}`);
    return ((await res.json()) as unknown[]).flatMap((raw) => {
      const parsed = MachineInfo.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
  }

  /**
   * Ask `/machines` again, leaving a live event socket alone — the body of {@link RelayRegistry.refresh},
   * factored out so the socket's own reconnect can use it too.
   *
   * `mine` is the **current** generation at the call site, never a new one: this must not supersede
   * the `start` that owns the socket, and it must abandon if a later `start` or a `stop` happens
   * while it is away. A fresh generation would be current by construction, which is no check at all.
   */
  async function refreshRoster(mine: number, isCurrent = () => mine === generation): Promise<void> {
    if (!isCurrent()) return;
    /*
      And a second stamp, because the generation cannot order two refreshes *within* one.

      Two are easy to provoke and the sequence is the interesting one: joining a workspace and then
      enrolling this machine are one click apart, and both ask. If the second answer arrives first
      the first would overwrite it with a roster taken before the enrolment — putting the machine the
      user has just added back out of sight, which is the defect this exists to fix, reintroduced by
      its own concurrency. Raised by an independent review.
    */
    const mineRefresh = ++refreshSeq;
    let token: string;
    try {
      token = await authenticate();
    } catch (error) {
      // A refusal is the relay answering, so an offline an earlier failure left must go (#203 §F).
      if (isCurrent() && error instanceof RelayCredentialRefusedError) reachable("online", mine);
      throw error;
    }
    if (!isCurrent()) return;
    const machines = await fetchSnapshot(token);
    if (!isCurrent() || mineRefresh !== refreshSeq) return;
    options.onMachines(machines);
    if (!isCurrent() || mineRefresh !== refreshSeq) return;
    // A snapshot that landed is a relay that answered, which is the Retry button's whole point:
    // it is the one way back online for a client whose socket has not noticed yet.
    reachable("online", mine);
    /*
      **And it opens the event socket if there is not one.**

      `openSocket` is only reached from `start`'s success path, so a boot whose attempts all failed
      has no socket at all — which makes this the *only* way back, and made a client that recovered
      through it permanently deaf to registry events afterwards. Worse, with no socket nothing can
      ever emit `disconnect`, so reachability was pinned at `online` and the offline bar could never
      return on a second outage. Raised by an independent review.

      Guarded on absence rather than replacing: a live socket is the thing this exists to leave
      alone, and re-dialling one would double every event it delivers.
    */
    if (socket === undefined) openSocket(token, mine);
  }

  function openSocket(token: string, mine: number): void {
    if (mine !== generation || socket !== undefined) return;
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
      ?? ((url, mint) => createRelayWsSocket({
        relayUrl: url,
        getToken: mint,
        onUnauthorized: (rejected) => options.credentials?.invalidate(rejected),
      }));
    const owner = factory(options.relayUrl, getToken);
    if (mine !== generation || socket !== undefined) {
      if (socket !== owner) owner.disconnect();
      return;
    }
    socket = owner;
    const isCurrent = () => mine === generation && socket === owner;
    owner.on("registry", (raw: unknown) => {
      if (!isCurrent()) return;
      const parsed = RegistryEvent.safeParse(raw);
      if (parsed.success) options.onRegistryEvent(parsed.data);
    });
    /*
      The live half of the reachability answer, and the whole of the recovery path.

      This socket already redials on its own and re-mints a token per attempt (`relay-ws-socket.ts`),
      so subscribing to it costs nothing and needs no timer: a relay that comes back after an outage
      longer than one token's life still says `connect`. Nothing here polls, and there is deliberately
      no second probe - see `onReachability`.
    */
    /*
      The first `connect` is the one `start` just fetched a roster for, so it has nothing to ask.
      Every later one is a **reconnection**, which is a different thing entirely — see below.
    */
    let everConnected = false;
    owner.on("connect", () => {
      if (!isCurrent()) return;
      reachable("online", mine);
      if (!isCurrent()) return;
      if (!everConnected) {
        everConnected = true;
        return;
      }
      /*
        **A reconnected socket has to re-ask for the roster**, because it missed every change while
        it was down.

        This socket carries *changes*, not the roster, so a machine enrolled or removed during the
        outage produced an event addressed to a connection that no longer existed — and nothing else
        ever asks again (`refresh`'s callers are a workspace join and an enrolment). Coming back
        having silently missed those is worse than the outage was.

        It is also what re-confirms the rows as live, which is what lets the snapshot writer resume:
        `setMachines` is the only thing that clears `snapshotTakenAt`, and `worthSaving` reads it to
        tell the relay's own answer from the cache's.
      */
      /*
        **Retried, unlike a caller-driven `refresh`.** Nothing else will ask: `refresh`'s other
        callers are a workspace join, an enrolment and the offline bar's Retry, and the bar is gone
        by now because reachability is `online`. A single failed attempt therefore left the roster
        unconfirmed for the rest of the window — and with it `snapshotTakenAt`, which is what
        `worthSaving` reads, so the snapshot writer stayed off too. Raised by a second review.

        The same backoff `start` uses, so a relay that is up but still warming gets the same grace.
      */
      reconnectRetry?.abort();
      const retry = new AbortController();
      reconnectRetry = retry;
      const retryIsCurrent = () => isCurrent() && !retry.signal.aborted;
      void (async () => {
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          if (!retryIsCurrent()) return;
          try {
            await refreshRoster(mine, retryIsCurrent);
            return;
          } catch {
            if (attempt >= attempts) return;
            await sleep(Math.min(maxMs, baseMs * 2 ** (attempt - 1)), retry.signal);
          }
        }
      })();
    });
    owner.on("disconnect", () => {
      if (!isCurrent()) return;
      reconnectRetry?.abort();
      reachable("offline", mine);
    });
    owner.on("connect_error", (error: unknown) => {
      if (!isCurrent()) return;
      // A refusal is an answer, not an outage: the relay is up, and the socket has stopped.
      if (error instanceof RelayCredentialRefusedError) {
        reachable("online", mine);
        if (isCurrent()) options.onRefused?.(error);
        return;
      }
      reachable("offline", mine);
    });
  }

  return {
    async start() {
      const mine = ++generation;
      // This start supersedes whatever came before it, including the socket a previous one opened:
      // one registry means one socket, and re-dialling on top of a live one would double every
      // event it delivers.
      startupRetry?.abort();
      const retry = new AbortController();
      startupRetry = retry;
      stopSocket();
      for (let attempt = 1; ; attempt += 1) {
        try {
          const token = await authenticate();
          if (mine !== generation) return "superseded";
          const machines = await fetchSnapshot(token);
          // Checked after each await: `stop` is the effect cleanup, so a window closed mid-flight
          // must not publish a roster or open a socket nobody will ever disconnect.
          if (mine !== generation) return "superseded";
          options.onMachines(machines);
          reachable("online", mine);
          openSocket(token, mine);
          return mine === generation ? "started" : "superseded";
        } catch (error) {
          // Rethrown on the last attempt rather than swallowed, so the caller has something to put
          // in front of the user. Retrying first is what makes the common case - one failed fetch
          // against a relay on somebody else's laptop - heal itself.
          // A stop is an unmount: there is nobody left to tell, so it abandons quietly rather than
          // rejecting into a handler whose component has gone.
          if (mine !== generation) return "superseded";
          /*
           * A refusal is final and is not an outage (#203 §F). The relay answered - it is reachable -
           * and said this key will never mint a token, so retrying spends four round trips to learn
           * nothing, and marking the relay offline would put up "Relay network disconnected" over a
           * relay that is fine. Thrown straight away so the caller can say what actually happened.
           */
          if (error instanceof RelayCredentialRefusedError) {
            // Said as reachable, not merely left alone: an earlier start that exhausted its retries
            // may have marked this relay offline, and that bar must not outlive the relay's answer.
            reachable("online", mine);
            throw error;
          }
          // On the *last* attempt only. A retry in progress is not yet an outage, and reporting one
          // per attempt would put the bar up during the ordinary LAN blip these retries exist for.
          if (attempt >= attempts) {
            reachable("offline", mine);
            throw error;
          }
          await sleep(Math.min(maxMs, baseMs * 2 ** (attempt - 1)), retry.signal);
          if (mine !== generation) return "superseded";
        }
      }
    },
    refresh: () => refreshRoster(generation),
    stop() {
      generation += 1;
      // Woken rather than left to expire: the loop is abandoned either way, but an armed timer and
      // an unsettled promise outlive the component that owned them.
      startupRetry?.abort();
      startupRetry = undefined;
      stopSocket();
    },
  };
}
