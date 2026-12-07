// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { MachineKeyPinStore } from "@cadre/transport/client";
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
import type { ArchiveContentsResponse } from "@cadre/protocol";
import { buildProvisioning } from "./recovery.js";
import {
  ARCHIVE_WINDOW_BYTES,
  ArchiveReadError,
  hasOrgUnwrap,
  isPureRawArchive,
  MAX_ARCHIVE_PLAINTEXT_BYTES,
  orgSecretOpensArchive,
  readArchive,
  unwrapArchiveSessionKey,
  unwrapArchiveSessionKeys,
  verifyMachineKeyPin,
} from "./archive-reader.js";

const claudeJsonl = `${JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "hello archive" }] },
})}\n`;

const codexJsonl = `${JSON.stringify({
  type: "event_msg",
  payload: { type: "agent_message", message: "grant hello" },
})}\n`;

function archiveBase(vendor: "claude" | "codex"): ArchiveContentsResponse["archive"] {
  return {
    id: "a-1",
    sessionId: "s-1",
    workspaceId: "w-1",
    ownerUserId: "u-1",
    vendor,
    status: "complete",
    currentKeyId: 0,
    chunkCount: 1,
    totalBytes: 0,
    createdAt: 1,
    updatedAt: 2,
    ownerRecoveryPublicKey: "UPK",
    orgRecoveryPublicKey: null,
  };
}

function sealChunk(input: { bytes: Uint8Array; sessionKey: string; index: number; getUrl: string; keyId?: number }) {
  const sealed = secretboxSeal(b64(input.bytes), input.sessionKey);
  return {
    entry: { index: input.index, keyId: input.keyId ?? 0, nonce: sealed.nonce, size: input.bytes.byteLength, getUrl: input.getUrl },
    cipherBytes: b64decode(sealed.ciphertext),
  };
}

function fakeFetch(chunks: Record<string, Uint8Array>, failures: Record<string, number> = {}): typeof fetch {
  return (async (url: string) => {
    if (failures[url] !== undefined) {
      return { ok: false, status: failures[url], arrayBuffer: async () => new ArrayBuffer(0) } as Response;
    }
    const bytes = chunks[url];
    if (bytes === undefined) throw new Error(`unexpected fetch ${url}`);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return { ok: true, status: 200, arrayBuffer: async () => copy } as Response;
  }) as unknown as typeof fetch;
}

function ownerWrap(sessionKey: string, recoveryPublicKey: string, keyId = 0) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(recoveryPublicKey);
  if (recipientCurve === null) throw new Error("bad recovery public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "owner" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
}

function grantWrap(sessionKey: string, devicePublicKey: string, keyId = 0) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(devicePublicKey);
  if (recipientCurve === null) throw new Error("bad device public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "grant" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
}

describe("ArchiveReader", () => {
  it("decrypts owner-wrapped archive chunks and normalizes Claude JSONL", async () => {
    const device = generateSigningKeyPair();
    const provisioning = await buildProvisioning({ deviceId: "dev1", devicePublicKey: device.publicKey, deviceSecretKey: device.secretKey });
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://objects.test/chunk-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), ownerRecoveryPublicKey: provisioning.recoveryPublicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [ownerWrap(sessionKey, provisioning.recoveryPublicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      uskB64: provisioning.usk,
      fetchImpl: fakeFetch({ "https://objects.test/chunk-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
    expect(result.bytesRead).toBe(rawBytes.byteLength);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
  });

  it("decrypts grant-wrapped archive chunks and normalizes Codex rollout JSONL", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(codexJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://objects.test/grant-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://objects.test/grant-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(codexJsonl);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "grant hello" } }]);
  });

  it("throws no-key when relay allowed read but returned no unwrap material", async () => {
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwraps: [],
      urlTtlSeconds: 60,
    };

    await expect(readArchive(contents, { fetchImpl: fakeFetch({}) })).rejects.toMatchObject({ reason: "no-key" });
  });

  it("concatenates chunks before parsing a line split across chunk boundaries", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const first = sealChunk({ bytes: rawBytes.slice(0, 19), sessionKey, index: 0, getUrl: "https://objects.test/split-0" });
    const second = sealChunk({ bytes: rawBytes.slice(19), sessionKey, index: 1, getUrl: "https://objects.test/split-1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), totalBytes: rawBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://objects.test/split-0": first.cipherBytes,
        "https://objects.test/split-1": second.cipherBytes,
      }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
  });

  it("decrypts mixed key epochs with the matching unwrap for each chunk", async () => {
    const device = generateSigningKeyPair();
    const key0 = generateSymmetricKey();
    const key1 = generateSymmetricKey();
    const firstBytes = new TextEncoder().encode("{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"old\"}}\n");
    const secondBytes = new TextEncoder().encode("{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"new\"}}\n");
    const first = sealChunk({ bytes: firstBytes, sessionKey: key0, index: 0, keyId: 0, getUrl: "https://objects.test/e0" });
    const second = sealChunk({ bytes: secondBytes, sessionKey: key1, index: 0, keyId: 1, getUrl: "https://objects.test/e1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), currentKeyId: 1, chunkCount: 2, totalBytes: firstBytes.byteLength + secondBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwraps: [grantWrap(key1, device.publicKey, 1), grantWrap(key0, device.publicKey, 0)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://objects.test/e0": first.cipherBytes,
        "https://objects.test/e1": second.cipherBytes,
      }),
    });

    expect(result.rawJsonl).toBe(`${new TextDecoder().decode(firstBytes)}${new TextDecoder().decode(secondBytes)}`);
    expect(result.events).toEqual([
      { kind: "assistant_text", data: { text: "old" } },
      { kind: "assistant_text", data: { text: "new" } },
    ]);
  });

  it("throws decrypt-failed when the key wrap has been tampered with", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://objects.test/tampered" });
    const wrap = ownerWrap(sessionKey, device.publicKey);
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [chunk.entry],
      unwraps: [{ ...wrap, boxed: b64(new Uint8Array(24)) }],
      urlTtlSeconds: 60,
    };

    await expect(readArchive(contents, {
      uskB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://objects.test/tampered": chunk.cipherBytes }),
    })).rejects.toMatchObject({ reason: "decrypt-failed" });
  });

  it("unwraps the archive session key without downloading chunks", () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    expect(unwrapArchiveSessionKey(contents, { deviceSecretKeyB64: device.secretKey })).toBe(sessionKey);
  });
});

