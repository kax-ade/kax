import {
  b64,
  b64decode,
  boxOpen,
  convertPublicKey,
  convertSecretKey,
  secretboxOpen,
} from "@cadre/crypto";
import { normalizeClaudeTranscript, normalizeCodexRollout, type NormalizedEvent } from "@cadre/adapter/normalize";
import type { ArchiveChunkEntry, ArchiveContentsResponse, ArchiveProjectionEntry } from "@cadre/protocol";
import type { MachineKeyPinStore } from "@cadre/transport/client";
import { readPortableTranscript, type PortableTranscriptInfo } from "./portable-transcript.js";

/**
 * How much of the transcript the first window holds: **8 MB of plaintext, counted back from the
 * end of the file**, with {@link ARCHIVE_WINDOW_BYTES} more per step as the reader scrolls up.
 *
 * This replaces a refusal. The constant used to be a *ceiling on the whole archive* (32 MB, issue
 * #224) and the read threw when it was crossed, which made a 67 MB Claude or 308 MB Codex session
 * impossible to open **at all** — a dead path rather than a slow one. Every long session in the
 * local corpus was on the wrong side of it.
 *
 * Bytes, not records, deliberately: the largest single Claude record measured locally is 1.35 MB,
 * so a record bound says nothing about memory, which is what is actually being defended. Chunks are
 * the granularity because a chunk is the smallest thing that can be decrypted — `FLUSH_SIZE_THRESHOLD`
 * (256 KB) is a *minimum* flush trigger and nothing caps a chunk's size, so "the last k chunks" would
 * have unbounded cost. The window is chosen by prefix-summing `ArchiveChunkEntry.size`, which is the
 * exact plaintext length of each chunk (`crates/cadre-archive/src/archiver.rs`, `delta.len()`), so
 * every chunk's byte offset in the vendor file is known before anything is fetched.
 *
 * 8 MB is a quarter of {@link MAX_ARCHIVE_PLAINTEXT_BYTES} and far above the p90 of both corpora
 * (Claude median 712 KB; Codex p90 2.4 MB), so every session that opens today still opens whole,
 * with no seam — the window only appears on the long tail that could not be opened at all before.
 */
export const ARCHIVE_WINDOW_BYTES = 8 * 1024 * 1024;

/**
 * How much decrypted transcript this page will hold **in total**, across every step: 32 MB.
 *
 * `readArchive` runs in a browser tab, and its peak is roughly *twice* the plaintext — `parts` and
 * the concatenated copy are both live across {@link concatUint8} — plus the parsed `ClaudeThread`,
 * whose object overhead can be several times the source text again. A tab has on the order of a few
 * hundred MB of workable heap, so the safe plaintext ceiling is well under 100 MB.
 *
 * It is no longer a reason to refuse an archive: it is where {@link ArchiveReadResult.loadMore}
 * stops being offered. A reader who scrolls to the top of 32 MB of a 308 MB session has reached what
 * a page can hold, and the seam says so rather than the pane going blank.
 *
 * **What this does not bound: one chunk bigger than the ceiling.** By the time any code here can
 * weigh a chunk, `Response.arrayBuffer()` has already materialised the whole body, and
 * {@link secretboxOpen} then holds a plaintext copy of it — so a single 200 MB chunk is resident
 * before the accumulator gets a look in. Bounding that needs a byte-range read of the object, which
 * needs a chunk-range parameter on the relay's contents route; deferred (see the design's open
 * items). The window makes it rarer rather than impossible: an oversized chunk is only fetched when
 * it is the *last* one, or when the reader has scrolled back to it.
 */
export const MAX_ARCHIVE_PLAINTEXT_BYTES = 32 * 1024 * 1024;

/**
 * A byte bound as actually used, because `>` against a non-number is silently false: `bytes > NaN`
 * is `false`, so a caller passing `NaN` — a parsed config string, an arithmetic slip — would have
 * disabled every check in this file and nothing would have said so. `Infinity` disables it just as
 * thoroughly while at least being honest about it, and a negative or fractional bound is a mistake
 * rather than a policy. Anything that is not a non-negative safe integer falls back to the shipped
 * default: an unusable bound means the shipped one, never no bound.
 */
function boundedBytes(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) return fallback;
  return value;
}

function base64Bytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

