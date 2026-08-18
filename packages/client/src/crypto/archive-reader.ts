import {
  b64,
  b64decode,
  boxOpen,
  convertPublicKey,
  convertSecretKey,
  secretboxOpen,
} from "@cadre/crypto";
import { normalizeClaudeTranscript, normalizeCodexRollout, type NormalizedEvent } from "@cadre/adapter/normalize";
import type { ArchiveContentsResponse } from "@cadre/protocol";

/**
 * How much decrypted transcript this page will hold: **32 MB of plaintext** (issue #224).
 *
 * `readArchive` runs in a browser tab, and its peak is roughly *twice* the plaintext — `parts` and
 * the concatenated copy are both live across {@link concatUint8} — plus the parsed `ClaudeThread`,
 * whose object overhead can be several times the source text again. A tab has on the order of a few
 * hundred MB of workable heap, so the safe plaintext ceiling is well under 100 MB; 32 MB is far
 * above any real session and leaves the doubling room to spare.
 *
 * Bytes, not records, deliberately: a record bound says nothing about one enormous record, and the
 * cost being defended here is memory, which is measured in bytes.
 *
 * **What this does not bound: one chunk bigger than the ceiling.** By the time any code here can
 * weigh a chunk, `Response.arrayBuffer()` has already materialised the whole body, and
 * {@link secretboxOpen} then holds a plaintext copy of it — so a single 200 MB chunk is resident
 * before the accumulator gets a look in. Bounding that needs a streaming read, which the decision on
 * #224 explicitly deferred (Claude's DAG resolution needs the whole file, so streaming is a redesign
 * rather than a tweak). It is a narrower gap than it sounds: the case this defends against is the
 * honest enormous archive, and that one declares its size, so the manifest check below refuses it
 * before a single byte is fetched. What is left uncovered is a server that both lies about
 * `totalBytes` *and* hands back one oversized chunk — which costs the tab, not the archive's secrecy.
 */
export const MAX_ARCHIVE_PLAINTEXT_BYTES = 32 * 1024 * 1024;

/**
 * The ceiling actually used, because `>` against a non-number is silently false: `bytesRead > NaN`
 * and `totalBytes > NaN` are both `false`, so a caller passing `maxBytes: NaN` — a parsed config
 * string, an arithmetic slip — would have disabled every check in this file and nothing would have
 * said so. `Infinity` disables it just as thoroughly while at least being honest about it, and a
 * negative or fractional ceiling is a mistake rather than a policy. Anything that is not a
 * non-negative safe integer falls back to the default: an unusable ceiling means the shipped one,
 * never no ceiling.
 */
function ceilingOf(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_ARCHIVE_PLAINTEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return MAX_ARCHIVE_PLAINTEXT_BYTES;
  return maxBytes;
}

export interface DecryptInputs {
  /** Caller's USK (b64 ed25519 secret key), required if unwrap.kind === "owner". */
  uskB64?: string;
  /** Caller's device secret key (b64 ed25519 secret key), required if unwrap.kind === "grant". */
  deviceSecretKeyB64?: string;
  /** Reconstructed org recovery secret (b64 ed25519), required if unwrap.kind === "org". */
  orgSecretKeyB64?: string;
  /**
   * Plaintext ceiling in bytes; defaults to {@link MAX_ARCHIVE_PLAINTEXT_BYTES}. Injectable so a
   * test can trip the bound with a few dozen bytes instead of allocating 32 MB, and so a host that
   * knows it has more headroom than a tab can raise it. Anything that is not a non-negative safe
   * integer is ignored in favour of the default — see `ceilingOf`; `NaN` must not mean "unbounded".
   */
  maxBytes?: number;
  /** Optional fetch override for tests. */
  fetchImpl?: typeof fetch;
}

export interface ArchiveReadResult {
  events: NormalizedEvent[];
  rawJsonl: string;
  bytesRead: number;
}

export type ArchiveReadFailure = "no-key" | "decrypt-failed" | "fetch-failed" | "no-unwrap-secret" | "too-large";