/**
 * The tail window, which replaced a refusal.
 *
 * `MAX_ARCHIVE_PLAINTEXT_BYTES` used to bound the *whole* archive and `readArchive` threw when the
 * bound was crossed (#224), so a 67 MB Claude or 308 MB Codex session could not be opened at all -
 * a dead path, not a slow one. The reader now holds a byte-bounded suffix and walks up it on demand,
 * and the marker on screen is what makes a suffix a different artifact from the indistinguishable
 * truncation that argument was aimed at.
 *
 * Selection is by cumulative **bytes**, never by chunk count: `FLUSH_SIZE_THRESHOLD` is a minimum
 * flush trigger and nothing caps a chunk's size, so "the last k chunks" has unbounded cost. None of
 * these tests allocates 8 MB - both bounds are injectable.
 */
describe("the tail window", () => {
  const codexLine = (message: string): string => `${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message } })}\n`;
  const urlOf = (index: number): string => `https://objects.test/bound-${index}`;
  const textsOf = (events: { kind: string; data: unknown }[]): string[] =>
    events.filter((e) => e.kind === "assistant_text").map((e) => String((e.data as { text?: unknown }).text));

  /** One chunk per message, plus a fetch that records what was actually asked for. */
  function codexArchive(opts: { messages: string[]; declaredTotalBytes?: number }) {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const parts = opts.messages.map((message) => new TextEncoder().encode(codexLine(message)));
    const sealed = parts.map((bytes, index) => sealChunk({ bytes, sessionKey, index, getUrl: urlOf(index) }));
    const plaintextBytes = parts.reduce((total, part) => total + part.byteLength, 0);
    const fetched: string[] = [];
    const cipherByUrl = new Map(sealed.map((chunk, index) => [urlOf(index), chunk.cipherBytes]));
    const fetchImpl = (async (input: string) => {
      fetched.push(input);
      const bytes = cipherByUrl.get(input);
      if (bytes === undefined) throw new Error(`unexpected fetch ${input}`);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      } as Response;
    }) as unknown as typeof fetch;

    const contents: ArchiveContentsResponse = {
      archive: {
        ...archiveBase("codex"),
        chunkCount: sealed.length,
        totalBytes: opts.declaredTotalBytes ?? plaintextBytes,
      },
      chunks: sealed.map((chunk) => chunk.entry),
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    return {
      contents,
      inputs: { deviceSecretKeyB64: device.secretKey, fetchImpl },
      fetched,
      plaintextBytes,
      chunkBytes: parts.map((part) => part.byteLength),
    };
  }

  it("reads the last chunks that fit the window and fetches nothing above them", async () => {
    const archive = codexArchive({ messages: ["one", "two", "three", "four"] });
    // Room for the last two lines and no more.
    const windowBytes = archive.chunkBytes[2]! + archive.chunkBytes[3]!;

    const result = await readArchive(archive.contents, { ...archive.inputs, windowBytes });

    expect(textsOf(result.events)).toEqual(["three", "four"]);
    // The point of choosing by declared size: the first two chunks were never downloaded, never
    // decrypted, and never paid for. On a 308 MB session that is the whole difference.
    expect(archive.fetched).toEqual([urlOf(3), urlOf(2)]);
    // Where the window starts, prefix-summed from `ArchiveChunkEntry.size` - no protocol change.
    expect(result.windowStart).toBe(archive.chunkBytes[0]! + archive.chunkBytes[1]!);
    expect(result.declaredTotalBytes).toBe(archive.plaintextBytes);
    expect(result.bytesRead).toBe(windowBytes);
    expect(result.loadMore).toBeTypeOf("function");
  });

  it("extends upward on demand without re-fetching what it already holds", async () => {
    const archive = codexArchive({ messages: ["one", "two", "three", "four"] });
    const windowBytes = archive.chunkBytes[3]!;

    const first = await readArchive(archive.contents, { ...archive.inputs, windowBytes });
    expect(textsOf(first.events)).toEqual(["four"]);
    const second = await first.loadMore!();

    // The accumulated window, re-normalized whole: the older event is prepended, not appended.
    expect(textsOf(second.events)).toEqual(["three", "four"]);
    expect(second.windowStart).toBeLessThan(first.windowStart);
    expect(second.bytesRead).toBe(archive.chunkBytes[2]! + archive.chunkBytes[3]!);
    // Only the new chunk crossed the network. Re-reading the held tail would double the cost of
    // every scroll-up and re-presign every URL.
    expect(archive.fetched).toEqual([urlOf(3), urlOf(2)]);
  });

  it("hands the same window back when the same step is asked for twice", async () => {
    const archive = codexArchive({ messages: ["one", "two", "three"] });
    const first = await readArchive(archive.contents, { ...archive.inputs, windowBytes: archive.chunkBytes[2]! });

    const [a, b] = [await first.loadMore!(), await first.loadMore!()];

    // A scroll handler fires far faster than a network round trip, so a step that advanced twice
    // from one captured state would skip history. Each call steps from the state it captured.
    expect(textsOf(a.events)).toEqual(["two", "three"]);
    expect(textsOf(b.events)).toEqual(["two", "three"]);
  });

  it("walks to the start of the file and then offers no more", async () => {
    const archive = codexArchive({ messages: ["one", "two", "three"] });
    let window = await readArchive(archive.contents, { ...archive.inputs, windowBytes: archive.chunkBytes[2]! });

    while (window.loadMore) window = await window.loadMore();

    expect(textsOf(window.events)).toEqual(["one", "two", "three"]);
    // Zero is the statement "this is the whole file", which is what a view reads to decide whether
    // to render a seam at all.
    expect(window.windowStart).toBe(0);
    expect(window.rawJsonl).toBe(["one", "two", "three"].map(codexLine).join(""));
  });

  it("stops offering more once the accumulated ceiling is reached", async () => {
    const archive = codexArchive({ messages: ["one", "two", "three", "four"] });
    const oneChunk = archive.chunkBytes[3]!;

    const first = await readArchive(archive.contents, {
      ...archive.inputs,
      windowBytes: oneChunk,
      // Two chunks' worth of total plaintext, and not a byte more.
      maxBytes: oneChunk + archive.chunkBytes[2]!,
    });
    const second = await first.loadMore!();

    // The ceiling is a memory bound, not a refusal: the reader keeps the two chunks they have and
    // the seam says the page will hold no more. Nothing is thrown and nothing is discarded.
    expect(textsOf(second.events)).toEqual(["three", "four"]);
    expect(second.windowStart).toBeGreaterThan(0);
    expect(second.loadMore).toBeUndefined();
    expect(archive.fetched).toEqual([urlOf(3), urlOf(2)]);
  });

  it("takes one chunk however small the window, so a step always makes progress", async () => {
    const archive = codexArchive({ messages: ["one", "two"] });

    // A window of zero would otherwise select nothing, and a "load earlier" that loads nothing is
    // worse than no button. A single chunk larger than the whole ceiling is the same case.
    const result = await readArchive(archive.contents, { ...archive.inputs, windowBytes: 0, maxBytes: 0 });

    expect(textsOf(result.events)).toEqual(["two"]);
    expect(result.bytesRead).toBe(archive.chunkBytes[1]!);
  });

  it("holds the whole archive with no seam when it fits inside the window", async () => {
    const archive = codexArchive({ messages: ["one", "two"] });

    const result = await readArchive(archive.contents, archive.inputs);

    expect(result.windowStart).toBe(0);
    expect(result.loadMore).toBeUndefined();
    expect(textsOf(result.events)).toEqual(["one", "two"]);
    expect(result.bytesRead).toBe(archive.plaintextBytes);
  });

  it("defaults to an 8 MB window inside a 32 MB page ceiling", async () => {
    expect(ARCHIVE_WINDOW_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_ARCHIVE_PLAINTEXT_BYTES).toBe(32 * 1024 * 1024);
    // 8 MB is a quarter of the ceiling and far above the p90 of either corpus, so an ordinary
    // archive still opens whole. Nothing here allocates it: two lines fit trivially.
    const archive = codexArchive({ messages: ["one", "two"] });

    await expect(readArchive(archive.contents, archive.inputs)).resolves.toMatchObject({ windowStart: 0 });
  });

  /*
   * An unusable bound means the default, never *no* bound. This is the failure mode a byte bound is
   * most likely to die of quietly: every check is a `>` comparison and `x > NaN` is `false`, so one
   * `Number("8mb")` upstream would have switched the whole thing off with no error, no warning and a
   * passing suite. `Infinity` is the same hole worn openly, and a negative or fractional bound is a
   * caller's mistake rather than a policy worth honouring.
   */
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    "ignores a window of %p and applies the shipped default rather than no window at all",
    async (windowBytes) => {
      const archive = codexArchive({ messages: ["one", "two"] });

      const result = await readArchive(archive.contents, { ...archive.inputs, windowBytes });

      // The default is 8 MB, so both chunks fit: a `NaN` window that had disabled the bound would
      // look identical here, which is why the ceiling case below is asserted the other way round.
      expect(textsOf(result.events)).toEqual(["one", "two"]);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    "ignores a ceiling of %p, so the window stays extendable up to the shipped 32 MB",
    async (maxBytes) => {
      const archive = codexArchive({ messages: ["one", "two", "three"] });

      const result = await readArchive(archive.contents, {
        ...archive.inputs,
        windowBytes: archive.chunkBytes[2]!,
        maxBytes,
      });

      // A ceiling of 0 - which is what `Math.min(step, NaN)` and friends would collapse to - would
      // leave `loadMore` absent after the first chunk.
      expect(result.loadMore).toBeTypeOf("function");
    },
  );
});

