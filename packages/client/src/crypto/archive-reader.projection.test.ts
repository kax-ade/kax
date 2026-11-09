// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  b64,
  b64decode,
  boxSeal,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
  generateSymmetricKey,
  secretboxSeal,
} from "@cadre/crypto";
import type { ArchiveContentsResponse, PortableTranscript } from "@cadre/protocol";
import { ArchiveReadError, readArchive } from "./archive-reader.js";
import { PORTABLE_UNKNOWN_PHASE, PORTABLE_UNKNOWN_PREVIEW_CHARS, readPortableTranscript } from "./portable-transcript.js";

/**
 * The portable CADRE transcript an archive carries beside the vendor's raw one: preferred whenever it
 * is present and readable, the raw normalizers kept as the compatibility path, and an archive with
 * neither reported as unavailable rather than guessed at.
 */

const CHUNK_URL = "https://objects.test/chunk-0";
const PROJECTION_URL = "https://objects.test/projection-1";

/** A Claude transcript whose raw normalization says something the projection does not. */
const RAW_CLAUDE = `${JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "from the raw transcript" }] },
})}\n`;

function projection(overrides: Partial<PortableTranscript> = {}, events?: unknown[]): unknown {
  return {
    format: "cadre.portable-transcript",
    version: 1,
    provider: "claude",
    revision: 2,
    sessionId: "s-1",
    producedAt: "2026-10-13T00:00:00.000Z",
    producer: { name: "cadred 0.2.19", reader: "cadre-adapter/history.read_full" },
    coverage: { complete: true, sourceBytes: 100, omittedEvents: 0 },
    events: events ?? [
      { seq: 0, ts: "2026-10-01T00:00:01.000Z", event: { kind: "user_message", data: { text: "second try" } }, sourceId: "sent" },
      { seq: 40, ts: "2026-10-01T00:00:02.000Z", event: { kind: "assistant_text", data: { text: "from the projection" } } },
    ],
    evidence: [],
    ...overrides,
  };
}

interface Built {
  contents: ArchiveContentsResponse;
  usk: string;
  objects: Record<string, Uint8Array>;
}

function build(options: {
  vendor: "claude" | "codex" | "gemini";
  raw?: string;
  projection?: unknown;
  /** Seal the projection under a key nobody holds a wrap for. */
  projectionKeyId?: number;
  projectionSize?: number;
  /** What the manifest claims the revision was built from; omitted entirely when absent. */
  coversBytes?: number;
}): Built {
  const recovery = generateSigningKeyPair();
  const sessionKey = generateSymmetricKey();
  const objects: Record<string, Uint8Array> = {};
  const raw = new TextEncoder().encode(options.raw ?? RAW_CLAUDE);
  const sealedChunk = secretboxSeal(b64(raw), sessionKey);
  objects[CHUNK_URL] = b64decode(sealedChunk.ciphertext);
  const sender = generateSigningKeyPair();
  const curve = convertPublicKey(recovery.publicKey);
  if (curve === null) throw new Error("bad recovery key");
  const wrapped = boxSeal(sessionKey, curve, convertSecretKey(sender.secretKey));
  const contents: ArchiveContentsResponse = {
    archive: {
      id: "a-1",
      sessionId: "s-1",
      workspaceId: "w-1",
      ownerUserId: "u-1",
      vendor: options.vendor,
      status: "complete",
      currentKeyId: 0,
      chunkCount: 1,
      totalBytes: raw.byteLength,
      createdAt: 1,
      updatedAt: 2,
      ownerRecoveryPublicKey: recovery.publicKey,
      orgRecoveryPublicKey: null,
    },
    chunks: [{ index: 0, keyId: 0, nonce: sealedChunk.nonce, size: raw.byteLength, getUrl: CHUNK_URL }],
    unwraps: [{ kind: "owner", boxed: wrapped.ciphertext, nonce: wrapped.nonce, senderPublicKey: sender.publicKey, keyId: 0 }],
    urlTtlSeconds: 60,
  };
  if (options.projection !== undefined) {
    const bytes = new TextEncoder().encode(
      typeof options.projection === "string" ? options.projection : JSON.stringify(options.projection),
    );
    const sealed = secretboxSeal(b64(bytes), sessionKey);
    objects[PROJECTION_URL] = b64decode(sealed.ciphertext);
    contents.projection = {
      revision: 2,
      keyId: options.projectionKeyId ?? 0,
      nonce: sealed.nonce,
      size: options.projectionSize ?? bytes.byteLength,
      ...(options.coversBytes === undefined ? {} : { coversBytes: options.coversBytes }),
      getUrl: PROJECTION_URL,
    };
  }
  return { contents, usk: recovery.secretKey, objects };
}