export interface DecryptInputs {
  /** Caller's USK (b64 ed25519 secret key), required if unwrap.kind === "owner". */
  uskB64?: string;
  /** Caller's device secret key (b64 ed25519 secret key), required if unwrap.kind === "grant". */
  deviceSecretKeyB64?: string;
  /** Reconstructed org recovery secret (b64 ed25519), required if unwrap.kind === "org". */
  orgSecretKeyB64?: string;
  /**
   * Plaintext bytes per window step; defaults to {@link ARCHIVE_WINDOW_BYTES}. Injectable so a test
   * can trip the window with a few dozen bytes instead of allocating 8 MB. Clamped to `maxBytes`,
   * and anything that is not a non-negative safe integer is ignored in favour of the default.
   */
  windowBytes?: number;
  /**
   * Total plaintext this read will accumulate across every step; defaults to
   * {@link MAX_ARCHIVE_PLAINTEXT_BYTES}. Same validation as `windowBytes`; `NaN` must not mean
   * "unbounded".
   */
  maxBytes?: number;
  /** Optional fetch override for tests. */
  fetchImpl?: typeof fetch;
  /**
   * Shared TOFU machine key pin store (#927 / #876). When provided, every machine-issued unwrap
   * (`grant` and `owner`, excluding verified #980 relay-resealed grants) is checked against the
   * producing machine's pinned public key.
   */
  machineKeyPins?: MachineKeyPinStore;
  /**
   * Producing machine ID from caller context outside the `/contents` response (#927). When
   * supplied, a missing or disagreeing `contents.archive.machineId` is refused with
   * `machine-key-mismatch`.
   */
  expectedMachineId?: string;
  /**
   * Optional relay grant public key (#980) for verifying relay-resealed `grant` unwraps without
   * pinning the relay key as the machine key.
   */
  relayGrantPublicKey?: string;
}

export interface ArchiveReadResult {
  events: NormalizedEvent[];
  /**
   * The **window**, not the file: the accumulated suffix of the vendor transcript this read holds,
   * whole lines only. `windowStart` says where in the file it begins.
   *
   * Nothing in production consumes this — fork-resume shipped in Rust
   * (`crates/cadre-archive/src/fork.rs`) — so holding a suffix breaks no caller.
   */
  rawJsonl: string;
  /** Plaintext bytes decrypted and held, including the partial first line trimmed off `rawJsonl`. */
  bytesRead: number;
  /**
   * Where in the vendor transcript the held window begins, in bytes. **0 means the whole file is
   * held**, and anything else is a seam: earlier history exists and has not been read.
   *
   * The ordering key the design names, computed from the manifest's own chunk sizes. A view that
   * prepends history must number its events so that this offset — not the array index — decides
   * order, or every id churns on every extend.
   */
  windowStart: number;
  /** What the manifest's chunk sizes add up to: the archive's own claim about its total plaintext. */
  declaredTotalBytes: number;
  /** Which normalizer rendered `events`; carried so a view can phrase a vendor-specific caveat. */
  vendor: ArchiveContentsResponse["archive"]["vendor"];
  /**
   * Where `events` came from: the archive's **portable CADRE transcript** (the reconstructed history
   * the daemon sealed beside the raw one), or the vendor's raw transcript run through this page's
   * own normalizer. A projection is preferred whenever it is present and readable, so the same
   * archive renders the same history whichever readers this build happens to ship.
   */
  source: "projection" | "raw";
  /** Present exactly when `source` is `"projection"`. */
  projection?: PortableTranscriptInfo;
  /**
   * The decrypted ATIF document, when the projection is one (version 2): what "Export as ATIF"
   * writes out, with its media, as a bundle a consumer outside CADRE reads (`atif-bundle.ts`).
   */
  atifDocument?: string;
  /**
   * Load one more step of older history and return the **whole** accumulated window, re-normalized.
   *
   * Absent exactly when there is nothing more this page will read: either the window already starts
   * at byte 0, or it has reached {@link MAX_ARCHIVE_PLAINTEXT_BYTES}.
   *
   * Re-normalizing the whole suffix rather than normalizing the new part and concatenating is not
   * waste, it is the correctness condition. A Claude transcript is a DAG: which records are live
   * depends on siblings that may only now have come into the window, so the resolve has to run again
   * over everything held. It is idempotent and keeps no incremental thread state to get wrong.
   *
   * Calling it twice yields the same window twice rather than advancing twice — each call builds its
   * own state from the one captured here — so a double-fired scroll handler is harmless.
   */
  loadMore?: () => Promise<ArchiveReadResult>;
}

/**
 * `no-reader`: the archive has no portable transcript this build can read, **and** its vendor has no
 * raw reader here. The archive is retained and intact; it is just not displayable by this page, and
 * it is never guessed at through another vendor's parser.
 */
export type ArchiveReadFailure =
  | "no-key"
  | "decrypt-failed"
  | "fetch-failed"
  | "no-unwrap-secret"
  | "no-reader"
  | "machine-key-mismatch"
  | "digest-mismatch";

export class ArchiveReadError extends Error {
  constructor(
    public readonly reason: ArchiveReadFailure,
    message: string,
  ) {
    super(message);
    this.name = "ArchiveReadError";
  }
}

