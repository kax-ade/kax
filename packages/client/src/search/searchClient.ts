/**
 * The correlator for `session.search`, and the fan-out across machines.
 *
 * # Why this is not just `engine.send`
 *
 * A search is a request/reply pair over a wire that carries everything else too, so it needs the
 * same four things `DaemonFsClient` needed and for the same reasons: a `requestId` map so a reply
 * finds its caller, a deadline so a daemon too old to know this command does not leave the UI
 * spinning forever (`SessionManager::handle` ends in a catch-all that drops silently, so a missing
 * feature looks exactly like a slow one), a `request.cancel` when the user retypes, and a
 * `failAll` when the connection goes, because the daemon has already forgotten what the closed
 * socket asked for.
 *
 * # Why the fan-out lives here rather than in the panel
 *
 * One query is *N* requests, one per machine, and the interesting behaviour is all in how their
 * replies combine:
 *
 * - **Incremental.** Hits render as each machine answers. Waiting for the slowest turns a search
 *   across a laptop that is awake and a build box that is asleep into a search that takes as long
 *   as the build box.
 * - **A machine that fails is a fact, not an exception.** One unreachable machine must not fail the
 *   search; it must appear in the coverage report so the banner can say so. A partial answer that
 *   looks complete is the failure mode this whole feature has to avoid, because the user reads "no
 *   results" as "it is not there" and stops looking.
 * - **Scores do not cross machines.** `search.ts` says a hit's score is comparable only within one
 *   reply, so relevance ordering normalizes per machine before merging (see `sortHits`).
 */

import type {
  ClientCommandMsg,
  DaemonEventMsg,
  SessionSearchCmdMsg,
  SessionSearchHitMsg,
  SessionSearchResultMsg,
} from "@cadre/protocol";

/**
 * A search minus its addressing.
 *
 * `machineId` and `requestId` are this client's business - the first because a query naming two
 * machines is two requests rather than one request carrying a list, the second because a caller
 * that mints its own correlation id can collide with the one the client is already using.
 */
export type SearchQuery = Omit<SessionSearchCmdMsg, "type" | "machineId" | "requestId">;

/** What this module needs from the engine. Structural, so a test supplies a few lines. */
export interface SearchWire {
  /**
   * Put a command on the wire, reporting whether it left.
   *
   * `void` is allowed because a wire with no opinion has always meant "as far as anyone here knows,
   * it went" - the engine's own `send` documents that convention, and only an explicit `false` is a
   * drop the transport actually observed. `MultiMachineTransport` returns exactly that for a
   * `session.search` naming a machine it has no client for, which is the case this signature exists
   * to carry: see the fast-fail in {@link SearchClient.searchOne}.
   */
  send(command: ClientCommandMsg): void | boolean;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /** Connection state. Only `"disconnected"` refuses up front, as in `DaemonFsClient`. */
  status?(): string;
  onStatusChange?(handler: (status: string) => void): () => void;
}

export interface SearchClientOptions {
  /**
   * How long one machine may stay silent before it is written off.
   *
   * Generous by request standards because a cold search reads transcripts off disk, and short
   * enough that a daemon which will never answer is reported inside one attention span. The daemon
   * enforces its own scan budget well under this.
   */
  timeoutMs?: number;
  /** Correlation-id prefix. Randomized per instance so two clients on one wire cannot collide. */
  idPrefix?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** How one machine's part of a search ended. */
export type MachineSearchState = "pending" | "ok" | "failed";

/** What one machine contributed, and at what cost - the raw material of the coverage banner. */
export interface MachineCoverage {
  readonly machineId: string;
  readonly state: MachineSearchState;
  readonly hits: number;
  readonly scannedSessions: number;
  readonly scannedBytes: number;
  /** The daemon stopped on a budget rather than at the end of its history. */
  readonly truncated: boolean;
  /** Present when `state` is `"failed"`: a timeout, a refusal, or a dropped connection. */
  readonly error?: string;
  /** Feed back as `cursor` to continue this machine. Opaque. */
  readonly nextCursor?: string;
}

export interface SearchProgress {
  readonly hits: readonly SessionSearchHitMsg[];
  readonly coverage: readonly MachineCoverage[];
  /** Every machine has either answered or failed. */
  readonly done: boolean;
}

export interface SearchRunOptions {
  signal?: AbortSignal;
  /** Called after every machine's reply, so results render before the slowest one lands. */
  onProgress?: (progress: SearchProgress) => void;
}

interface Pending {
  settle(event: DaemonEventMsg): void;
  fail(error: Error): void;
  /** Tell the daemon to stop scanning. Best effort; see the `cancel` closure in `searchOne`. */
  cancel(): void;
}

export class SearchClient {
  private readonly wire: SearchWire;
  private readonly timeoutMs: number;
  private readonly prefix: string;
  private readonly pending = new Map<string, Pending>();
  private readonly unsubscribe: (() => void)[] = [];
  private counter = 0;

