/**
 * The TypeScript half of the archive fence: makes the **TypeScript daemon** the judge of what
 * the Rust archiver wrote.
 *
 * `crates/cadre-archive/tests/fork.rs` proves the Rust reader can open the frozen two-epoch
 * archive from `packages/crypto/src/vectors/golden-vectors.ts` (TS → Rust). This script proves
 * the other direction (Rust → TS), which is the one that decides whether a Rust daemon may ever
 * write to a real archive:
 *
 *   1. `packages/daemon/src/archive/fork.ts`'s `downloadAndDecrypt` — the production reader, not
 *      a reimplementation — must reassemble the exact transcript the Rust archiver sealed.
 *   2. `@cadre/crypto` must open **each epoch's wrap to exactly the key that sealed that epoch's
 *      chunks**. That is the key-epoch invariant, checked from outside both implementations:
 *      `boxOpen(wraps[keyId]) === epochKeys[keyId]`, and the chunk opens under it.
 *   3. Mispairing the two epochs' wraps must make (1) fail. Without this, (1) would still pass
 *      against a reader that ignored `keyId` and tried every key — and such a reader would
 *      happily "restore" a corrupted archive.
 *
 * Why (1) is not redundant with (2): (2) is this script doing the crypto itself, so it fences
 * the *format*. (1) is the shipped TypeScript doing it, so it fences the *code path a real fork
 * restore takes* — the grant filter, the `(keyId, index)` sort, the double base64, and the
 * concatenation.
 *
 * One adaptation, stated plainly: the archiver publishes `owner`/`org` recovery wraps, and
 * `downloadAndDecrypt` consumes only `grant` material, so the wraps are re-tagged as grants for
 * step (1) and the owner secret key is passed as the machine key. The cryptography is identical
 * — both are `box(sessionKey → recipient curve pubkey)` from an ephemeral ed25519 sender, and a
 * daemon opening a grant performs exactly the operation an owner performs on a recovery wrap.
 * What this therefore does *not* fence is the relay's choice of which material to return, which
 * is not the daemon's code.
 *
 * ── Running it ───────────────────────────────────────────────────────────────────────────────
 *
 * Step 1, from `crates/`:
 *
 *   cargo run -p cadre-archive --bin emit-archive -- target/rust-archive.json
 *
 * Step 2, from a checkout with `node_modules` installed. **`CADRE_FORK_ENTRY` is now required and
 * has no working value in this repo** — the module it named was deleted with the TypeScript daemon;
 * see the note on its resolution below:
 *
 *   CADRE_FORK_ENTRY=file:///<repo>/<a module exporting downloadAndDecrypt> \
 *   CADRE_CRYPTO_ENTRY=file:///<repo>/packages/crypto/src/index.ts \
 *     node_modules/.bin/tsx <worktree>/crates/cadre-archive/interop/verify-rust-archive.mjs \
 *                           <worktree>/crates/target/rust-archive.json
 *
 * Both modules are imported **by path**, not by package name, so the Rust port cannot edit its
 * own oracle and this script does not need to be a workspace member. The env overrides exist
 * because the Rust workspace is usually a git worktree with no `node_modules` of its own; point
 * them at the main checkout.
 *
 * Exit code 0 and an `OK — N checks passed` line is the only passing result.
 */
import { readFile } from "node:fs/promises";

const argPath = process.argv[2];
if (!argPath) {
  console.error("usage: verify-rust-archive.mjs <rust-archive.json>");
  process.exit(2);
}

const here = new URL("./", import.meta.url);
/**
 * **The oracle this step needs no longer exists, and there is no default that could stand in.**
 *
 * `packages/daemon/src/archive/fork.ts` was deleted with the TypeScript daemon. The only TypeScript
 * archive reader left is the client's in-page one, `packages/client/src/crypto/archive-reader.ts`,
 * and it is not a drop-in: it exports `readArchive(contents, inputs)` rather than
 * `downloadAndDecrypt(...)`, and takes the viewer's own key material rather than a machine key. So
 * re-pointing this at it is a real adaptation of the section below, not a path change — see the
 * follow-up in `docs/superpowers/deferred-followups.md`.
 *
 * Refused loudly rather than defaulted, because the failure to avoid is a *silent* one: step (2)
 * below does the crypto itself and would still print `OK`, leaving the impression that the
 * Rust → TypeScript direction is fenced when the half that reads it through shipping code is gone.
 */