/** Everything a step needs that does not change between steps. */
interface WindowContext {
  /** Every chunk of the archive, oldest first: `keyId` then `index`, which is file order. */
  chunks: ArchiveChunkEntry[];
  /** Prefix sums of `chunk.size`, so `offsets[i]` is chunk `i`'s byte offset; `offsets[n]` is the total. */
  offsets: number[];
  /** Total plaintext across every step, i.e. where `loadMore` stops being offered. */
  ceiling: number;
  /** Plaintext per step. */
  step: number;
  vendor: ArchiveContentsResponse["archive"]["vendor"];
  keys: Map<number, string>;
  fetchImpl: typeof fetch;
}

/** The window as it stands: which chunks are held, and their plaintexts. */
interface WindowState {
  /** Index in `chunks` of the oldest chunk held. `chunks.length` means nothing is held yet. */
  cut: number;
  /** The held chunks' plaintexts, oldest first. */
  parts: readonly Uint8Array[];
  bytes: number;
}

/**
 * Read the **tail** of an archive, and hand back a way to walk further up it.
 *
 * The chunk list is sorted into file order and prefix-summed first, so the window is chosen from
 * declared sizes before a single byte is fetched. Nothing above the window is downloaded, decrypted
 * or paid for — which is the whole point on a 308 MB session.
 */
export async function readArchive(contents: ArchiveContentsResponse, inputs: DecryptInputs): Promise<ArchiveReadResult> {
  assertExpectedMachineId(contents, inputs);
  const chunks = [...contents.chunks].sort((a, b) => a.keyId - b.keyId || a.index - b.index);
  const ceiling = boundedBytes(inputs.maxBytes, MAX_ARCHIVE_PLAINTEXT_BYTES);
  const needsKeys = archiveNeedsKeys(contents, chunks);
  // Eagerly, but leniently: see `unwrapArchiveSessionKeys`. Before any fetch, so an archive that was
  // never shared with this caller says so without downloading anything. Pure-raw archives (#169)
  // need no unwrap keys at all.
  const keys = needsKeys ? unwrapArchiveSessionKeys(contents, inputs) : new Map<number, string>();
  const fetchImpl = inputs.fetchImpl ?? fetch;
  const declaredTotalBytes = chunkOffsets(chunks)[chunks.length]!;

  if (contents.projection !== undefined && projectionStillCovers(contents)) {
    const projected = await readProjection(contents.projection, keys, fetchImpl, ceiling);
    if (projected !== undefined) {
      return {
        events: projected.events,
        rawJsonl: "",
        bytesRead: contents.projection.size,
        // The projection is the whole reconstructed history in one object, so there is no seam to
        // draw: what it omitted (if anything) is reported through `projection.complete` instead.
        windowStart: 0,
        declaredTotalBytes,
        vendor: contents.archive.vendor,
        source: "projection",
        projection: projected.info,
        ...(projected.document === undefined ? {} : { atifDocument: projected.document }),
      };
    }
  }
  if (!hasRawReader(contents.archive.vendor)) {
    throw new ArchiveReadError(
      "no-reader",
      `no reader for ${contents.archive.vendor} transcripts and no portable transcript in this archive`,
    );
  }

  const ctx: WindowContext = {
    chunks,
    offsets: chunkOffsets(chunks),
    ceiling,
    // A step larger than the total this page will hold is a request that cannot be honoured; taking
    // the smaller of the two keeps one number in charge of memory.
    step: Math.min(boundedBytes(inputs.windowBytes, ARCHIVE_WINDOW_BYTES), ceiling),
    vendor: contents.archive.vendor,
    keys,
    fetchImpl,
  };
  return loadOlder(ctx, { cut: chunks.length, parts: [], bytes: 0 });
}

/** Whether any chunk or eligible projection in `contents` requires a symmetric decryption key. */
export function isPureRawArchive(contents: ArchiveContentsResponse): boolean {
  const chunksRaw = contents.chunks.length > 0
    ? contents.chunks.every((c) => c.encoding === "raw")
    : contents.archive.archiveMode === "raw";
  const projRaw = contents.projection === undefined || contents.projection.encoding === "raw";
  return chunksRaw && projRaw;
}

function archiveNeedsKeys(contents: ArchiveContentsResponse, chunks: readonly ArchiveChunkEntry[]): boolean {
  if (chunks.length === 0) {
    if (contents.archive.archiveMode === "raw") {
      return contents.projection !== undefined && contents.projection.encoding !== "raw";
    }
    return true;
  }
  const hasSealedChunk = chunks.some((c) => c.encoding !== "raw");
  const hasSealedProj = contents.projection !== undefined && contents.projection.encoding !== "raw";
  return hasSealedChunk || hasSealedProj;
}

/**
 * Verify a machine's public key against the shared TOFU pin store (#927 / #881).
 * Pins on first observation; throws `ArchiveReadError("machine-key-mismatch", ...)` on mismatch.
 */