  constructor(wire: SearchWire, options: SearchClientOptions = {}) {
    this.wire = wire;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.prefix = `${options.idPrefix ?? "search"}-${Math.random().toString(36).slice(2, 8)}`;
    this.unsubscribe.push(
      wire.onEvent((event) => this.onEvent(event)),
      wire.onStatusChange?.((status) => this.onStatus(status)) ?? (() => {}),
    );
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    // Cancelled, unlike the connection cases below: the wire here is very likely still open - the
    // controller disposes this when it is replaced - and a scan nobody will read is a machine
    // reading its disk for the sake of an answer that has nowhere to go. The daemon's own budget
    // would end it in seconds either way; this ends it now.
    this.failAll(new Error("the search client was disposed"), { cancel: true });
  }

  private onStatus(status: string): void {
    if (status === "connected" || this.pending.size === 0) return;
    const what = status === "disconnected" ? "closed" : "was replaced";
    // No cancel: the socket that carried the request is the socket that is gone, so there is
    // nothing to send it down and the daemon has already forgotten what it asked.
    this.failAll(new Error(`the daemon connection ${what} before the search finished`));
  }

  private failAll(error: Error, opts: { cancel?: boolean } = {}): void {
    // Snapshot: `fail` deletes from the map it is iterating.
    for (const entry of [...this.pending.values()]) {
      if (opts.cancel) entry.cancel();
      entry.fail(error);
    }
    this.pending.clear();
  }

  private nextId(): string {
    this.counter += 1;
    return `${this.prefix}-${this.counter.toString(36)}`;
  }

