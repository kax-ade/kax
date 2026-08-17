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

export interface DecryptInputs {
  /** Caller's USK (b64 ed25519 secret key), required if unwrap.kind === "owner". */
  uskB64?: string;
  /** Caller's device secret key (b64 ed25519 secret key), required if unwrap.kind === "grant". */
  deviceSecretKeyB64?: string;
  /** Reconstructed org recovery secret (b64 ed25519), required if unwrap.kind === "org". */
  orgSecretKeyB64?: string;
  /** Optional fetch override for tests. */
  fetchImpl?: typeof fetch;
}

export interface ArchiveReadResult {
  events: NormalizedEvent[];
  rawJsonl: string;
  bytesRead: number;
}

export class ArchiveReadError extends Error {
  constructor(
    public readonly reason: "no-key" | "decrypt-failed" | "fetch-failed" | "no-unwrap-secret",
    message: string,
  ) {
    super(message);
    this.name = "ArchiveReadError";
  }
}

export async function readArchive(contents: ArchiveContentsResponse, inputs: DecryptInputs): Promise<ArchiveReadResult> {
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

    parts.push(deltaBytes);
    bytesRead += deltaBytes.byteLength;
  }

  const rawJsonl = bytesToUtf8(concatUint8(parts));
  return { events: normalizeArchive(contents.archive.vendor, rawJsonl), rawJsonl, bytesRead };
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
    if (line.length === 0) continue;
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