export function verifyMachineKeyPin(
  pins: MachineKeyPinStore,
  machineId: string | undefined,
  publicKey: string,
  contextLabel = "machine",
): void {
  if (!machineId) {
    throw new ArchiveReadError("machine-key-mismatch", `${contextLabel} has no machineId to verify key pin`);
  }
  if (!publicKey) {
    throw new ArchiveReadError("machine-key-mismatch", `${contextLabel} for ${machineId} has no public key to verify`);
  }
  const pinned = pins.trust(machineId, publicKey);
  if (pinned !== publicKey) {
    throw new ArchiveReadError(
      "machine-key-mismatch",
      `${contextLabel} key for ${machineId} does not match locally pinned key`,
    );
  }
}

function assertExpectedMachineId(contents: ArchiveContentsResponse, inputs: DecryptInputs): void {
  if (inputs.expectedMachineId === undefined) return;
  if (!contents.archive.machineId) {
    throw new ArchiveReadError(
      "machine-key-mismatch",
      `archive ${contents.archive.sessionId} omitted machineId (expected ${inputs.expectedMachineId})`,
    );
  }
  if (contents.archive.machineId !== inputs.expectedMachineId) {
    throw new ArchiveReadError(
      "machine-key-mismatch",
      `archive ${contents.archive.sessionId} reports machineId ${contents.archive.machineId}, expected ${inputs.expectedMachineId}`,
    );
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The vendors whose **raw** transcript this page can normalize: the compatibility readers kept for
 * archives written before portable transcripts existed. Anything else is displayable only through a
 * projection.
 */
export function hasRawReader(vendor: string): boolean {
  return vendor === "claude" || vendor === "codex";
}

/**
 * Whether the archive's projection still describes the archive.
 *
 * A projection is built from whatever raw history existed at one instant, and a **resumed** session
 * appends more afterwards — and if that resume's own seal fails, `finalize` logs it and completes
 * the archive with the older revision still the newest confirmed one. Preferring it unconditionally
 * would then hide every turn the resume added, from an archive whose raw transcript has them: the
 * reader would be looking at a truthful rendering of a session that has since grown. So the
 * manifest's `coversBytes` is compared against the archive's own declared raw size, and a projection
 * that no longer covers it is not used.
 *
 * **Absent or zero means unknown, and unknown is trusted.** `coversBytes` is optional and additive, so
 * an older relay or an archive written before the field existed carries neither — and treating that
 * as "covers nothing" would send every one of those archives to the raw reader for no reason. The
 * same asymmetry applies to `declaredTotalBytes`: zero (an empty archive, or a manifest with no
 * chunks) cannot show a projection to be stale.
 */
function projectionStillCovers(contents: ArchiveContentsResponse): boolean {
  const covers = contents.projection?.coversBytes;
  if (covers === undefined || covers <= 0) return true;
  const declared = chunkOffsets(
    [...contents.chunks].sort((a, b) => a.keyId - b.keyId || a.index - b.index),
  ).at(-1)!;
  return declared <= covers;
}

/**
 * Fetch, decrypt and decode the archive's portable transcript, or `undefined` when it cannot be
 * used and the raw reader should be tried instead.
 *
 * **Every failure here falls back rather than throws**, the missing epoch key included: the raw
 * transcript is the archive and the projection a rendering of it, so a projection this page cannot
 * open must never make an otherwise readable archive unreadable. Weighed against `ceiling` before
 * the fetch, from the manifest's declared size, as a chunk is.
 *
 * # The bound is enforced twice, because the manifest is the relay's claim
 *
 * `entry.size` comes from a row the relay wrote, and the relay never sees a payload byte (#168/#169)
 * — so it is a declared size, not a measured one, and a manifest can under-report. `arrayBuffer()`
 * has already materialised the body by the time anything here could weigh it, which is the same
 * residual `readChunk` carries and states. What this function adds is the second half: the
 * **decrypted plaintext** is checked before it is parsed, so a body larger than the manifest claims
 * costs one buffer rather than that buffer plus a base64 decode plus a JSON tree. A response is
 * additionally refused outright when the server volunteers a `content-length` over the bound.
 *
 * Both checks fail **closed into the fallback**: an over-sized projection is not this page's problem
 * to solve, and the raw reader can still open the archive.
 */
async function readProjection(
  entry: ArchiveProjectionEntry,
  keys: Map<number, string>,
  fetchImpl: typeof fetch,
  ceiling: number,
): Promise<{ events: NormalizedEvent[]; info: PortableTranscriptInfo; document?: string } | undefined> {
  const isRaw = entry.encoding === "raw";
  const sessionKey = isRaw ? undefined : keys.get(entry.keyId);
  if ((!isRaw && sessionKey === undefined) || !(entry.size <= ceiling)) return undefined;
  const encodedCeiling = base64Bytes(ceiling);
  const wireCeiling = isRaw ? ceiling : encodedCeiling + 16;
  let res: Response;
  try {
    res = await fetchImpl(entry.getUrl);
  } catch {
    return undefined;
  }
  if (!res.ok) return undefined;
  try {
    const declared = res.headers.get("content-length");
    if (declared !== null && !(Number(declared) <= wireCeiling)) return undefined;
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    if (!(rawBytes.byteLength <= wireCeiling)) return undefined;
    if (isRaw && (!entry.sha256 || entry.sha256.length === 0)) return undefined;
    if (entry.sha256 && entry.sha256.length > 0) {
      const actual = await sha256Hex(rawBytes);
      if (actual !== entry.sha256) return undefined;
    }
    if (isRaw) {
      return readPortableTranscript(bytesToUtf8(rawBytes));
    }
    const plaintextB64 = secretboxOpen({ nonce: entry.nonce, ciphertext: b64(rawBytes) }, sessionKey!);
    if (plaintextB64 === null) return undefined;
    if (!(plaintextB64.length <= encodedCeiling)) return undefined;
    const plaintext = b64decode(plaintextB64);
    if (!(plaintext.byteLength <= ceiling)) return undefined;
    return readPortableTranscript(bytesToUtf8(plaintext));
  } catch {
    // A `PortableTranscriptError` (not a projection, or a newer major version than this build
    // reads), an out-of-memory failure on a body no bound could have refused in time, or a malformed
    // plaintext: either way, the raw reader is the honest answer.
    return undefined;
  }
}

/**
 * One step upward: fetch older chunks until the step's byte budget is spent, then re-resolve.
 *
 * **At least one chunk per call, whatever its size.** A step that could decline every candidate
 * would leave a reader clicking "load earlier" against a window that never moves, so the budget is
 * only consulted from the second chunk onwards. That is also what makes a single chunk larger than
 * the whole ceiling readable rather than a dead end.
 *
 * `held` is never mutated — the fresh `parts` array is what makes `loadMore` re-callable.
 */
async function loadOlder(ctx: WindowContext, held: WindowState): Promise<ArchiveReadResult> {
  const parts = [...held.parts];
  let cut = held.cut;
  let bytes = held.bytes;
  let added = 0;

  while (cut > 0) {
    const chunk = ctx.chunks[cut - 1]!;
    /*
     * Weighed from the manifest *before* fetching, which is the only place a size bound can do any
     * good: `Response.arrayBuffer()` has already materialised the body by the time this code could
     * measure the real thing. The accumulator below is still the authority on what was actually
     * held, because the relay never sees a payload byte (#168/#169) and so cannot have checked
     * `size` either.
     */
    if (added > 0 && (added + chunk.size > ctx.step || bytes + chunk.size > ctx.ceiling)) break;
    const delta = await fetchChunk(ctx, chunk);
    cut -= 1;
    parts.unshift(delta);
    bytes += delta.byteLength;
    added += delta.byteLength;
    // Real bytes, not declared ones: a manifest that under-reports still stops here.
    if (added >= ctx.step || bytes >= ctx.ceiling) break;
  }

  return windowResult(ctx, { cut, parts, bytes });
}

/**
 * The held chunks as one transcript suffix.
 *
 * **Stitch, then decode once.** Chunk boundaries are arbitrary byte offsets — mid-line and even
 * mid-UTF-8-codepoint (`crates/cadre-archive/src/archiver.rs` writes whatever the delta read
 * returned) — and {@link bytesToUtf8} uses a non-fatal `TextDecoder`, so decoding chunk by chunk
 * would splice U+FFFD into the text with nothing to say so. `archive-reader.test.ts` pins both
 * halves of that property.
 *
 * **A torn first line is dropped**, and only when the window really started mid-file — `cut > 0` is
 * the exact test for that, since it says a chunk was left unread above this one where a byte offset
 * would merely be the manifest's opinion. See {@link tornPrefix} for why the line is *examined*
 * rather than dropped on sight.
 */
function windowResult(ctx: WindowContext, state: WindowState): ArchiveReadResult {
  const stitched = concatUint8(state.parts);
  const from = state.cut > 0 ? tornPrefix(stitched) : 0;
  const rawJsonl = bytesToUtf8(from === 0 ? stitched : stitched.subarray(from));
  const result: ArchiveReadResult = {
    events: normalizeArchive(ctx.vendor, rawJsonl),
    rawJsonl,
    bytesRead: state.bytes,
    windowStart: state.cut > 0 ? ctx.offsets[state.cut]! + from : 0,
    declaredTotalBytes: ctx.offsets[ctx.chunks.length]!,
    vendor: ctx.vendor,
    source: "raw",
  };
  if (state.cut > 0 && state.bytes < ctx.ceiling) {
    result.loadMore = () => loadOlder(ctx, state);
  }
  return result;
}

async function fetchChunk(ctx: WindowContext, chunk: ArchiveChunkEntry): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await ctx.fetchImpl(chunk.getUrl);
  } catch {
    throw new ArchiveReadError("fetch-failed", `chunk ${chunk.keyId}:${chunk.index} unavailable`);
  }
  if (!res.ok) {
    throw new ArchiveReadError("fetch-failed", `chunk ${chunk.keyId}:${chunk.index} returned ${res.status}`);
  }
  try {
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    // Verify per-chunk SHA-256 integrity digest (#169 §4.6). Raw chunks have no AEAD tag, so a
    // missing or empty digest must fail closed.
    if (chunk.encoding === "raw" && (!chunk.sha256 || chunk.sha256.length === 0)) {
      throw new ArchiveReadError(
        "digest-mismatch",
        `raw chunk ${chunk.keyId}:${chunk.index} is missing required SHA-256 digest`,
      );
    }
    if (chunk.sha256 && chunk.sha256.length > 0) {
      const actual = await sha256Hex(rawBytes);
      if (actual !== chunk.sha256) {
        throw new ArchiveReadError(
          "digest-mismatch",
          `chunk ${chunk.keyId}:${chunk.index} SHA-256 mismatch (expected ${chunk.sha256}, got ${actual})`,
        );
      }
    }
    if (chunk.encoding === "raw") {
      return rawBytes;
    }
    const sessionKey = ctx.keys.get(chunk.keyId);
    if (sessionKey === undefined) {
      throw new ArchiveReadError("no-key", `no unwrap material for keyId ${chunk.keyId}`);
    }
    const plaintextB64 = secretboxOpen({ nonce: chunk.nonce, ciphertext: b64(rawBytes) }, sessionKey);
    if (plaintextB64 === null) {
      throw new ArchiveReadError("decrypt-failed", `chunk ${chunk.keyId}:${chunk.index} decryption failed`);
    }
    return b64decode(plaintextB64);
  } catch (err) {
    if (err instanceof ArchiveReadError) throw err;
    throw new ArchiveReadError("decrypt-failed", `chunk ${chunk.keyId}:${chunk.index} plaintext decode failed`);
  }
}