function fetchFrom(objects: Record<string, Uint8Array>, asked: string[] = []): typeof fetch {
  return (async (url: string) => {
    asked.push(url);
    const bytes = objects[url];
    if (bytes === undefined) return response(404, new ArrayBuffer(0));
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return response(200, copy);
  }) as unknown as typeof fetch;
}

/**
 * A `Response`-shaped object a real one's reader can be handed, `headers` included: a real `Response`
 * always carries them, and a double without them makes the reader's own `content-length` check throw
 * rather than pass, which is a test artefact rather than a product behaviour.
 */
// `ArrayBufferLike`, not `ArrayBuffer`: `Uint8Array.buffer` is typed as the union with
// `SharedArrayBuffer`, and a fixture that only accepts `ArrayBuffer` cannot be handed one.
function response(status: number, body: ArrayBufferLike, headers: Record<string, string> = {}): Response {
  return { ok: status < 400, status, headers: new Headers(headers), arrayBuffer: async () => body } as unknown as Response;
}

/** A fetch that serves the projection body with a `content-length` larger than it really is. */
function buildOversizedFetch(objects: Record<string, Uint8Array>, declared: number): typeof fetch {
  return (async (url: string) => {
    const bytes = objects[url];
    if (bytes === undefined) return response(404, new ArrayBuffer(0));
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return response(200, copy, { "content-length": String(declared) });
  }) as unknown as typeof fetch;
}

function texts(events: { kind: string; data: unknown }[]): string[] {
  return events.flatMap((event) => {
    const text = (event.data as { text?: unknown } | undefined)?.text;
    return typeof text === "string" ? [text] : [];
  });
}

describe("an archive with a portable transcript", () => {
  it("renders the stored projection rather than re-normalizing the raw transcript", async () => {
    const built = build({ vendor: "claude", projection: projection() });
    const asked: string[] = [];
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects, asked) });

    expect(result.source).toBe("projection");
    expect(texts(result.events)).toEqual(["second try", "from the projection"]);
    expect(result.events[0]).toEqual({
      kind: "user_message",
      data: { text: "second try" },
      occurredAt: "2026-10-01T00:00:01.000Z",
    });
    expect(result.projection).toEqual({ provider: "claude", revision: 2, complete: true, omittedEvents: 0, missingMedia: 0 });
    // The whole history is one object: no seam, nothing more to load, and no raw chunk fetched.
    expect(result.windowStart).toBe(0);
    expect(result.loadMore).toBeUndefined();
    expect(asked).toEqual([PROJECTION_URL]);
  });

  it("renders an archive whose vendor has no raw reader, from its projection alone", async () => {
    const built = build({ vendor: "gemini", projection: projection({ provider: "gemini" }) });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("projection");
    expect(result.projection?.provider).toBe("gemini");
    expect(texts(result.events)).toEqual(["second try", "from the projection"]);
  });

  it("turns an unknown namespaced event into a bounded generic record naming the provider", async () => {
    const huge = "x".repeat(PORTABLE_UNKNOWN_PREVIEW_CHARS * 3);
    const built = build({
      vendor: "gemini",
      projection: projection({ provider: "acme" }, [
        { seq: 0, ts: "2026-10-01T00:00:01.000Z", event: { kind: "acme.deploy", data: { target: "prod", log: huge } } },
        { seq: 9, ts: "2026-10-01T00:00:02.000Z", event: { kind: "assistant_text", data: { text: "still readable" } } },
      ]),
    });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });

    expect(result.events).toHaveLength(2);
    const generic = result.events[0]!;
    expect(generic.kind).toBe("status");
    const data = generic.data as { phase: string; detail: { provider: string; kind: string; preview: string } };
    expect(data.phase).toBe(PORTABLE_UNKNOWN_PHASE);
    expect(data.detail.provider).toBe("acme");
    expect(data.detail.kind).toBe("acme.deploy");
    expect(data.detail.preview.length).toBeLessThanOrEqual(PORTABLE_UNKNOWN_PREVIEW_CHARS + 1);
    expect(data.detail.preview.startsWith('{"target":"prod"')).toBe(true);
    // A recognised core event beside it stays readable.
    expect(texts(result.events)).toEqual(["still readable"]);
  });

  it("drops one malformed event without losing the archive", () => {
    const read = readPortableTranscript(JSON.stringify(projection({}, [
      { seq: -1, ts: "2026-10-01T00:00:01.000Z", event: { kind: "assistant_text", data: { text: "bad seq" } } },
      { seq: 1, ts: "2026-10-01T00:00:01.000Z", event: { kind: "assistant_text", data: { text: "fine" } } },
    ])));
    expect(texts(read.events)).toEqual(["fine"]);
  });

  it("ignores a projection that no longer covers the archive, and reads the raw history", async () => {
    // A resumed session appended raw chunks after revision 2 was sealed, and the resume's own
    // projection failed -- so the manifest still hands back the older revision. Rendering it would
    // hide every turn the resume added.
    const built = build({ vendor: "claude", projection: projection(), coversBytes: 10 });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
    expect(texts(result.events)).toEqual(["from the raw transcript"]);
  });

  it("prefers a projection whose coverage is unknown or exact", async () => {
    for (const coversBytes of [undefined, 4096]) {
      const built = build({ vendor: "claude", projection: projection(), coversBytes });
      const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
      expect(result.source).toBe("projection");
    }
  });

  it("reports a partial projection as partial", async () => {
    const built = build({
      vendor: "claude",
      projection: projection({ coverage: { complete: false, sourceBytes: 10_000_000, omittedEvents: 42 } }),
    });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.projection).toMatchObject({ complete: false, omittedEvents: 42 });
  });
});