/**
 * A chunk boundary is an arbitrary byte offset - mid-line and even mid-UTF-8-codepoint - because
 * `SessionArchiver` writes whatever the delta read returned (`crates/cadre-archive/src/archiver.rs`)
 * and tolerates a short read. Two consequences, both pinned here.
 */
describe("a window that starts mid-file", () => {
  const line = (message: string): string => `${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message } })}\n`;
  const urlOf = (index: number): string => `https://objects.test/cut-${index}`;

  /** One archive holding `raw`, cut into chunks at the given byte offsets. */
  function cutArchive(raw: string, cuts: number[]) {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const bytes = new TextEncoder().encode(raw);
    const bounds = [0, ...cuts, bytes.byteLength];
    const parts = bounds.slice(0, -1).map((from, i) => bytes.slice(from, bounds[i + 1]));
    const sealed = parts.map((part, index) => sealChunk({ bytes: part, sessionKey, index, getUrl: urlOf(index) }));
    const cipherByUrl = new Map(sealed.map((chunk, index) => [urlOf(index), chunk.cipherBytes]));
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), chunkCount: sealed.length, totalBytes: bytes.byteLength },
      chunks: sealed.map((chunk) => chunk.entry),
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    return {
      contents,
      inputs: {
        deviceSecretKeyB64: device.secretKey,
        fetchImpl: fakeFetch(Object.fromEntries(cipherByUrl)),
      },
      chunkBytes: parts.map((part) => part.byteLength),
    };
  }

  it("drops the partial first line rather than handing a torn record to the normalizer", async () => {
    const raw = `${line("first")}${line("second")}${line("third")}`;
    // The cut lands in the middle of the second record, so a window starting there begins with the
    // tail of a JSON object.
    const midSecond = raw.indexOf("second") + 2;
    const archive = cutArchive(raw, [midSecond]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await readArchive(archive.contents, {
        ...archive.inputs,
        windowBytes: archive.chunkBytes[1]!,
      });

      // The torn half-record is gone and the whole record below it survives. Keeping it would have
      // rendered an `<unparseable>` diagnostic at the top of every windowed archive.
      expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "third" } }]);
      expect(warn.mock.calls.flat().join("\n")).not.toContain("<unparseable>");
      // The reported offset is past the trimmed remnant, not the chunk boundary: it is where the
      // first *whole* record of the window begins.
      expect(result.windowStart).toBe(raw.indexOf(line("third")));
    } finally {
      warn.mockRestore();
    }
  });

  it("stitches the window before decoding, so a codepoint split across a boundary survives", async () => {
    const raw = `${line("café — 你好")}${line("second")}`;
    const utf8 = new TextEncoder().encode(raw);
    // Inside the three-byte U+4F60. A per-chunk `TextDecoder` is non-fatal, so it would replace the
    // halves with U+FFFD on each side and say nothing at all about it.
    const insideCodepoint = utf8.lastIndexOf(0xe4) + 1;
    const archive = cutArchive(raw, [insideCodepoint]);

    const result = await readArchive(archive.contents, archive.inputs);

    expect(result.windowStart).toBe(0);
    expect(result.rawJsonl).not.toContain("�");
    expect(result.events).toEqual([
      { kind: "assistant_text", data: { text: "café — 你好" } },
      { kind: "assistant_text", data: { text: "second" } },
    ]);
  });

  it("yields nothing rather than a torn line when the whole window is one record", async () => {
    const raw = `${line("first")}${line("second")}`;
    const archive = cutArchive(raw, [raw.indexOf("second")]);

    // A window smaller than the record it lands in holds no complete record at all. Emitting the
    // fragment would put invalid JSON through the normalizer; the reader steps further up instead.
    const result = await readArchive(archive.contents, { ...archive.inputs, windowBytes: 1, maxBytes: 1 });

    expect(result.events).toEqual([]);
    expect(result.rawJsonl).toBe("");
  });
});