/**
 * Every chunk's byte offset in the vendor transcript, plus the total as the last entry.
 *
 * `size` is the *plaintext* length the writer confirmed for the chunk, so the running sum is the
 * file offset — no protocol change was needed to select a window, which is the observation the whole
 * design rests on.
 */
function chunkOffsets(chunks: readonly ArchiveChunkEntry[]): number[] {
  const offsets: number[] = [0];
  for (const chunk of chunks) {
    // A negative or non-finite `size` is a malformed manifest; treating it as 0 keeps the sums
    // monotonic, which is all the selection needs from them.
    offsets.push(offsets[offsets.length - 1]! + (Number.isFinite(chunk.size) && chunk.size > 0 ? chunk.size : 0));
  }
  return offsets;
}

/**
 * How many leading bytes of a mid-file window are the tail of a record that began above it.
 *
 * A chunk boundary is an arbitrary byte offset, so a window that starts at one *usually* starts
 * inside a line — but not always, and the difference matters in both directions. Dropping the first
 * line unconditionally (which is what the Rust tailer does, correctly, because it seeks to a byte
 * offset nobody chose) throws away a whole real record every time a chunk happens to begin on a line
 * boundary; keeping it unconditionally feeds the normalizer half a JSON object, which surfaces as an
 * `<unparseable>` diagnostic at the head of every windowed archive.
 *
 * So the line is examined. Both vendors write JSONL, and the tail of a truncated object is not valid
 * JSON — a fragment would have to be independently balanced to fool this, which cannot happen to the
 * suffix of a well-formed object. A false "keep" would cost one dropped record and one diagnostic,
 * i.e. exactly what not trimming at all costs, so the failure mode degrades to the old behaviour
 * rather than to something worse.
 *
 * The newline scan runs on undecoded bytes, which is safe: `0x0A` cannot occur inside a multi-byte
 * UTF-8 sequence. A window holding no newline at all is one enormous partial record and yields
 * nothing — the reader has to step further up rather than be shown a truncated line.
 */