/**
 * The two numbers a size refusal is worthless without: how big the archive is, and how big is too
 * big. Carried structurally rather than only in the message so the view can phrase them itself.
 */
export interface ArchiveTooLarge {
  /**
   * Plaintext bytes. Exact when `source` is `"manifest"` — that is the archive's own declared
   * `totalBytes` — and a **lower bound** when it is `"received"`, since the read stops at the chunk
   * that crossed the line and never learns how much more there was.
   */
  bytes: number;
  /** The ceiling that refused it, i.e. {@link MAX_ARCHIVE_PLAINTEXT_BYTES} unless one was injected. */
  limitBytes: number;
  /** Whether `bytes` is the manifest's claim about the archive, or bytes this client actually decrypted. */
  source: "manifest" | "received";
}

export class ArchiveReadError extends Error {
  constructor(
    public readonly reason: ArchiveReadFailure,
    message: string,
    /** Set when, and only when, `reason` is `"too-large"`. */
    public readonly tooLarge?: ArchiveTooLarge,
  ) {
    super(message);
    this.name = "ArchiveReadError";
  }
}

export async function readArchive(contents: ArchiveContentsResponse, inputs: DecryptInputs): Promise<ArchiveReadResult> {
  const maxBytes = ceilingOf(inputs.maxBytes);
  /*
   * The declared total is a hint, never the authority. The relay stores `totalBytes` but never sees
   * a payload byte (#168/#169), so it cannot validate the number either — which is why this check
   * exists only to refuse *early and for free*, before a key is unwrapped, a chunk downloaded or a
   * byte decrypted. A manifest that under-reports is caught by the accumulator in the loop below; a
   * manifest that over-reports costs the reader nothing but a clear refusal.
   */
  if (contents.archive.totalBytes > maxBytes) {
    throw tooLargeError({ bytes: contents.archive.totalBytes, limitBytes: maxBytes, source: "manifest" });
  }
  const sessionKeys = unwrapArchiveSessionKeys(contents, inputs);
  const fetchImpl = inputs.fetchImpl ?? fetch;
  const chunks = [...contents.chunks].sort((a, b) => a.keyId - b.keyId || a.index - b.index);
  const parts: Uint8Array[] = [];
  let bytesRead = 0;

  for (const chunk of chunks) {
    let res: Response;
    try {
      res = await fetchImpl(chunk.getUrl);
    } catch {
      throw new ArchiveReadError("fetch-failed", `chunk ${chunk.keyId}:${chunk.index} unavailable`);
    }
    if (!res.ok) {
      throw new ArchiveReadError("fetch-failed", `chunk ${chunk.keyId}:${chunk.index} returned ${res.status}`);
    }

    let deltaBytes: Uint8Array;
    try {
      const sessionKey = sessionKeys.get(chunk.keyId);
      if (sessionKey === undefined) {
        throw new ArchiveReadError("no-key", `no unwrap material for keyId ${chunk.keyId}`);
      }
      const cipherBytes = new Uint8Array(await res.arrayBuffer());
      const plaintextB64 = secretboxOpen({ nonce: chunk.nonce, ciphertext: b64(cipherBytes) }, sessionKey);
      if (plaintextB64 === null) {
        throw new ArchiveReadError("decrypt-failed", `chunk ${chunk.keyId}:${chunk.index} decryption failed`);
      }
      deltaBytes = b64decode(plaintextB64);
    } catch (err) {
      if (err instanceof ArchiveReadError) throw err;
      throw new ArchiveReadError("decrypt-failed", `chunk ${chunk.keyId}:${chunk.index} plaintext decode failed`);
    }

    bytesRead += deltaBytes.byteLength;
    /*
     * Inside the loop, and that placement is most of the value. Failing here means the *next* chunk
     * is never fetched or decrypted and `concatUint8` never commits a second copy of what has
     * already been read; failing after the loop would peak at twice the whole archive first, which
     * is exactly the tab-kill this bounds. `deltaBytes` is dropped rather than pushed, so the chunk
     * that crossed the line is not retained either.
     */
    if (bytesRead > maxBytes) {
      throw tooLargeError({ bytes: bytesRead, limitBytes: maxBytes, source: "received" });
    }
    parts.push(deltaBytes);
  }

  const rawJsonl = bytesToUtf8(concatUint8(parts));
  return { events: normalizeArchive(contents.archive.vendor, rawJsonl), rawJsonl, bytesRead };
}