/**
 * Which epochs a read has to be able to open: **the ones in its window, and no others.**
 *
 * `unwrapArchiveSessionKeys` used to throw on the first epoch it could not open, which locked out
 * exactly the readers the epoch scheme exists to serve.
 */
describe("key epochs a window does not need", () => {
  const line = (message: string): string => `${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message } })}\n`;

  function twoEpochArchive(opts: { grantOld: boolean }) {
    const device = generateSigningKeyPair();
    const stranger = generateSigningKeyPair();
    const oldKey = generateSymmetricKey();
    const newKey = generateSymmetricKey();
    const oldBytes = new TextEncoder().encode(line("before the rotation"));
    const newBytes = new TextEncoder().encode(line("after the rotation"));
    const old = sealChunk({ bytes: oldBytes, sessionKey: oldKey, index: 0, keyId: 0, getUrl: "https://objects.test/ep0" });
    const fresh = sealChunk({ bytes: newBytes, sessionKey: newKey, index: 0, keyId: 1, getUrl: "https://objects.test/ep1" });
    const contents: ArchiveContentsResponse = {
      archive: {
        ...archiveBase("codex"),
        currentKeyId: 1,
        chunkCount: 2,
        totalBytes: oldBytes.byteLength + newBytes.byteLength,
      },
      chunks: [fresh.entry, old.entry],
      unwraps: [
        // The old epoch's wrap is addressed to somebody else entirely - which is what a grantee
        // added after the rotation actually holds.
        grantWrap(oldKey, opts.grantOld ? device.publicKey : stranger.publicKey, 0),
        grantWrap(newKey, device.publicKey, 1),
      ],
      urlTtlSeconds: 60,
    };
    return {
      contents,
      inputs: {
        deviceSecretKeyB64: device.secretKey,
        fetchImpl: fakeFetch({
          "https://objects.test/ep0": old.cipherBytes,
          "https://objects.test/ep1": fresh.cipherBytes,
        }),
      },
      newBytes: newBytes.byteLength,
    };
  }

  it("reads a tail whose epoch it can open, past an older epoch it cannot", async () => {
    const archive = twoEpochArchive({ grantOld: false });

    const result = await readArchive(archive.contents, { ...archive.inputs, windowBytes: archive.newBytes });

    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "after the rotation" } }]);
    expect(result.windowStart).toBeGreaterThan(0);
  });

  it("names the epoch it cannot open when the reader scrolls into it", async () => {
    const archive = twoEpochArchive({ grantOld: false });
    const window = await readArchive(archive.contents, { ...archive.inputs, windowBytes: archive.newBytes });

    // Not silence and not a whole-archive refusal: a `no-key` naming the epoch, thrown only when a
    // chunk of it is actually wanted.
    await expect(window.loadMore!()).rejects.toMatchObject({ reason: "no-key" });
  });

  it("reads both epochs when both unwrap", async () => {
    const archive = twoEpochArchive({ grantOld: true });

    const result = await readArchive(archive.contents, archive.inputs);

    expect(result.events).toEqual([
      { kind: "assistant_text", data: { text: "before the rotation" } },
      { kind: "assistant_text", data: { text: "after the rotation" } },
    ]);
  });

  it("opens an archive whose org wrap the reader holds no secret for", async () => {
    // The same lockout without any rotation at all: a workspace with org recovery configured seals
    // every epoch to the org key *as well*, and the owner holds no share of it. Refusing on that
    // wrap refused the owner their own archive.
    const orgKey = generateSigningKeyPair();
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const bytes = new TextEncoder().encode(line("mine to read"));
    const chunk = sealChunk({ bytes, sessionKey, index: 0, getUrl: "https://objects.test/org-and-grant" });
    const sender = generateSigningKeyPair();
    const orgCurve = convertPublicKey(orgKey.publicKey);
    if (orgCurve === null) throw new Error("bad org public key");
    const orgSealed = boxSeal(sessionKey, orgCurve, convertSecretKey(sender.secretKey));
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), totalBytes: bytes.byteLength, orgRecoveryPublicKey: orgKey.publicKey },
      chunks: [chunk.entry],
      unwraps: [
        { kind: "org", boxed: orgSealed.ciphertext, nonce: orgSealed.nonce, senderPublicKey: sender.publicKey, keyId: 0 },
        grantWrap(sessionKey, device.publicKey, 0),
      ],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://objects.test/org-and-grant": chunk.cipherBytes }),
    });

    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "mine to read" } }]);
  });
});