const forkSpecifier = process.env.CADRE_FORK_ENTRY;
const cryptoSpecifier = process.env.CADRE_CRYPTO_ENTRY
  ?? new URL("../../../packages/crypto/src/index.ts", here).href;

if (!forkSpecifier) {
  console.error(
    "CADRE_FORK_ENTRY is required, and its old default is gone: `packages/daemon/src/archive/fork.ts`\n"
      + "was deleted with the TypeScript daemon. Point it at a module exporting `downloadAndDecrypt`,\n"
      + "or adapt this script to `packages/client/src/crypto/archive-reader.ts`'s `readArchive`, which\n"
      + "is now the only shipping TypeScript reader. Running without an oracle would fence the format\n"
      + "and claim to have fenced the code path.",
  );
  process.exit(2);
}

const { downloadAndDecrypt } = await import(forkSpecifier);
const { b64, b64decode, boxOpen, convertPublicKey, convertSecretKey, secretboxOpen } =
  await import(cryptoSpecifier);
const rust = JSON.parse(await readFile(argPath, "utf8"));

let failures = 0;
let checks = 0;

function eq(actual, expected, label) {
  checks += 1;
  if (actual !== expected) {
    failures += 1;
    console.error(`FAIL ${label}\n  rust: ${JSON.stringify(actual)}\n  ts:   ${JSON.stringify(expected)}`);
  }
}

function ok(condition, label) {
  checks += 1;
  if (!condition) {
    failures += 1;
    console.error(`FAIL ${label}`);
  }
}

/** `fetchImpl` over the emitted ciphertexts, keyed by the synthetic getUrl below. */
function fetchFor(chunks) {
  const bodies = new Map(chunks.map((chunk) => [urlFor(chunk), b64decode(chunk.ciphertextB64)]));
  return async (url) => {
    const body = bodies.get(url);
    if (body === undefined) return { ok: false, status: 404 };
    // `arrayBuffer()` must hand back exactly these bytes: a `.buffer` on a subarray would
    // silently widen to the whole backing store.
    return { ok: true, status: 200, arrayBuffer: async () => body.slice().buffer };
  };
}

const urlFor = (chunk) => `https://objects.test/${chunk.keyId}/${chunk.index}`;

/** The `ArchiveContentsResponse` shape `downloadAndDecrypt` expects. */
function contentsFor(wrapKeyIdFor) {
  return {
    archive: {
      id: "a-rust", sessionId: rust.sessionId, workspaceId: "W", ownerUserId: "U",
      vendor: "claude", status: "complete",
      currentKeyId: Math.max(...rust.chunks.map((chunk) => chunk.keyId)),
      chunkCount: rust.chunks.length, totalBytes: 0, createdAt: 0, updatedAt: 0,
      ownerRecoveryPublicKey: rust.owner.publicKeyB64, orgRecoveryPublicKey: null,
    },
    chunks: rust.chunks.map((chunk) => ({
      index: chunk.index,
      keyId: chunk.keyId,
      nonce: chunk.nonce,
      size: chunk.size,
      getUrl: urlFor(chunk),
    })),
    unwraps: rust.wraps.map((wrap) => ({
      kind: "grant",
      boxed: wrap.boxed,
      nonce: wrap.nonce,
      senderPublicKey: wrap.senderPublicKey,
      keyId: wrapKeyIdFor(wrap),
    })),
    urlTtlSeconds: 60,
  };
}

// ── 0. the artefact is worth checking ────────────────────────────────────────────────────────
// A single-epoch archive would pass every assertion below while proving nothing about epochs.
ok(rust.wraps.length >= 2, `the artefact spans ${rust.wraps.length} epochs (need >= 2)`);
ok(rust.chunks.length >= 2, `the artefact has ${rust.chunks.length} chunks (need >= 2)`);
ok(
  new Set(rust.chunks.map((chunk) => chunk.keyId)).size >= 2,
  "the chunks are spread across more than one epoch",
);
ok(
  new Set(rust.epochKeys.map((epoch) => epoch.sessionKeyB64)).size === rust.epochKeys.length,
  "each epoch used a distinct session key",
);

