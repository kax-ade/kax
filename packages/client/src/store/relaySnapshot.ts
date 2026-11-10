/**
 * **What a relay context looked like the last time its relay answered**, so a client whose relay is
 * unreachable can still show the machines and conversations the user came to look at.
 *
 * # Why this is a cache and not a source
 *
 * A live answer always wins. `seedRelaySnapshot` applies a snapshot only into a context whose roster
 * is still empty, and `setMachines` throws the whole seeded set away on the first roster push. The
 * alternative — merging — cannot express "this machine is gone", because a machine removed from the
 * relay is exactly a machine absent from the new answer and present in the old one.
 *
 * # Two document families, and why transcripts are the second
 *
 * The roster is small, bounded by the workspace, and worth writing whenever it changes. A transcript
 * is neither, so it is written per session, only for sessions a panel actually opened, capped, and
 * pruned — and skipped entirely where {@link ConfigStore} is `localStorage`, since a browser tab has
 * a ~5 MiB quota for *all* of CADRE's config and one long conversation would eat it.
 *
 * # The shell's two hard limits, which shape the names and the caps
 *
 * `packages/client/src-tauri/src/config.rs` is the authority and it refuses rather than truncates:
 *
 * - **A document is at most 512 KiB** (`MAX_BYTES`). So a transcript is trimmed to
 *   {@link TRANSCRIPT_MAX_BYTES} *after serialising*, oldest events first — an event-count cap alone
 *   cannot bound bytes, because one event can carry a whole file.
 * - **A name segment is at most 64 characters** of `[A-Za-z0-9._-]`. `<serverId>.<machineId>.<sessionId>`
 *   is three cuids and 77 characters, so the obvious name is *unrepresentable*: it would be refused on
 *   every write, silently, for the life of the feature. Hence {@link transcriptKey} — two short
 *   digests, one of the relay and one of the session, which keeps per-relay pruning a prefix match.
 *
 * A digest can collide, and a collision here would show one conversation's transcript under another
 * session's name. So the document **carries the triple it was written for** and the read verifies it:
 * a collision degrades to a cache miss rather than to wrong content on screen.
 *
 * # Every failure here is swallowed
 *
 * A cache that cannot be written must not become a product error — the in-memory state is unaffected
 * and the user's next action has nothing to do with the disk. Disk-full is a measured condition on
 * this machine, not a hypothetical one.
 */

import type { OrgTree, ProjectInfo, SessionEventMsg, SessionRoundSummaryMsg, SessionSummary } from "@cadre/protocol";
import type { MachineRow } from "./context.js";
import type { ConfigStore } from "./configStore.js";

/** Bumped when the shape changes incompatibly; a document from another version is discarded. */
export const SNAPSHOT_VERSION = 1;
/**
 * Newest events kept per cached transcript, before the byte cap is applied.
 *
 * A first pass so the byte trim below has a bounded amount of work to do, not the real limit — see
 * {@link TRANSCRIPT_MAX_BYTES}.
 */
export const TRANSCRIPT_MAX_EVENTS = 2_000;
/**
 * Serialised ceiling for one cached transcript.
 *
 * Comfortably under the shell's 512 KiB refusal, with room for the envelope. The trim drops the
 * *oldest* events: an offline reader is coming back to the end of a conversation.
 */
export const TRANSCRIPT_MAX_BYTES = 384 * 1024;
/** Cached transcripts kept per relay. Pruned after each snapshot write. */
export const SNAPSHOT_MAX_SESSIONS = 50;
/**
 * Serialised ceiling for the roster document, and the reason it needs one.
 *
 * "The roster is small, bounded by the workspace" is an assumption, not a bound: the document holds
 * every session and every project in the workspace plus the org tree, and at a few hundred bytes per
 * summary that crosses the shell's 512 KiB refusal somewhere around fifteen hundred sessions. Past
 * that the write is refused, the failure is swallowed, and the workspace silently has no cached
 * roster at all — for exactly the large multi-machine workspaces this feature is aimed at.
 *
 * So the roster is trimmed to fit rather than being allowed to fail: {@link trimSnapshot} drops the
 * oldest sessions until it does.
 */
export const SNAPSHOT_MAX_BYTES = 384 * 1024;

/**
 * Serialised size in **bytes**, which is what the shell measures.
 *
 * `String.length` is UTF-16 code units, and `config.rs` compares `body.len()` — UTF-8 bytes. Any
 * transcript averaging over ~1.37 bytes per character passes a `.length` check and is then refused
 * by the shell, silently, with the trim loop never having run. A CJK conversation is three bytes a
 * character, and this repo ships a `zh-CN` catalog, so that is the ordinary case rather than a
 * pathological one.
 */
function byteLength(body: string): number {
  return new TextEncoder().encode(body).length;
}