/**
 * The Claude half of this lives in the adapter (`src/claude-tail/transcript.test.ts`); the two
 * guards were written apart and disagreed, and the comment on the Claude one described the trimmed
 * behaviour it did not have (#224).
 */
describe("what counts as a blank line", () => {
  /** One single-chunk Codex archive holding exactly `raw`, sealed to a fresh device key. */
  function codexArchiveOf(raw: string, url: string) {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(raw);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: url });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    return {
      contents,
      inputs: { deviceSecretKeyB64: device.secretKey, fetchImpl: fakeFetch({ [url]: chunk.cipherBytes }) },
    };
  }

  it("skips a whitespace-only line on the Codex path, as the Claude side does", async () => {
    // `"  ".length > 0`, so an untrimmed guard hands this to the normalizer and it reports a
    // diagnostic-only `<unparseable>`. Both vendor paths now agree on what a blank line is.
    const blank = codexArchiveOf(`${codexJsonl}   \n\t\n`, "https://objects.test/blank-0");
    // The control, and this test is worthless without it: the adapter reports an unrecognized record
    // type *once per process* (`warnOnce`, `packages/adapter/src/mirror/transcript.ts`). Any earlier
    // `<unparseable>` in this process would spend that memo, and then "no `<unparseable>` warning"
    // would be true no matter what the guard did. Reading a genuinely torn line proves the channel
    // is still live - a spent memo fails the test here instead of faking a pass above.
    const torn = codexArchiveOf('{"type":"event_ms', "https://objects.test/torn-0");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await readArchive(blank.contents, blank.inputs);

      expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "grant hello" } }]);
      expect(warn.mock.calls.flat().join("\n")).not.toContain("<unparseable>");

      const tornResult = await readArchive(torn.contents, torn.inputs);

      expect(tornResult.events).toEqual([]);
      expect(warn.mock.calls.flat().join("\n")).toContain("<unparseable>");
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * What a Claude archive actually holds (#197).
 *
 * `SessionArchiver` copies the vendor's own transcript file — `~/.claude/projects/<slug>/
 * <session>.jsonl` — into the archive verbatim. That file is *not* the Claude Agent SDK message
 * stream, and it is not a list of turns either: its records form a DAG, so a conversation the
 * human rewound leaves the abandoned drafts in the file next to the prompt they actually sent.
 * Rendering it needs the transcript normalizer *behind* the thread reconstruction, which is what
 * `normalizeClaudeTranscript` is.
 *
 * The fixture is a real branched transcript (Claude Code 2.1.218, payloads scrubbed, DAG
 * byte-identical): one prompt edited and re-sent three times, then a turn whose parallel tool
 * calls fork the record chain without branching the conversation.
 */
const BRANCHED_FIXTURE = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "adapter",
  "test",
  "fixtures",
  "claude-branched.jsonl",
);

describe("a Claude archive is a transcript file, not an SDK message stream", () => {
  async function readBranchedArchive() {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(readFileSync(BRANCHED_FIXTURE, "utf8"));
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://objects.test/branched-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    return readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://objects.test/branched-0": chunk.cipherBytes }),
    });
  }

  const textsOf = (events: { kind: string; data: unknown }[], kind: string): string[] =>
    events.filter((e) => e.kind === kind).map((e) => String((e.data as { text?: unknown }).text));

  it("renders the human turns of the surviving thread and none of the abandoned drafts", async () => {
    const { events } = await readBranchedArchive();

    // The SDK normalizer emits nothing at all for these: a transcript's human turn carries
    // `message.content` as a bare *string*, and `normalizeClaude` only reads array content. So the
    // whole conversation the human had was missing from an archive read.
    expect(textsOf(events, "user_message")).toEqual([
      "/model",
      "final: show the map tab on mobile, add the site name to the header, link the logo home, and keep the desktop layout unchanged",
    ]);
    // Only the thread reconstruction can know these three are dead branches; every one of them is
    // a `user` record indistinguishable, line by line, from the prompt that survived.
    for (const draft of ["draft one", "draft two", "draft three"]) {
      expect(textsOf(events, "user_message").join("\n")).not.toContain(draft);
    }
  });

  it("keeps the parallel tool calls and surfaces the extended thinking the SDK normalizer drops", async () => {
    const { events } = await readBranchedArchive();

    expect(events.filter((e) => e.kind === "tool_call")).toHaveLength(6);
    expect(events.filter((e) => e.kind === "tool_result")).toHaveLength(5);
    // Three `thinking`-only assistant records. `normalizeClaude` has no branch for the block, so
    // they used to vanish; the transcript normalizer renders them as collapsed status lines.
    const phases = events.filter((e) => e.kind === "status").map((e) => (e.data as { phase: string }).phase);
    expect(phases.filter((p) => p === "thinking")).toHaveLength(3);
  });

  it("drops the session bookkeeping that surrounds the conversation", async () => {
    const { events } = await readBranchedArchive();

    // `attachment`, `mode`, `last-prompt`, `file-history-snapshot`, `ai-title` and the injected
    // `<local-command-*>` meta turns are all in the fixture and none of them is conversation.
    expect(events.every((e) => e.kind !== "transcript_line")).toBe(true);
    expect(textsOf(events, "user_message").join("\n")).not.toContain("local-command");
  });

  /**
   * A **suffix** of the same real transcript, one chunk per line, windowed to the last few.
   *
   * This is the vendor whose records form a DAG, so it is the one where a window could plausibly
   * fail rather than degrade: the check is that the reconstruction resolves at all, emits the tail's
   * live records, and reports a seam. What a suffix loses is exact pruning of a rewind whose winning
   * sibling is above the window - which is what the seam marker declares rather than hides.
   */
  it("resolves the thread over a window that starts mid-file", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const raw = readFileSync(BRANCHED_FIXTURE, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0).map((l) => new TextEncoder().encode(`${l}\n`));
    const sealed = lines.map((bytes, index) =>
      sealChunk({ bytes, sessionKey, index, getUrl: `https://objects.test/branched-line-${index}` }));
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), chunkCount: sealed.length, totalBytes: raw.length },
      chunks: sealed.map((chunk) => chunk.entry),
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    const tailBytes = lines.slice(-4).reduce((n, l) => n + l.byteLength, 0);

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      windowBytes: tailBytes,
      fetchImpl: fakeFetch(Object.fromEntries(sealed.map((chunk, index) => [
        `https://objects.test/branched-line-${index}`,
        chunk.cipherBytes,
      ]))),
    });

    const whole = await readBranchedArchive();

    expect(result.windowStart).toBeGreaterThan(0);
    expect(result.events.length).toBeGreaterThan(0);
    // The end of the conversation is what a tail-first read is for: the window's last events are
    // the whole-file read's last events, resolved the same way.
    expect(result.events).toEqual(whole.events.slice(-result.events.length));
  });
});