function tornPrefix(buf: Uint8Array): number {
  const end = buf.indexOf(0x0a);
  if (end < 0) return buf.byteLength;
  return wholeRecord(bytesToUtf8(buf.subarray(0, end))) ? 0 : end + 1;
}

function wholeRecord(line: string): boolean {
  const trimmed = line.trim();
  // A blank line is not a record and is skipped downstream either way; calling it whole keeps the
  // offset arithmetic simple and costs nothing.
  if (trimmed.length === 0) return true;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}

/**
 * Renders the recovered plaintext, which is the vendor's own transcript file byte for byte —
 * `SessionArchiver` (`crates/cadre-archive/src/archiver.rs`) archives whatever
 * `vendor_transcript_path` resolves to, unchanged.
 *
 * For Claude that means `~/.claude/projects/<slug>/<session>.jsonl`, so the normalizer has to be
 * the *transcript* one and it has to see the window whole: those records form a DAG, and a rewound
 * conversation leaves its abandoned drafts in the file beside the prompt that was really sent. This
 * used to call `normalizeClaude`, the Agent SDK normalizer, which recognises none of that and
 * returns `[]` for every record shape it does not know — dropping the human's turns outright (#197).
 *
 * **A suffix degrades, it does not break.** Records whose parents fall above the window are emitted
 * as orphans (`packages/adapter/src/claude-tail/thread.ts`), so nothing is lost; what is left is a
 * rewind whose *winning* sibling is above the window, which can no longer be told from the loser, so
 * an edited prompt can appear twice. That residual is why a window renders a seam marker — the
 * objection recorded here previously was to a truncation the UI could not *distinguish* from a short
 * session, and a marker is exactly that distinction.
 *
 * Codex rollout lines are independent of each other, so that vendor stays line by line and a suffix
 * costs it nothing: `session_meta` is line 0 and is *dropped* by the normalizer anyway, as is the
 * sticky `turn_context`. (The Rust tailer needs line 0 because `locate_codex` identifies a file by
 * it; nothing in the page does.)
 *
 * This is the **compatibility** path: an archive written since portable transcripts exist carries
 * its own reconstructed history, which `readArchive` prefers (see `readProjection`). Only a vendor
 * listed in `hasRawReader` reaches this function at all.
 */