/**
 * A session's start time as a number, with a floor rather than a `NaN`.
 *
 * `load` deliberately validates nothing below the three collections, so a cached summary may carry a
 * missing or malformed `startedAt` — and `Date.parse` answers `NaN` for those. A `NaN` in a
 * comparator makes it inconsistent, and an inconsistent comparator does not merely misorder: it
 * makes "keeps the newest" an arbitrary claim, silently. Sorting such a row to the *back* is the
 * honest degradation, since an undated session is the one there is least reason to keep. Raised by
 * a second review.
 */
export function startedAtMs(session: { startedAt?: string }): number {
  const at = Date.parse(session.startedAt ?? "");
  return Number.isNaN(at) ? 0 : at;
}

const SNAPSHOT_PREFIX = "snapshots";
/**
 * The transcript family's directory.
 *
 * Not `relay-transcripts`: a prefix is validated as a segment and must not start with `-`, which
 * this does not, but the short form keeps the whole name well inside the 64-character limit and
 * leaves no doubt that the second segment is a digest rather than an id.
 */
const TRANSCRIPT_PREFIX = "relaytx";

export interface RelaySnapshot {
  version: typeof SNAPSHOT_VERSION;
  /** Epoch ms this was recorded, for the offline bar's "as of" line. */
  takenAt: number;
  machines: MachineRow[];
  /** By `machineId`, matching how the roster is keyed. */
  sessions: Record<string, SessionSummary[]>;
  projects: Record<string, ProjectInfo[]>;
  org?: OrgTree;
}

export interface CachedTranscript {
  takenAt: number;
  events: SessionEventMsg[];
  /** The same previews and header metadata the indexed view drew, rather than its replay ring. */
  rounds?: SessionRoundSummaryMsg[];
}

/** The stored form: the triple is carried so a digest collision cannot serve the wrong events. */
interface StoredTranscript extends CachedTranscript {
  version: typeof SNAPSHOT_VERSION;
  serverId: string;
  machineId: string;
  sessionId: string;
}

export interface RelaySnapshotStore {
  load(serverId: string): Promise<RelaySnapshot | undefined>;
  save(serverId: string, snapshot: RelaySnapshot): Promise<void>;
  loadTranscript(serverId: string, machineId: string, sessionId: string): Promise<CachedTranscript | undefined>;
  saveTranscript(serverId: string, machineId: string, sessionId: string, transcript: CachedTranscript): Promise<void>;
  /** Drop every cached transcript for this relay outside `keep`. */
  prune(serverId: string, keep: readonly (readonly [string, string])[]): Promise<void>;
  /**
   * Keep only this server's `max` most recently written transcripts.
   *
   * For a context with no roster to prune against - the local daemon, whose sessions are every
   * transcript on the disk - recency of *opening* is the thing worth keeping: a three-month-old
   * conversation the user opened this morning is the one they will open again. Opening one writes
   * it (the attach replay schedules a write), so the newest `takenAt` is the most recently opened.
   */
  pruneOldest(serverId: string, max: number): Promise<void>;
  clear(serverId: string): Promise<void>;
}

/**
 * A short, stable, filename-safe digest — FNV-1a over UTF-16 code units, base36, zero-padded to 7.
 *
 * Deliberately **not** a cryptographic hash: nothing here is a security boundary (the read verifies
 * the triple, and the shell validates the name), and pulling a hash into the boot path to build a
 * cache key would be a cost with no buyer. 32 bits over the ~50 documents a relay keeps is a
 * collision chance around one in four million, and a collision is a cache miss.
 */
function digest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    // `Math.imul` keeps this a 32-bit multiply; `*` would go through a double and lose the low bits.
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, "0");
}

/**
 * One transcript's document name: `relaytx/<relay>-<session>`, 15 characters of digest.
 *
 * Two digests rather than one over the whole triple, so `prune` and `clear` can select this relay's
 * documents with a prefix match — the only per-relay filter a flat directory listing can offer.
 * `|` separates the pair because it cannot occur in an id, so no two distinct pairs can produce
 * the same input string.
 */
function transcriptKey(serverId: string, machineId: string, sessionId: string): string {
  return `${TRANSCRIPT_PREFIX}/${digest(serverId)}-${digest(`${machineId}|${sessionId}`)}`;
}

/**
 * A document name is not a path (`configStore.ts`): the shell refuses anything that is not one or two
 * `[A-Za-z0-9._-]` segments, neither starting with `.` or `-`. Ids are relay-minted cuids, but this
 * module does not get to *assume* that about a value it names a file after, so anything else is
 * folded to `_` and the result is bounded.
 */
function segment(value: string): string {
  const folded = value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.-]+/, "_").slice(0, 48);
  return folded === "" ? "_" : folded;
}