/**
 * The refusal, and it refuses the **whole** archive: no prefix is returned, ever.
 *
 * A truncated transcript is indistinguishable from a short session at every point in the UI, and
 * Claude's DAG reconstruction makes a prefix worse than merely incomplete — a partial file can
 * resolve parents differently from the whole one, so it can be wrong about which messages were
 * really sent. Throwing is what keeps that lie off the screen (issue #224).
 */
function tooLargeError(detail: ArchiveTooLarge): ArchiveReadError {
  const seen = detail.source === "manifest"
    ? `declares ${detail.bytes} plaintext bytes`
    : `has already yielded ${detail.bytes} plaintext bytes`;
  return new ArchiveReadError("too-large", `archive ${seen}, over this client's ${detail.limitBytes}-byte ceiling`, detail);
}

/**
 * Renders the recovered plaintext, which is the vendor's own transcript file byte for byte —
 * `SessionArchiver` (`crates/cadre-archive/src/archiver.rs`) archives whatever
 * `vendor_transcript_path` resolves to, unchanged.
 *
 * For Claude that means `~/.claude/projects/<slug>/<session>.jsonl`, so the normalizer has to be
 * the *transcript* one and it has to see the file whole: those records form a DAG, and a rewound
 * conversation leaves its abandoned drafts in the file beside the prompt that was really sent. This
 * used to call `normalizeClaude`, the Agent SDK normalizer, which recognises none of that and
 * returns `[]` for every record shape it does not know — dropping the human's turns outright (#197).
 *
 * Codex rollout lines are independent of each other, so that vendor stays line by line.
 *
 * Nothing is stored normalized: the archive is the raw JSONL and only the raw JSONL, so this is a
 * pure read-path decision. Sessions archived while the wrong normalizer was wired up render
 * correctly from here on with no migration.
 */
function normalizeArchive(vendor: ArchiveContentsResponse["archive"]["vendor"], rawJsonl: string): NormalizedEvent[] {
  if (vendor === "claude") return normalizeClaudeTranscript(rawJsonl);
  if (vendor !== "codex") return [];
  const events: NormalizedEvent[] = [];
  for (const line of splitLines(rawJsonl)) {
    // Trimmed, so this agrees with the Claude side (`packages/adapter/src/claude-tail/
    // transcript.ts`) about what a blank line is: neither a trailing newline nor a line holding
    // only whitespace is a record, and a whitespace-only line fed to the normalizer produces a
    // diagnostic-only `<unparseable>` report rather than an event.
    if (line.trim().length === 0) continue;
    events.push(...normalizeCodexRollout(line));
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

export function unwrapArchiveSessionKeys(contents: ArchiveContentsResponse, inputs: DecryptInputs): Map<number, string> {
  if (contents.unwraps.length === 0) throw new ArchiveReadError("no-key", "no unwrap material for this caller");
  const keys = new Map<number, string>();
  for (const unwrap of contents.unwraps) {
    keys.set(unwrap.keyId, unwrapSessionKey(unwrap, inputs));
  }
  return keys;
}

function unwrapSessionKey(unwrap: ArchiveContentsResponse["unwraps"][number], inputs: DecryptInputs): string {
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

function bytesToUtf8(buf: Uint8Array): string {
  return new TextDecoder("utf-8").decode(buf);
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((acc, part) => acc + part.byteLength, 0);
  const out = new Uint8Array(n);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

function splitLines(s: string): string[] {
  return s.split(/\r?\n/);
}