  private onEvent(event: DaemonEventMsg): void {
    const requestId = (event as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string") return;
    this.pending.get(requestId)?.settle(event);
  }

  /**
   * One machine's answer.
   *
   * Rejects on a timeout, a dropped connection, or a wire that refuses the send. A daemon that
   * *answers* with `error` set resolves instead: that is a reply, and the coverage report renders a
   * stated refusal very differently from silence.
   */
  searchOne(
    machineId: string,
    query: SearchQuery,
    opts: { signal?: AbortSignal } = {},
  ): Promise<SessionSearchResultMsg> {
    const requestId = this.nextId();
    const command: SessionSearchCmdMsg = { type: "session.search", machineId, requestId, ...query };
    return new Promise<SessionSearchResultMsg>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        this.pending.delete(requestId);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error) => {
        done();
        reject(error);
      };
      // Tell the daemon to stop rather than finish a scan nobody will read. Best effort: a wire
      // that already threw on `send` cannot be reached with this either.
      const cancel = () => {
        try {
          this.wire.send({ type: "request.cancel", requestId });
        } catch {
          /* the connection is gone, and with it the daemon's memory of the request */
        }
      };
      const onAbort = () => {
        cancel();
        fail(new Error("the search was cancelled"));
      };

      if (this.wire.status?.() === "disconnected") {
        reject(new Error(`machine "${machineId}" cannot be searched: there is no daemon connection`));
        return;
      }
      if (opts.signal?.aborted) {
        reject(new Error("the search was cancelled"));
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, {
        settle: (event) => {
          if (event.type !== "session.search.result") return;
          // A `requestId` correlates; it does not identify. A reply stamped with another machine is
          // an answer about history the user did not ask about, and merging it would attribute one
          // machine's conversations to another.
          if (event.machineId !== machineId) {
            fail(new Error(`the search of "${machineId}" was answered by "${event.machineId}"`));
            return;
          }
          done();
          resolve(event);
        },
        fail,
        cancel,
      });
      timer = setTimeout(() => {
        cancel();
        fail(new Error(`machine "${machineId}" did not answer the search within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      try {
        /*
         * `=== false`, not falsiness, matching the engine's own convention: a wire that returns
         * `void` has said nothing, and treating that as a drop would fail every search.
         *
         * Failing here rather than letting the deadline do it is the whole point. A pool routes a
         * search by `machineId`, so a machine that has left - a relay key refused, a daemon gone
         * since the roster was read - has no client to take the frame and `send` says so
         * immediately. Waiting the full timeout for a fact already in hand costs 15 seconds of
         * spinner per departed machine, and a fan-out is where several of them arrive at once: the
         * coverage banner cannot say "no answer from Buildbox" until the slowest row settles, so
         * one absent machine delays the report about every other one.
         */
        if (this.wire.send(command) === false) {
          fail(new Error(`machine "${machineId}" could not be reached: the search was not delivered`));
          return;
        }
      } catch (err) {
        // The pending entry, the timer and the abort listener are already installed; rejecting
        // without `done()` would leave all three behind for a request that never left.
        const why = err instanceof Error ? err.message : String(err);
        fail(new Error(`the search could not be sent to machine "${machineId}": ${why}`));
      }
    });
  }

  /**
   * Every machine at once, reporting as each one answers.
   *
   * Never rejects for a machine's sake: the promise settles when all of them have, and a machine
   * that timed out is a `"failed"` row in `coverage` rather than a thrown error. That asymmetry is
   * the point - one asleep build box must not cost the user the results from the laptop in front of
   * them, and it must not do so silently either.
   */
  async searchAll(
    machineIds: readonly string[],
    query: SearchQuery,
    opts: SearchRunOptions = {},
  ): Promise<SearchProgress> {
    const coverage = new Map<string, MachineCoverage>();
    const hits = new Map<string, SessionSearchHitMsg[]>();
    for (const machineId of machineIds) {
      coverage.set(machineId, {
        machineId,
        state: "pending",
        hits: 0,
        scannedSessions: 0,
        scannedBytes: 0,
        truncated: false,
      });
    }

    // Machine order, then reply order within a machine: a stable base for the UI to re-sort.
    // Built from `machineIds` rather than from map iteration so the list cannot reshuffle under the
    // user's cursor when a late machine lands.
    const snapshot = (): SearchProgress => ({
      hits: machineIds.flatMap((machineId) => hits.get(machineId) ?? []),
      coverage: machineIds.map((machineId) => coverage.get(machineId)!),
      done: machineIds.every((machineId) => coverage.get(machineId)!.state !== "pending"),
    });

    await Promise.all(
      machineIds.map(async (machineId) => {
        try {
          const signal = opts.signal;
          const result = await this.searchOne(machineId, query, signal ? { signal } : {});
          hits.set(machineId, [...result.hits]);
          coverage.set(machineId, {
            machineId,
            // A daemon that answered with `error` set did answer: a failure with a reason, which
            // reads differently from a machine that never replied at all.
            state: result.error === undefined ? "ok" : "failed",
            hits: result.hits.length,
            scannedSessions: result.scannedSessions,
            scannedBytes: result.scannedBytes,
            truncated: result.truncated,
            ...(result.error === undefined ? {} : { error: result.error }),
            ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
          });
        } catch (err) {
          coverage.set(machineId, {
            machineId,
            state: "failed",
            hits: 0,
            scannedSessions: 0,
            scannedBytes: 0,
            truncated: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        opts.onProgress?.(snapshot());
      }),
    );

    return snapshot();
  }
}

export function createSearchClient(wire: SearchWire, options: SearchClientOptions = {}): SearchClient {
  return new SearchClient(wire, options);
}