/**
 * Bring a roster snapshot inside {@link SNAPSHOT_MAX_BYTES} by dropping its **oldest sessions**.
 *
 * Sessions first, and only sessions, because they are the unbounded part: the machine roster and the
 * org tree are bounded by the workspace and are what the sidebar cannot draw a single row without,
 * while a session list is arbitrarily long and degrades gracefully — fewer cached conversations, and
 * the rest of the workspace still legible.
 *
 * Halving rather than dropping one at a time, for the reason the transcript trim gives: the common
 * case needs no trim at all and the pathological one must not become a thousand `JSON.stringify`
 * calls on the UI thread.
 *
 * Exported for its test. A snapshot that still will not fit with **no** sessions at all is returned
 * as it is: the write will be refused and swallowed, which is the same outcome as before, and there
 * is nothing further to drop that would leave a useful document behind.
 */
export function trimSnapshot(snapshot: RelaySnapshot): RelaySnapshot {
  let sessions = snapshot.sessions;
  let held: RelaySnapshot = { ...snapshot, sessions };
  let count = Object.values(sessions).reduce((sum, list) => sum + list.length, 0);
  while (byteLength(JSON.stringify(held)) > SNAPSHOT_MAX_BYTES && count > 0) {
    const target = Math.floor(count / 2);
    // Oldest first, across every machine at once: a workspace whose sessions all live on one box
    // must be trimmed as readily as one that spreads them.
    const ordered = Object.entries(sessions)
      .flatMap(([machineId, list]) => list.map((session) => ({ machineId, session })))
      .sort((a, b) => startedAtMs(b.session) - startedAtMs(a.session))
      .slice(0, target);
    sessions = {};
    for (const { machineId, session } of ordered) (sessions[machineId] ??= []).push(session);
    held = { ...snapshot, sessions };
    count = target;
  }
  return held;
}