function normalizeArchive(vendor: ArchiveContentsResponse["archive"]["vendor"], rawJsonl: string): NormalizedEvent[] {
  if (vendor === "claude") return normalizeClaudeTranscript(rawJsonl);
  if (vendor !== "codex") return [];
  const events: NormalizedEvent[] = [];
  const len = rawJsonl.length;
  let pos = 0;
  while (pos < len) {
    let nl = rawJsonl.indexOf("\n", pos);
    if (nl === -1) nl = len;
    let end = nl;
    if (nl < len && end > pos && rawJsonl.charCodeAt(end - 1) === 13 /* \r */) end -= 1;
    // Trimmed, so this agrees with the Claude side (`packages/adapter/src/claude-tail/
    // transcript.ts`) about what a blank line is: neither a trailing newline nor a line holding
    // only whitespace is a record, and a whitespace-only line fed to the normalizer produces a
    // diagnostic-only `<unparseable>` report rather than an event.
    if (end > pos) {
      const line = rawJsonl.slice(pos, end);
      if (line.trim().length > 0) {
        const normalized = normalizeCodexRollout(line);
        for (let i = 0; i < normalized.length; i += 1) events.push(normalized[i]!);
      }
    }
    pos = nl + 1;
  }
  return events;
}

/** Does this archive carry org wraps at all, i.e. is a break-glass quorum any use on it? */
export function hasOrgUnwrap(contents: ArchiveContentsResponse): boolean {
  return contents.unwraps.some((unwrap) => unwrap.kind === "org");
}

/**
 * The integrity check for an org-recovery ceremony (issue #143): does the reconstructed secret
 * actually open *this archive's* org wrap?
 *
 * The obvious check — compare against `archive.orgRecoveryPublicKey` — is wrong here, and wrong in
 * the direction that locks people out. That field is the workspace's **current** org key, resolved
 * live by the relay (`services/api/internal/relay/archive_routes.go`, `decorate`), while an archive
 * stays wrapped to the generation that was current when it was written — and `RecoveryConfigPanel`
 * mints a *new* org key every time org recovery is saved. So a correct quorum for an older
 * generation would fail a public-key comparison even though it opens the archive perfectly.
 *
 * The wrap itself has no such ambiguity: `box` is authenticated, so opening it is proof the secret
 * is the right one, generation and all. `some` rather than `every` because a long archive can span
 * an org rotation, with later epochs wrapped to a newer key; opening any epoch is enough to say the
 * shares were good, and `readArchive` reports the epochs this key cannot reach on its own terms.
 */
export function orgSecretOpensArchive(contents: ArchiveContentsResponse, orgSecretKeyB64: string): boolean {
  return contents.unwraps.some((unwrap) => {
    if (unwrap.kind !== "org") return false;
    try {
      unwrapSessionKey(unwrap, { orgSecretKeyB64 });
      return true;
    } catch {
      return false;
    }
  });
}

export function unwrapArchiveSessionKey(contents: ArchiveContentsResponse, inputs: DecryptInputs): string {
  const keys = unwrapArchiveSessionKeys(contents, inputs);
  const first = [...keys.entries()].sort(([a], [b]) => a - b)[0];
  if (first === undefined) throw new ArchiveReadError("no-key", "no unwrap material for this caller");
  return first[1];
}