describe("falling back to the raw reader", () => {
  it("reads an archive written before portable transcripts exactly as before", async () => {
    const built = build({ vendor: "claude" });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
    expect(result.projection).toBeUndefined();
    expect(texts(result.events)).toEqual(["from the raw transcript"]);
  });

  it.each([
    ["a newer major version", projection({ version: 2 })],
    ["a document that is not a projection", { format: "something-else", version: 1 }],
    ["plaintext that is not JSON", "not json at all"],
  ])("falls back to the raw normalizer for %s", async (_label, doc) => {
    const built = build({ vendor: "claude", projection: doc });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
    expect(texts(result.events)).toEqual(["from the raw transcript"]);
  });

  it("falls back when the projection's epoch is one this reader cannot open", async () => {
    const built = build({ vendor: "codex", raw: `${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "raw codex" } })}\n`, projection: projection(), projectionKeyId: 5 });
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
    expect(texts(result.events)).toEqual(["raw codex"]);
  });

  it("falls back when the projection object cannot be downloaded", async () => {
    const built = build({ vendor: "claude", projection: projection() });
    delete built.objects[PROJECTION_URL];
    const result = await readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
  });

  it("does not fetch a projection larger than the page will hold", async () => {
    const built = build({ vendor: "claude", projection: projection(), projectionSize: 10_000 });
    const asked: string[] = [];
    const result = await readArchive(built.contents, { uskB64: built.usk, maxBytes: 5_000, fetchImpl: fetchFrom(built.objects, asked) });
    expect(result.source).toBe("raw");
    expect(asked).not.toContain(PROJECTION_URL);
  });

  it("refuses a body whose declared content-length is over the ceiling", async () => {
    // The manifest says the revision is small; the server says otherwise. The claim that decides is
    // the one that cannot be written by the party being checked.
    const built = build({ vendor: "claude", projection: projection() });
    const oversized = buildOversizedFetch(built.objects, 10_000);
    const result = await readArchive(built.contents, { uskB64: built.usk, maxBytes: 5_000, fetchImpl: oversized });
    expect(result.source).toBe("raw");
  });

  it("refuses plaintext larger than the ceiling even when the manifest under-reports it", async () => {
    // `size` is the relay's claim; the decrypted length is the truth. A 100 KB document declared as
    // 1 byte must not be parsed.
    const built = build({ vendor: "claude", projection: projection({}, Array.from({ length: 400 }, (_, i) => ({
      seq: i, ts: "2026-10-01T00:00:01.000Z", event: { kind: "assistant_text", data: { text: "y".repeat(250) } },
    }))), projectionSize: 1 });
    const result = await readArchive(built.contents, { uskB64: built.usk, maxBytes: 8_000, fetchImpl: fetchFrom(built.objects) });
    expect(result.source).toBe("raw");
  });
});

describe("an archive no reader here can display", () => {
  it("is reported unavailable rather than guessed through another vendor's parser", async () => {
    // A Gemini archive whose raw bytes happen to look exactly like a Claude transcript: the old
    // reader rendered nothing, and a reader that guessed would render the Claude text.
    const built = build({ vendor: "gemini", raw: RAW_CLAUDE });
    const asked: string[] = [];
    const read = readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects, asked) });
    await expect(read).rejects.toBeInstanceOf(ArchiveReadError);
    await expect(read).rejects.toMatchObject({ reason: "no-reader" });
    expect(asked).toEqual([]);
  });

  it("is unavailable when its only projection is unreadable", async () => {
    const built = build({ vendor: "gemini", projection: projection({ version: 9 }) });
    await expect(
      readArchive(built.contents, { uskB64: built.usk, fetchImpl: fetchFrom(built.objects) }),
    ).rejects.toMatchObject({ reason: "no-reader" });
  });
});