// ── 1. the TypeScript production reader reassembles the Rust-written archive ──────────────────
// Wrapped in a `try`: a mispaired archive makes `downloadAndDecrypt` *throw*, and an unhandled
// rejection would abort the run before the remaining checks (and before the report), which is
// how a single regression hides the rest of the picture.
{
  try {
    const bytes = await downloadAndDecrypt(
      contentsFor((wrap) => wrap.keyId),
      rust.owner.secretKeyB64,
      fetchFor(rust.chunks),
    );
    eq(
      new TextDecoder().decode(bytes),
      rust.expectedJsonl,
      "fork.ts reassembles the transcript from a Rust-written archive",
    );
  } catch (err) {
    checks += 1;
    failures += 1;
    console.error(`FAIL fork.ts could not read the Rust-written archive: ${err?.message ?? err}`);
  }
}

// ── 2. the invariant, checked from outside both implementations ───────────────────────────────
// The key that sealed a chunk must be the key wrapped at that chunk's keyId.
{
  const ownerCurveSecret = convertSecretKey(rust.owner.secretKeyB64);
  const byEpoch = new Map(rust.epochKeys.map((epoch) => [epoch.keyId, epoch.sessionKeyB64]));
  for (const wrap of rust.wraps) {
    const senderCurve = convertPublicKey(wrap.senderPublicKey);
    ok(senderCurve !== null, `epoch ${wrap.keyId} sender key converts`);
    const unwrapped = boxOpen({ ciphertext: wrap.boxed, nonce: wrap.nonce }, senderCurve, ownerCurveSecret);
    eq(unwrapped, byEpoch.get(wrap.keyId), `epoch ${wrap.keyId}'s wrap opens to the key that sealed it`);
  }
  for (const chunk of rust.chunks) {
    const key = byEpoch.get(chunk.keyId);
    const plaintextB64 = secretboxOpen(
      { nonce: chunk.nonce, ciphertext: chunk.ciphertextB64 },
      key,
    );
    ok(plaintextB64 !== null, `chunk ${chunk.keyId}:${chunk.index} opens under its epoch's key`);
    // The sealed plaintext is the base64 *text* of the delta, not the delta.
    ok(
      b64(b64decode(plaintextB64)) === plaintextB64,
      `chunk ${chunk.keyId}:${chunk.index} plaintext is base64 text`,
    );
    // …and no *other* epoch's key opens it, or "per-epoch" would be decoration.
    for (const [otherKeyId, otherKey] of byEpoch) {
      if (otherKeyId === chunk.keyId) continue;
      ok(
        secretboxOpen({ nonce: chunk.nonce, ciphertext: chunk.ciphertextB64 }, otherKey) === null,
        `chunk ${chunk.keyId}:${chunk.index} does not open under epoch ${otherKeyId}'s key`,
      );
    }
  }
  const reassembled = [...rust.chunks]
    .sort((a, b) => a.keyId - b.keyId || a.index - b.index)
    .map((chunk) => b64decode(secretboxOpen(
      { nonce: chunk.nonce, ciphertext: chunk.ciphertextB64 },
      byEpoch.get(chunk.keyId),
    )))
    .reduce((acc, part) => [...acc, ...part], []);
  eq(
    new TextDecoder().decode(new Uint8Array(reassembled)),
    rust.expectedJsonl,
    "@cadre/crypto alone reassembles the transcript",
  );
}

// ── 3. the negative control ───────────────────────────────────────────────────────────────────
// Advertise each wrap under a *different* epoch. If this still "restores", the check above was
// measuring nothing.
{
  const keyIds = rust.wraps.map((wrap) => wrap.keyId);
  const swapped = new Map(rust.wraps.map((wrap, index) => [wrap.keyId, keyIds[(index + 1) % keyIds.length]]));
  let threwOrDiffered = false;
  try {
    const bytes = await downloadAndDecrypt(
      contentsFor((wrap) => swapped.get(wrap.keyId)),
      rust.owner.secretKeyB64,
      fetchFor(rust.chunks),
    );
    threwOrDiffered = new TextDecoder().decode(bytes) !== rust.expectedJsonl;
  } catch {
    threwOrDiffered = true;
  }
  ok(threwOrDiffered, "mispairing the epochs makes the Rust-written archive unreadable");
}

// ── report ────────────────────────────────────────────────────────────────────────────────────
if (failures === 0) {
  console.log(`OK — ${checks} checks passed`);
  console.log(`     fork.ts: ${forkSpecifier}`);
} else {
  console.error(`${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