export function createRelaySnapshotStore(config: ConfigStore): RelaySnapshotStore {
  // One write in flight and one newest replacement per document. Queue only the bounded JSON,
  // so closing panes quickly neither reorders their saved previews nor retains raw transcripts.
  const transcriptWrites = new Map<string, { next?: string; done: Promise<void> }>();
  function writeTranscriptBody(name: string, body: string): Promise<void> {
    const pending = transcriptWrites.get(name);
    if (pending !== undefined) {
      pending.next = body;
      return pending.done;
    }
    const job = { next: body as string | undefined, done: Promise.resolve() };
    transcriptWrites.set(name, job);
    job.done = (async () => {
      try {
        while (job.next !== undefined) {
          const latest = job.next;
          job.next = undefined;
          try {
            await config.write(name, latest);
          } catch {
            // A failed cache write must still let the newest replacement run.
          }
        }
      } finally {
        transcriptWrites.delete(name);
      }
    })();
    return job.done;
  }

  const snapshotDoc = (serverId: string) => `${SNAPSHOT_PREFIX}/${segment(serverId)}`;

  async function readJson<T>(name: string): Promise<T | undefined> {
    try {
      const body = await config.read(name);
      if (body === undefined) return undefined;
      return JSON.parse(body) as T;
    } catch {
      // A corrupt or oversized document is discarded, never repaired: everything it held is
      // something the relay can send again.
      return undefined;
    }
  }

  async function writeJson(name: string, value: unknown): Promise<void> {
    try {
      await config.write(name, JSON.stringify(value));
    } catch {
      // See the header: a cache write is never a user-visible failure.
    }
  }

  /** This relay's transcript documents, as names `read`/`remove` will accept. */
  async function ownTranscripts(serverId: string): Promise<string[]> {
    const mine = `${TRANSCRIPT_PREFIX}/${digest(serverId)}-`;
    try {
      const listed = await config.list(TRANSCRIPT_PREFIX);
      return listed.map(({ name }) => name).filter((name) => name.startsWith(mine));
    } catch {
      return [];
    }
  }

  return {
    async load(serverId) {
      const held = await readJson<RelaySnapshot>(snapshotDoc(serverId));
      if (held === undefined || held.version !== SNAPSHOT_VERSION) return undefined;
      /*
        Checked no further than the version and the shape of the three collections.

        Everything below is redrawn from the store and a malformed *field* costs one stale row, not a
        boot failure — so validating field by field would buy nothing and would need a second copy of
        the protocol's schemas in the boot path. The version gate is what stops a differently shaped
        document being read at all, which is the failure that would matter.
      */
      if (!Array.isArray(held.machines)) return undefined;
      return {
        version: SNAPSHOT_VERSION,
        takenAt: typeof held.takenAt === "number" ? held.takenAt : 0,
        machines: held.machines,
        sessions: held.sessions ?? {},
        projects: held.projects ?? {},
        org: held.org,
      };
    },

    async save(serverId, snapshot) {
      await writeJson(snapshotDoc(serverId), trimSnapshot(snapshot));
    },

    async loadTranscript(serverId, machineId, sessionId) {
      const held = await readJson<StoredTranscript>(transcriptKey(serverId, machineId, sessionId));
      if (held === undefined || held.version !== SNAPSHOT_VERSION) return undefined;
      /*
        The digest collision guard. Without it, two sessions whose digests collide would show each
        other's conversation — a wrong answer rendered with a confident "as of" date, which is worse
        than no answer. A mismatch is a miss.
      */
      if (held.serverId !== serverId || held.machineId !== machineId || held.sessionId !== sessionId) {
        return undefined;
      }
      if (!Array.isArray(held.events)) return undefined;
      return { takenAt: held.takenAt, events: held.events, ...(Array.isArray(held.rounds) ? { rounds: held.rounds } : {}) };
    },

    saveTranscript(serverId, machineId, sessionId, transcript) {
      // Browser mode caches metadata only. See the header.
      if (!config.external) return Promise.resolve();
      let events = transcript.events.length > TRANSCRIPT_MAX_EVENTS
        ? transcript.events.slice(-TRANSCRIPT_MAX_EVENTS)
        : transcript.events;
      const stored = (): StoredTranscript => ({
        version: SNAPSHOT_VERSION,
        takenAt: transcript.takenAt,
        serverId,
        machineId,
        sessionId,
        events,
        ...(events === transcript.events && transcript.rounds !== undefined ? { rounds: transcript.rounds } : {}),
      });
      /*
        Trim to the byte ceiling by halving, oldest first.

        The event cap cannot bound this on its own: one event can carry a whole file, so a
        two-event transcript can exceed the shell's limit and be refused outright. Halving rather
        than dropping one at a time because the common case needs no trim at all and the pathological
        case must not become a thousand `JSON.stringify` calls on the UI thread.
      */
      let body = JSON.stringify(stored());
      while (byteLength(body) > TRANSCRIPT_MAX_BYTES && events.length > 1) {
        events = events.slice(Math.ceil(events.length / 2));
        body = JSON.stringify(stored());
      }
      // A single event that is still too large is dropped rather than written: the shell would
      // refuse it anyway, and a `saveTranscript` that always fails is worth not attempting.
      if (byteLength(body) > TRANSCRIPT_MAX_BYTES) return Promise.resolve();
      return writeTranscriptBody(transcriptKey(serverId, machineId, sessionId), body);
    },

    async prune(serverId, keep) {
      if (!config.external) return;
      const wanted = new Set(keep.map(([machineId, sessionId]) => transcriptKey(serverId, machineId, sessionId)));
      for (const name of await ownTranscripts(serverId)) {
        if (wanted.has(name)) continue;
        try {
          await config.remove(name);
        } catch {
          // An unpruned document costs disk, not correctness.
        }
      }
    },

    async pruneOldest(serverId, max) {
      if (!config.external) return;
      const mine = `${TRANSCRIPT_PREFIX}/${digest(serverId)}-`;
      let listed: { name: string; contents: string }[];
      try {
        listed = (await config.list(TRANSCRIPT_PREFIX)).filter(({ name }) => name.startsWith(mine));
      } catch {
        return;
      }
      if (listed.length <= max) return;
      /*
        Only the stamp is wanted, and it is the second key `saveTranscript` writes - so it is read off
        the front of the document rather than by parsing up to 384 KiB of events per document. One
        whose stamp is not where it should be is the first to go.
      */
      const takenAt = ({ contents }: { contents: string }): number => {
        const match = /^\{"version":\d+,"takenAt":(\d+)/.exec(contents.slice(0, 64));
        return match === null ? 0 : Number(match[1]);
      };
      const oldestFirst = listed.map((doc) => ({ name: doc.name, at: takenAt(doc) })).sort((a, b) => a.at - b.at);
      for (const { name } of oldestFirst.slice(0, oldestFirst.length - max)) {
        try {
          await config.remove(name);
        } catch {
          // An unpruned document costs disk, not correctness.
        }
      }
    },

    async clear(serverId) {
      const prefix = `${TRANSCRIPT_PREFIX}/${digest(serverId)}-`;
      const pending: Promise<void>[] = [];
      for (const [name, job] of transcriptWrites) {
        if (!name.startsWith(prefix)) continue;
        job.next = undefined;
        pending.push(job.done);
      }
      // A sign-out must not leave an older in-flight write able to recreate the deleted preview.
      await Promise.all(pending);
      const names = [snapshotDoc(serverId), ...await ownTranscripts(serverId)];
      for (const name of names) {
        try {
          await config.remove(name);
        } catch {
          // As above.
        }
      }
    },
  };
}
