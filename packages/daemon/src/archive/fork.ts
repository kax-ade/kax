import { writeFile } from "node:fs/promises";
import {
  b64,
  b64decode,
  boxOpen,
  convertPublicKey,
  convertSecretKey,
  secretboxOpen,
} from "@cadre/crypto";
import type { ArchiveContentsResponse, SessionForkEvent } from "@cadre/protocol";
import { reconstructClaudePath, reconstructCodexPath, type ClaudePathOptions, type CodexPathOptions } from "./paths.js";

export interface ForkArchiveClient {
  getArchiveContents(
    sessionId: string,
    options?: { grantMachineId?: string; grantSessionId?: string },
  ): Promise<ArchiveContentsResponse>;
}

export interface RestoreForkTranscriptDeps {
  client: ForkArchiveClient;
  machineId?: string;
  machineSecretKey: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  paths?: {
    claude?: ClaudePathOptions;
    codex?: CodexPathOptions;
  };
}

export type RestoreForkTranscript = (event: SessionForkEvent, deps: RestoreForkTranscriptDeps) => Promise<string>;

export async function downloadAndDecrypt(
  contents: ArchiveContentsResponse,
  machineSecretKeyB64: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const grantUnwraps = contents.unwraps.filter((unwrap) => unwrap.kind === "grant");
  if (grantUnwraps.length === 0) {
    throw new Error("daemon fork requires a grant unwrap");
  }
  let recipientSec: string;
  try {
    recipientSec = convertSecretKey(machineSecretKeyB64);
  } catch {
    throw new Error("invalid machine secret key");
  }
  const sessionKeys = new Map<number, string>();
  for (const unwrap of grantUnwraps) {
    const senderPub = convertPublicKey(unwrap.senderPublicKey);
    if (senderPub === null) throw new Error("invalid sender public key");
    const sessionKey = boxOpen({ ciphertext: unwrap.boxed, nonce: unwrap.nonce }, senderPub, recipientSec);
    if (sessionKey === null) throw new Error("grant unwrap failed");
    sessionKeys.set(unwrap.keyId, sessionKey);
  }

  const sorted = [...contents.chunks].sort((a, b) => a.keyId - b.keyId || a.index - b.index);
  const parts: Uint8Array[] = [];
  for (const chunk of sorted) {
    const sessionKey = sessionKeys.get(chunk.keyId);
    if (sessionKey === undefined) throw new Error(`chunk ${chunk.keyId}:${chunk.index} has no grant unwrap`);
    const res = await fetchImpl(chunk.getUrl);
    if (!res.ok) throw new Error(`chunk ${chunk.keyId}:${chunk.index} returned ${res.status}`);
    const cipherBytes = new Uint8Array(await res.arrayBuffer());
    const plaintextB64 = secretboxOpen({ nonce: chunk.nonce, ciphertext: b64(cipherBytes) }, sessionKey);
    if (plaintextB64 === null) throw new Error(`chunk ${chunk.keyId}:${chunk.index} decryption failed`);
    parts.push(b64decode(plaintextB64));
  }

  const total = parts.reduce((acc, part) => acc + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export const restoreForkTranscript: RestoreForkTranscript = async (event, deps) => {
  if (!event.cwd) throw new Error("fork restore requires cwd");
  const contents = await deps.client.getArchiveContents(event.archiveSessionId, deps.machineId ? {
    grantMachineId: deps.machineId,
    grantSessionId: event.newSessionId,
  } : undefined);
  if (contents.archive.vendor !== event.vendor) throw new Error("fork archive vendor mismatch");
  const bytes = await downloadAndDecrypt(contents, deps.machineSecretKey, deps.fetchImpl);
  const path = event.vendor === "claude"
    ? await reconstructClaudePath(event.newSessionId, event.cwd, deps.paths?.claude)
    : await reconstructCodexPath(event.newSessionId, deps.now?.() ?? new Date(), deps.paths?.codex);
  await (deps.writeFile ?? writeFile)(path, bytes);
  return path;
};
