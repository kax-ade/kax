import {
  b64,
  b64decode,
  boxOpen,
  convertPublicKey,
  convertSecretKey,
  secretboxOpen,
} from "@cadre/crypto";
import { normalizeClaude, normalizeCodexRollout, type NormalizedEvent } from "@cadre/adapter/normalize";
import type { ArchiveContentsResponse } from "@cadre/protocol";

export interface DecryptInputs {
  /** Caller's USK (b64 ed25519 secret key), required if unwrap.kind === "owner". */
  uskB64?: string;
  /** Caller's device secret key (b64 ed25519 secret key), required if unwrap.kind === "grant". */
  deviceSecretKeyB64?: string;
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
  if (contents.unwrap === null) throw new ArchiveReadError("no-key", "no unwrap material for this caller");

  const sessionKey = unwrapArchiveSessionKey(contents, inputs);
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
  const events: NormalizedEvent[] = [];
  for (const line of splitLines(rawJsonl)) {
    if (line.length === 0) continue;
    if (contents.archive.vendor === "claude") {
      try {
        events.push(...normalizeClaude(JSON.parse(line)));
      } catch {
        // Ignore non-JSON or final torn lines.
      }
    } else if (contents.archive.vendor === "codex") {
      events.push(...normalizeCodexRollout(line));
    }
  }

  return { events, rawJsonl, bytesRead };
}

export function unwrapArchiveSessionKey(contents: ArchiveContentsResponse, inputs: DecryptInputs): string {
  if (contents.unwrap === null) throw new ArchiveReadError("no-key", "no unwrap material for this caller");
  return unwrapSessionKey(contents.unwrap, inputs);
}

function unwrapSessionKey(unwrap: NonNullable<ArchiveContentsResponse["unwrap"]>, inputs: DecryptInputs): string {
  const senderPub = convertPublicKey(unwrap.senderPublicKey);
  if (senderPub === null) throw new ArchiveReadError("decrypt-failed", "invalid sender public key");

  const secretKey = unwrap.kind === "owner" ? inputs.uskB64 : inputs.deviceSecretKeyB64;
  if (!secretKey) {
    throw new ArchiveReadError(
      "no-unwrap-secret",
      unwrap.kind === "owner" ? "owner unwrap requires uskB64" : "grant unwrap requires deviceSecretKeyB64",
    );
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