/**
 * Every epoch key this caller can open — **and only a failure when they can open none**.
 *
 * This used to unwrap every entry and let the first failure escape, which was a latent lockout: an
 * archive that spans a key rotation carries one wrap per epoch, and a grantee added *after* the
 * rotation holds material for the recent epochs only. One unopenable epoch 0 threw, so they could
 * not read the tail they were perfectly entitled to. The same shape appears without any rotation at
 * all: a workspace with org recovery configured carries an owner wrap *and* an org wrap for the same
 * `keyId`, and the owner's own read threw on the org wrap they hold no secret for.
 *
 * So the map is partial by design. `readArchive` fetches only the chunks in its window, and a chunk
 * whose epoch is missing here fails with `no-key` naming that epoch — which is the honest answer,
 * where refusing the whole archive was not.
 *
 * The reported failure when nothing opens prefers `no-unwrap-secret` over `decrypt-failed`, because
 * that is the one the org-recovery ceremony can still answer: `ArchivedSessionView` offers the
 * break-glass button on exactly that reason.
 */
export function unwrapArchiveSessionKeys(contents: ArchiveContentsResponse, inputs: DecryptInputs): Map<number, string> {
  assertExpectedMachineId(contents, inputs);
  if (contents.unwraps.length === 0) throw new ArchiveReadError("no-key", "no unwrap material for this caller");
  const machineId = inputs.expectedMachineId ?? contents.archive.machineId;
  const keys = new Map<number, string>();
  let failure: ArchiveReadError | undefined;
  for (const unwrap of contents.unwraps) {
    if (keys.has(unwrap.keyId)) continue;
    try {
      keys.set(unwrap.keyId, unwrapSessionKey(unwrap, inputs, machineId));
    } catch (err) {
      if (!(err instanceof ArchiveReadError)) throw err;
      // A machine key pin mismatch is a security refusal, never silently downgraded.
      if (err.reason === "machine-key-mismatch") throw err;
      failure = moreActionable(failure, err);
    }
  }
  if (keys.size === 0) throw failure ?? new ArchiveReadError("no-key", "no unwrap material for this caller");
  return keys;
}

/** Of two unwrap failures, the one a person can still do something about. */
function moreActionable(current: ArchiveReadError | undefined, next: ArchiveReadError): ArchiveReadError {
  if (current === undefined) return next;
  if (current.reason === "machine-key-mismatch") return current;
  if (next.reason === "machine-key-mismatch") return next;
  if (current.reason === "no-unwrap-secret") return current;
  return next.reason === "no-unwrap-secret" ? next : current;
}

function unwrapSessionKey(
  unwrap: ArchiveContentsResponse["unwraps"][number],
  inputs: DecryptInputs,
  machineId?: string,
): string {
  const senderPub = convertPublicKey(unwrap.senderPublicKey);
  if (senderPub === null) throw new ArchiveReadError("decrypt-failed", "invalid sender public key");

  const secretKey = unwrap.kind === "owner"
    ? inputs.uskB64
    : unwrap.kind === "org"
      ? inputs.orgSecretKeyB64
      : inputs.deviceSecretKeyB64;
  if (!secretKey) {
    const required = unwrap.kind === "owner"
      ? "owner unwrap requires uskB64"
      : unwrap.kind === "org"
        ? "org unwrap requires orgSecretKeyB64"
        : "grant unwrap requires deviceSecretKeyB64";
    throw new ArchiveReadError("no-unwrap-secret", required);
  }

  // #927: Verify every machine-issued unwrap (`grant`, and `owner` when sealed by the machine)
  // against the shared TOFU pin store before unboxing. Verified #980 relay-resealed grants are
  // compared against `relayGrantPublicKey` rather than pinned as the machine key.
  if (inputs.machineKeyPins !== undefined && (unwrap.kind === "grant" || unwrap.kind === "owner")) {
    const isRelayReseal =
      unwrap.kind === "grant" &&
      inputs.relayGrantPublicKey !== undefined &&
      unwrap.senderPublicKey === inputs.relayGrantPublicKey;
    if (!isRelayReseal) {
      verifyMachineKeyPin(inputs.machineKeyPins, machineId, unwrap.senderPublicKey, `archive ${unwrap.kind} unwrap`);
    }
  }

  let recipientSec: string;
  try {
    recipientSec = convertSecretKey(secretKey);
  } catch {
    throw new ArchiveReadError("decrypt-failed", "invalid recipient secret key");
  }

  const opened = boxOpen({ ciphertext: unwrap.boxed, nonce: unwrap.nonce }, senderPub, recipientSec);
  if (opened === null) {
    throw new ArchiveReadError("decrypt-failed", unwrap.kind === "owner" ? "owner unwrap failed" : "grant unwrap failed");
  }
  return opened;
}

const UTF8_DECODER = new TextDecoder("utf-8");

function bytesToUtf8(buf: Uint8Array): string {
  return UTF8_DECODER.decode(buf);
}

function concatUint8(parts: readonly Uint8Array[]): Uint8Array {
  const n = parts.reduce((acc, part) => acc + part.byteLength, 0);
  const out = new Uint8Array(n);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}
