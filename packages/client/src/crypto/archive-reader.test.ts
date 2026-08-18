// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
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
  ArchiveReadError,
  hasOrgUnwrap,
  MAX_ARCHIVE_PLAINTEXT_BYTES,
  orgSecretOpensArchive,
  readArchive,
  unwrapArchiveSessionKey,
  unwrapArchiveSessionKeys,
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
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/chunk-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), ownerRecoveryPublicKey: provisioning.recoveryPublicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [ownerWrap(sessionKey, provisioning.recoveryPublicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      uskB64: provisioning.usk,
      fetchImpl: fakeFetch({ "https://minio.test/chunk-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
    expect(result.bytesRead).toBe(rawBytes.byteLength);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
  });

  it("decrypts grant-wrapped archive chunks and normalizes Codex rollout JSONL", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(codexJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/grant-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/grant-0": chunk.cipherBytes }),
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
    const first = sealChunk({ bytes: rawBytes.slice(0, 19), sessionKey, index: 0, getUrl: "https://minio.test/split-0" });
    const second = sealChunk({ bytes: rawBytes.slice(19), sessionKey, index: 1, getUrl: "https://minio.test/split-1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), totalBytes: rawBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://minio.test/split-0": first.cipherBytes,
        "https://minio.test/split-1": second.cipherBytes,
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
    const first = sealChunk({ bytes: firstBytes, sessionKey: key0, index: 0, keyId: 0, getUrl: "https://minio.test/e0" });
    const second = sealChunk({ bytes: secondBytes, sessionKey: key1, index: 0, keyId: 1, getUrl: "https://minio.test/e1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), currentKeyId: 1, chunkCount: 2, totalBytes: firstBytes.byteLength + secondBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwraps: [grantWrap(key1, device.publicKey, 1), grantWrap(key0, device.publicKey, 0)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://minio.test/e0": first.cipherBytes,
        "https://minio.test/e1": second.cipherBytes,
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
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/tampered" });
    const wrap = ownerWrap(sessionKey, device.publicKey);
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [chunk.entry],
      unwraps: [{ ...wrap, boxed: b64(new Uint8Array(24)) }],
      urlTtlSeconds: 60,
    };

    await expect(readArchive(contents, {
      uskB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/tampered": chunk.cipherBytes }),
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
 * The byte ceiling (#224), decided as: bound bytes **as received**, refuse the whole archive.
 *
 * The threat is not a hostile archive so much as an honest enormous one - this runs in a browser tab
 * whose peak is roughly twice the plaintext plus the parsed thread, so a large-but-valid transcript
 * can get the tab killed before it renders anything. None of these tests allocates 32 MB: the
 * ceiling is injectable, and the one test that exercises the production default trips it with a
 * *declared* total, which costs nothing to state.
 */
describe("the archive size ceiling", () => {
  const codexLine = (message: string): string => `${JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message } })}\n`;
  const urlOf = (index: number): string => `https://minio.test/bound-${index}`;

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

  it("refuses a manifest that declares more than the ceiling before fetching anything", async () => {
    // 64 MB *claimed*, against the shipped 32 MB default - so this covers the production ceiling
    // without allocating a byte of it.
    const archive = codexArchive({ messages: ["one", "two"], declaredTotalBytes: 64 * 1024 * 1024 });

    const err = await readArchive(archive.contents, archive.inputs).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ArchiveReadError);
    expect(err).toMatchObject({ reason: "too-large" });
    expect((err as ArchiveReadError).tooLarge).toEqual({
      bytes: 64 * 1024 * 1024,
      limitBytes: MAX_ARCHIVE_PLAINTEXT_BYTES,
      source: "manifest",
    });
    // "Early and cheaply" means exactly this: no chunk was downloaded.
    expect(archive.fetched).toEqual([]);
  });

  it("counts bytes as they arrive, so a manifest that under-reports is still refused", async () => {
    // `totalBytes: 0` is the lie the early check cannot catch. The relay never sees payload bytes,
    // so it cannot validate that number either - the accumulator is the authority.
    const archive = codexArchive({ messages: ["one", "two", "three"], declaredTotalBytes: 0 });
    const ceiling = archive.chunkBytes[0]!; // the first chunk fits exactly; the second crosses

    const err = await readArchive(archive.contents, { ...archive.inputs, maxBytes: ceiling }).catch((e: unknown) => e);

    expect(err).toMatchObject({ reason: "too-large" });
    expect((err as ArchiveReadError).tooLarge).toEqual({
      bytes: archive.chunkBytes[0]! + archive.chunkBytes[1]!,
      limitBytes: ceiling,
      source: "received",
    });
    // The check is *inside* the loop, which is where most of its value is: the third chunk was
    // never fetched, never decrypted, and the concatenation never ran.
    expect(archive.fetched).toEqual([urlOf(0), urlOf(1)]);
  });

  it("renders no prefix when the bound trips - it throws rather than returning what fit", async () => {
    const archive = codexArchive({ messages: ["one", "two"], declaredTotalBytes: 0 });

    const outcome = await readArchive(archive.contents, { ...archive.inputs, maxBytes: archive.chunkBytes[0]! })
      .catch((e: unknown) => e);

    // A truncated transcript is indistinguishable from a short session, and a partial Claude file
    // can resolve its DAG differently from the whole one - so a prefix is not merely incomplete, it
    // can be wrong about which messages were really sent. Nothing readable comes back.
    expect(outcome).toBeInstanceOf(ArchiveReadError);
    expect((outcome as { events?: unknown }).events).toBeUndefined();
    expect((outcome as { rawJsonl?: unknown }).rawJsonl).toBeUndefined();
  });

  it("admits an archive that lands exactly on the ceiling", async () => {
    const archive = codexArchive({ messages: ["one", "two"] });

    const result = await readArchive(archive.contents, { ...archive.inputs, maxBytes: archive.plaintextBytes });

    expect(result.bytesRead).toBe(archive.plaintextBytes);
    expect(result.events).toEqual([
      { kind: "assistant_text", data: { text: "one" } },
      { kind: "assistant_text", data: { text: "two" } },
    ]);
  });

  it("defaults to 32 MB of plaintext when no ceiling is injected", async () => {
    expect(MAX_ARCHIVE_PLAINTEXT_BYTES).toBe(32 * 1024 * 1024);
    const archive = codexArchive({ messages: ["one"] });

    await expect(readArchive(archive.contents, archive.inputs)).resolves.toMatchObject({
      bytesRead: archive.plaintextBytes,
    });
  });

  /*
   * An unusable ceiling means the default, never *no* ceiling. This is the failure mode a byte bound
   * is most likely to die of quietly: every check in the reader is a `>` comparison, and `x > NaN` is
   * `false`, so one `Number("32mb")` upstream would have switched the whole bound off with no error,
   * no warning, and a passing test suite. `Infinity` is the same hole worn openly, and a negative or
   * fractional ceiling is a caller's mistake rather than a policy worth honouring.
   */
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    "ignores a ceiling of %p and applies the default rather than no bound at all",
    async (maxBytes) => {
      const archive = codexArchive({ messages: ["one", "two"], declaredTotalBytes: 64 * 1024 * 1024 });

      const err = await readArchive(archive.contents, { ...archive.inputs, maxBytes }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ArchiveReadError);
      expect((err as ArchiveReadError).tooLarge).toEqual({
        bytes: 64 * 1024 * 1024,
        limitBytes: MAX_ARCHIVE_PLAINTEXT_BYTES,
        source: "manifest",
      });
      expect(archive.fetched).toEqual([]);
    },
  );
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
    const blank = codexArchiveOf(`${codexJsonl}   \n\t\n`, "https://minio.test/blank-0");
    // The control, and this test is worthless without it: the adapter reports an unrecognized record
    // type *once per process* (`warnOnce`, `packages/adapter/src/mirror/transcript.ts`). Any earlier
    // `<unparseable>` in this process would spend that memo, and then "no `<unparseable>` warning"
    // would be true no matter what the guard did. Reading a genuinely torn line proves the channel
    // is still live - a spent memo fails the test here instead of faking a pass above.
    const torn = codexArchiveOf('{"type":"event_ms', "https://minio.test/torn-0");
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
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/branched-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };
    return readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/branched-0": chunk.cipherBytes }),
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
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/org-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), orgRecoveryPublicKey: orgKey.publicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [orgWrap(sessionKey, orgKey.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      orgSecretKeyB64: orgKey.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/org-0": chunk.cipherBytes }),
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
});