describe("org recovery unwraps (mechanism C)", () => {
  function orgWrap(sessionKey: string, orgPublicKey: string, keyId = 0) {
    const sender = generateSigningKeyPair();
    const recipientCurve = convertPublicKey(orgPublicKey);
    if (recipientCurve === null) throw new Error("bad org public key");
    const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
    return { kind: "org" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
  }

  it("decrypts an archive with the reconstructed org secret", async () => {
    const orgKey = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://objects.test/org-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), orgRecoveryPublicKey: orgKey.publicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [orgWrap(sessionKey, orgKey.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      orgSecretKeyB64: orgKey.secretKey,
      fetchImpl: fakeFetch({ "https://objects.test/org-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
  });

  it("reports which secret an org unwrap needs when it is missing", () => {
    const orgKey = generateSigningKeyPair();
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwraps: [orgWrap(generateSymmetricKey(), orgKey.publicKey)],
      urlTtlSeconds: 60,
    };

    // A device or user secret must not be silently tried against an org wrap.
    expect(() => unwrapArchiveSessionKeys(contents, { deviceSecretKeyB64: orgKey.secretKey }))
      .toThrow(/org unwrap requires orgSecretKeyB64/);
  });

  // Issue #143: the org ceremony authenticates its reconstruction here, against the archive's own
  // wrap. `box` carries a MAC, so opening it is proof the key is right - and unlike the archive's
  // `orgRecoveryPublicKey`, it does not go stale when the workspace rotates its org key.
  describe("orgSecretOpensArchive", () => {
    function orgContents(sessionKey: string, orgPublicKey: string, workspaceKey = orgPublicKey): ArchiveContentsResponse {
      return {
        archive: { ...archiveBase("claude"), orgRecoveryPublicKey: workspaceKey },
        chunks: [],
        unwraps: [orgWrap(sessionKey, orgPublicKey)],
        urlTtlSeconds: 60,
      };
    }

    it("accepts the secret that opens the wrap and refuses any other", () => {
      const orgKey = generateSigningKeyPair();
      const other = generateSigningKeyPair();
      const contents = orgContents(generateSymmetricKey(), orgKey.publicKey);

      expect(orgSecretOpensArchive(contents, orgKey.secretKey)).toBe(true);
      expect(orgSecretOpensArchive(contents, other.secretKey)).toBe(false);
      // What a quorum short of the threshold hands back: 64 bytes of the right shape.
      expect(orgSecretOpensArchive(contents, b64(new Uint8Array(64)))).toBe(false);
    });

    it("still accepts an archive written under a previous org key generation", () => {
      const oldGeneration = generateSigningKeyPair();
      const currentGeneration = generateSigningKeyPair();
      // The archive keeps the generation it was written under; `archive.orgRecoveryPublicKey` is
      // the workspace's *current* key, which the relay resolves live. Checking the reconstruction
      // against that field would reject the only quorum that can open this archive.
      const contents = orgContents(generateSymmetricKey(), oldGeneration.publicKey, currentGeneration.publicKey);

      expect(orgSecretOpensArchive(contents, oldGeneration.secretKey)).toBe(true);
      expect(orgSecretOpensArchive(contents, currentGeneration.secretKey)).toBe(false);
    });

    it("accepts a quorum that opens one epoch of an archive that spans an org rotation", () => {
      const oldGeneration = generateSigningKeyPair();
      const newGeneration = generateSigningKeyPair();
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), orgRecoveryPublicKey: newGeneration.publicKey, currentKeyId: 1 },
        chunks: [],
        unwraps: [
          orgWrap(generateSymmetricKey(), oldGeneration.publicKey, 0),
          orgWrap(generateSymmetricKey(), newGeneration.publicKey, 1),
        ],
        urlTtlSeconds: 60,
      };

      // Deliberately `some`, not `every`: each generation's quorum opens its own epochs, so
      // demanding all of them would call a correct reconstruction corrupt. Whether the *whole*
      // archive is readable is `readArchive`'s answer to give, per epoch, and not this check's.
      expect(orgSecretOpensArchive(contents, oldGeneration.secretKey)).toBe(true);
      expect(orgSecretOpensArchive(contents, newGeneration.secretKey)).toBe(true);
      expect(orgSecretOpensArchive(contents, generateSigningKeyPair().secretKey)).toBe(false);
    });

    it("refuses an archive with no org wrap at all, and hasOrgUnwrap says so first", () => {
      const orgKey = generateSigningKeyPair();
      const contents: ArchiveContentsResponse = {
        archive: archiveBase("claude"),
        chunks: [],
        unwraps: [],
        urlTtlSeconds: 60,
      };

      expect(hasOrgUnwrap(contents)).toBe(false);
      expect(orgSecretOpensArchive(contents, orgKey.secretKey)).toBe(false);
      expect(hasOrgUnwrap(orgContents(generateSymmetricKey(), orgKey.publicKey))).toBe(true);
    });
  });

  describe("durable sessions: machine key pinning (#927), raw mode & SHA-256 (#169)", () => {
    function makePinStore(initial: Record<string, string> = {}): MachineKeyPinStore {
      const map = new Map<string, string>(Object.entries(initial));
      return {
        get: (id) => map.get(id),
        trust: (id, key) => {
          const existing = map.get(id);
          if (existing !== undefined) return existing;
          map.set(id, key);
          return key;
        },
      };
    }

    function digestHex(bytes: Uint8Array): string {
      return createHash("sha256").update(bytes).digest("hex");
    }

    it("refuses a substituted grant senderPublicKey when the machine key is pinned (#927)", async () => {
      const device = generateSigningKeyPair();
      const genuineMachine = generateSigningKeyPair();
      const attacker = generateSigningKeyPair();
      const sessionKey = generateSymmetricKey();
      const pins = makePinStore({ "m-1": genuineMachine.publicKey });

      const recipientCurve = convertPublicKey(device.publicKey)!;
      const forged = boxSeal(sessionKey, recipientCurve, convertSecretKey(attacker.secretKey));
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), machineId: "m-1" },
        chunks: [],
        unwraps: [{
          kind: "grant",
          boxed: forged.ciphertext,
          nonce: forged.nonce,
          senderPublicKey: attacker.publicKey,
          keyId: 0,
        }],
        urlTtlSeconds: 60,
      };

      await expect(readArchive(contents, {
        deviceSecretKeyB64: device.secretKey,
        machineKeyPins: pins,
        expectedMachineId: "m-1",
        fetchImpl: fakeFetch({}),
      })).rejects.toMatchObject({ reason: "machine-key-mismatch" });
    });

    it("refuses a substituted owner unwrap senderPublicKey when the machine key is pinned (#927)", () => {
      const owner = generateSigningKeyPair();
      const genuineMachine = generateSigningKeyPair();
      const attacker = generateSigningKeyPair();
      const sessionKey = generateSymmetricKey();
      const pins = makePinStore({ "m-1": genuineMachine.publicKey });

      const recipientCurve = convertPublicKey(owner.publicKey)!;
      const forged = boxSeal(sessionKey, recipientCurve, convertSecretKey(attacker.secretKey));
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), machineId: "m-1", ownerRecoveryPublicKey: owner.publicKey },
        chunks: [],
        unwraps: [{
          kind: "owner",
          boxed: forged.ciphertext,
          nonce: forged.nonce,
          senderPublicKey: attacker.publicKey,
          keyId: 0,
        }],
        urlTtlSeconds: 60,
      };

      expect(() => unwrapArchiveSessionKeys(contents, {
        uskB64: owner.secretKey,
        machineKeyPins: pins,
        expectedMachineId: "m-1",
      })).toThrow(ArchiveReadError);
      try {
        unwrapArchiveSessionKeys(contents, { uskB64: owner.secretKey, machineKeyPins: pins, expectedMachineId: "m-1" });
      } catch (err) {
        expect((err as ArchiveReadError).reason).toBe("machine-key-mismatch");
      }
    });

    it("refuses omitted or mismatched machineId when pin verification is active (#927)", () => {
      const device = generateSigningKeyPair();
      const machine = generateSigningKeyPair();
      const sessionKey = generateSymmetricKey();
      const pins = makePinStore({ "m-1": machine.publicKey });
      const sealed = boxSeal(sessionKey, convertPublicKey(device.publicKey)!, convertSecretKey(machine.secretKey));

      const omitted: ArchiveContentsResponse = {
        archive: archiveBase("claude"), // machineId omitted
        chunks: [],
        unwraps: [{ kind: "grant", boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: machine.publicKey, keyId: 0 }],
        urlTtlSeconds: 60,
      };
      expect(() => unwrapArchiveSessionKeys(omitted, {
        deviceSecretKeyB64: device.secretKey,
        machineKeyPins: pins,
      })).toThrow(/no machineId/);

      const wrongMachine: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), machineId: "m-foreign" },
        chunks: [],
        unwraps: [{ kind: "grant", boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: machine.publicKey, keyId: 0 }],
        urlTtlSeconds: 60,
      };
      expect(() => unwrapArchiveSessionKeys(wrongMachine, {
        deviceSecretKeyB64: device.secretKey,
        machineKeyPins: pins,
        expectedMachineId: "m-1",
      })).toThrow(/expected m-1/);
    });

    it("accepts a verified #980 relay-resealed grant without pinning the relay key as the machine key", () => {
      const device = generateSigningKeyPair();
      const relayKey = generateSigningKeyPair();
      const genuineMachine = generateSigningKeyPair();
      const sessionKey = generateSymmetricKey();
      const pins = makePinStore({ "m-1": genuineMachine.publicKey });
      const sealed = boxSeal(sessionKey, convertPublicKey(device.publicKey)!, convertSecretKey(relayKey.secretKey));
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), machineId: "m-1" },
        chunks: [],
        unwraps: [{ kind: "grant", boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: relayKey.publicKey, keyId: 0 }],
        urlTtlSeconds: 60,
      };

      const opened = unwrapArchiveSessionKey(contents, {
        deviceSecretKeyB64: device.secretKey,
        machineKeyPins: pins,
        expectedMachineId: "m-1",
        relayGrantPublicKey: relayKey.publicKey,
      });
      expect(opened).toBe(sessionKey);
      expect(pins.get("m-1")).toBe(genuineMachine.publicKey);
    });

    it("reads pure-raw archives without any unwrap keys and verifies SHA-256 digests", async () => {
      const rawBytes = new TextEncoder().encode(claudeJsonl);
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), archiveMode: "raw", totalBytes: rawBytes.byteLength, ownerRecoveryPublicKey: "" },
        chunks: [{
          index: 0,
          keyId: 0,
          nonce: "",
          encoding: "raw",
          sha256: digestHex(rawBytes),
          size: rawBytes.byteLength,
          getUrl: "https://objects.test/raw-0",
        }],
        unwraps: [],
        urlTtlSeconds: 60,
      };
      expect(isPureRawArchive(contents)).toBe(true);

      const res = await readArchive(contents, {
        fetchImpl: fakeFetch({ "https://objects.test/raw-0": rawBytes }),
      });
      expect(res.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
    });

    it("reads mixed raw + sealed archives (raw -> encrypted mid-session transition)", async () => {
      const device = generateSigningKeyPair();
      const machine = generateSigningKeyPair();
      const sessionKey = generateSymmetricKey();
      const rawLine = `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "turn-1-raw" }] } })}\n`;
      const sealedLine = `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "turn-2-sealed" }] } })}\n`;
      const rawBytes = new TextEncoder().encode(rawLine);
      const sealedBytes = new TextEncoder().encode(sealedLine);
      const sealedChunk = sealChunk({ bytes: sealedBytes, sessionKey, index: 0, keyId: 1, getUrl: "https://objects.test/e1-0" });
      const sealedWrap = boxSeal(sessionKey, convertPublicKey(device.publicKey)!, convertSecretKey(machine.secretKey));
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), machineId: "m-1", archiveMode: "encrypted", currentKeyId: 1, chunkCount: 2, totalBytes: rawBytes.byteLength + sealedBytes.byteLength },
        chunks: [
          { index: 0, keyId: 0, nonce: "", encoding: "raw", sha256: digestHex(rawBytes), size: rawBytes.byteLength, getUrl: "https://objects.test/e0-0" },
          { ...sealedChunk.entry, encoding: "sealed", sha256: digestHex(sealedChunk.cipherBytes) },
        ],
        unwraps: [{ kind: "grant", boxed: sealedWrap.ciphertext, nonce: sealedWrap.nonce, senderPublicKey: machine.publicKey, keyId: 1 }],
        urlTtlSeconds: 60,
      };
      expect(isPureRawArchive(contents)).toBe(false);

      const res = await readArchive(contents, {
        deviceSecretKeyB64: device.secretKey,
        machineKeyPins: makePinStore(),
        expectedMachineId: "m-1",
        fetchImpl: fakeFetch({
          "https://objects.test/e0-0": rawBytes,
          "https://objects.test/e1-0": sealedChunk.cipherBytes,
        }),
      });
      expect(res.events.map((e) => (e.data as { text?: string }).text)).toEqual(["turn-1-raw", "turn-2-sealed"]);
    });

    it("rejects a tampered raw chunk with digest-mismatch", async () => {
      const rawBytes = new TextEncoder().encode(claudeJsonl);
      const tampered = new TextEncoder().encode(claudeJsonl.replace("hello archive", "tampered text"));
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), archiveMode: "raw", totalBytes: rawBytes.byteLength, ownerRecoveryPublicKey: "" },
        chunks: [{
          index: 0,
          keyId: 0,
          nonce: "",
          encoding: "raw",
          sha256: digestHex(rawBytes),
          size: rawBytes.byteLength,
          getUrl: "https://objects.test/tampered-0",
        }],
        unwraps: [],
        urlTtlSeconds: 60,
      };

      await expect(readArchive(contents, {
        fetchImpl: fakeFetch({ "https://objects.test/tampered-0": tampered }),
      })).rejects.toMatchObject({ reason: "digest-mismatch" });
    });

    it("fails closed when a raw chunk omits its required SHA-256 digest", async () => {
      const rawBytes = new TextEncoder().encode(claudeJsonl);
      const contents: ArchiveContentsResponse = {
        archive: { ...archiveBase("claude"), archiveMode: "raw", totalBytes: rawBytes.byteLength, ownerRecoveryPublicKey: "" },
        chunks: [{
          index: 0,
          keyId: 0,
          nonce: "",
          encoding: "raw",
          size: rawBytes.byteLength,
          getUrl: "https://objects.test/nodigest-0",
        }],
        unwraps: [],
        urlTtlSeconds: 60,
      };

      await expect(readArchive(contents, {
        fetchImpl: fakeFetch({ "https://objects.test/nodigest-0": rawBytes }),
      })).rejects.toMatchObject({ reason: "digest-mismatch" });
    });

    it("verifyMachineKeyPin pins on first use and refuses key changes", () => {
      const pins = makePinStore();
      verifyMachineKeyPin(pins, "m-target", "pk-1", "fork target machine");
      expect(pins.get("m-target")).toBe("pk-1");
      verifyMachineKeyPin(pins, "m-target", "pk-1", "fork target machine");
      expect(() => verifyMachineKeyPin(pins, "m-target", "pk-2", "fork target machine")).toThrow(ArchiveReadError);
    });
  });
});
