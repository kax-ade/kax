/**
 * The TypeScript half of the bidirectional fence: makes `@cadre/crypto` the judge of what the
 * Rust port produces.
 *
 * `crates/cadre-crypto/tests/golden_vectors.rs` proves Rust can reproduce and read the frozen
 * vectors (TS → Rust). This script proves the other direction (Rust → TS):
 *
 *   1. `replay` — Rust's re-derivation of every deterministic golden value — must deep-equal the
 *      corresponding fields of `GOLDEN_VECTORS`, checked by the TypeScript rather than by Rust
 *      against a fixture Rust itself parsed.
 *   2. `fresh` — artefacts Rust sealed/signed/split with real OS randomness, present in no
 *      fixture — must be *consumable* by `@cadre/crypto`: signature verifies, boxes open,
 *      recovery wrap opens, Rust-generated Shamir shares combine, and a whole two-epoch archive
 *      written by Rust reads back to its expected JSONL.
 *
 * Why (2) matters even though (1) passes: a recorded corpus only exercises the *read* path of
 * whichever implementation is being tested. A write-path divergence that both sides would
 * reject — a nonce of the wrong length, a Shamir index byte on the wrong end, a base64url
 * encoder — is invisible to a replay-only check. Step 2 is where "Rust wrote it, TypeScript
 * read it" is actually established.
 *
 * ── Running it ───────────────────────────────────────────────────────────────────────────────
 *
 * Step 1, from `crates/`:
 *
 *   cargo run -p cadre-crypto --bin emit-vectors -- target/rust-vectors.json
 *
 * Step 2, from a checkout with `node_modules` installed:
 *
 *   CADRE_CRYPTO_ENTRY=file:///<repo>/packages/crypto/src/index.ts \
 *   CADRE_GOLDEN_VECTORS=file:///<repo>/packages/crypto/src/vectors/golden-vectors.ts \
 *     node_modules/.bin/tsx <worktree>/crates/cadre-crypto/vectors/verify-rust-vectors.mjs \
 *                           <worktree>/crates/target/rust-vectors.json
 *
 * This script imports `@cadre/crypto` **by relative path**, not by package name, so it does not
 * need to live inside `packages/` or be a workspace member — the Rust port must not be able to
 * edit its own oracle. The two environment overrides exist because the Rust workspace is often a
 * git worktree with no `node_modules` of its own:
 *
 *   CADRE_CRYPTO_ENTRY     file URL of @cadre/crypto's entry point. Default:
 *                          ../../../packages/crypto/src/index.ts (relative to this file), which
 *                          works when the worktree itself has been `pnpm install`ed.
 *   CADRE_GOLDEN_VECTORS   likewise for golden-vectors.ts.
 *
 * `tsx` is required only because the default entry is TypeScript *source*. Pointing
 * CADRE_CRYPTO_ENTRY at `packages/crypto/dist/index.js` lets plain `node` run it, but then a
 * stale build silently becomes the thing under test — prefer the source.
 *
 * Exit code 0 and an `OK — N checks passed` line is the only passing result; any FAIL line is a
 * format divergence between the two implementations, not a flaky test.
 */
import { readFile } from "node:fs/promises";

const argPath = process.argv[2];
if (!argPath) {
  console.error("usage: verify-rust-vectors.mjs <rust-vectors.json>");
  process.exit(2);
}

const here = new URL("./", import.meta.url);
const entrySpecifier = process.env.CADRE_CRYPTO_ENTRY
  ?? new URL("../../../packages/crypto/src/index.ts", here).href;
const vectorsSpecifier = process.env.CADRE_GOLDEN_VECTORS
  ?? new URL("../../../packages/crypto/src/vectors/golden-vectors.ts", here).href;

const crypto = await import(entrySpecifier);
const { GOLDEN_VECTORS: V } = await import(vectorsSpecifier);
const rust = JSON.parse(await readFile(argPath, "utf8"));

const {
  b64, b64decode, bytesToUtf8, utf8ToBytes,
  verifyDetached, convertPublicKey, convertSecretKey,
  secretboxOpen, boxSeal, boxOpen, openWithRecoveryCode, combineShares,
} = crypto;

let failures = 0;
let checks = 0;

/**
 * Canonical JSON: object keys sorted recursively.
 *
 * Needed because `serde_json` emits map keys in sorted order while the TypeScript fixture is in
 * declaration order. Comparing raw `JSON.stringify` output would report every object as a
 * mismatch — a false failure that would train a reader to ignore this script. Array order is
 * *not* normalised: it is meaningful everywhere here (share sets, epochs, chunks).
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** Deep structural equality, reported with a JSON diff rather than "not equal". */
function eq(actual, expected, label) {
  checks += 1;
  const a = JSON.stringify(canonical(actual));
  const b = JSON.stringify(canonical(expected));
  if (a !== b) {
    failures += 1;
    console.error(`FAIL ${label}\n  rust: ${a}\n  ts:   ${b}`);
  }
}

function ok(condition, label) {
  checks += 1;
  if (!condition) {
    failures += 1;
    console.error(`FAIL ${label}`);
  }
}

/** All k-sized subsets, by index. */
function combinations(items, k) {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [head, ...rest] = items;
  return [...combinations(rest, k - 1).map((tail) => [head, ...tail]), ...combinations(rest, k)];
}

// ── 0. provenance ─────────────────────────────────────────────────────────────────────────────
// A Rust artefact emitted against a different fixture revision is not evidence about this one.
eq(rust.meta.fixtureVersion, V.meta.fixtureVersion, "meta.fixtureVersion");
eq(rust.meta.fixtureRecordedAgainst, V.meta.recordedAgainst, "meta.recordedAgainst");

// ── 1. replay: TypeScript judges Rust's reproduction of the frozen values ─────────────────────
const R = rust.replay;

eq(R.base64, V.base64, "replay.base64");

eq(R.ed25519.publicKeyB64, V.ed25519.publicKeyB64, "replay.ed25519.publicKey");
eq(R.ed25519.secretKeyB64, V.ed25519.secretKeyB64, "replay.ed25519.secretKey (64-byte form)");
eq(R.ed25519.messageB64, V.ed25519.messageB64, "replay.ed25519.messageB64");
eq(R.ed25519.signatureB64, V.ed25519.signatureB64, "replay.ed25519.signature");
ok(
  verifyDetached(R.ed25519.messageB64, R.ed25519.signatureB64, R.ed25519.publicKeyB64),
  "TS verifies the signature Rust produced for the recorded seed",
);

eq(R.symmetricKey.keyB64, V.symmetricKey.keyB64, "replay.symmetricKey");

eq(R.convert.curvePublicKeyB64, V.convert.curvePublicKeyB64, "replay.convert.curvePublicKey");
eq(R.convert.curveSecretKeyB64, V.convert.curveSecretKeyB64, "replay.convert.curveSecretKey");
eq(
  R.convert.seedOnlyCurveSecretKeyB64,
  V.convert.seedOnlyCurveSecretKeyB64,
  "replay.convert.seedOnlyCurveSecretKey",
);
eq(R.convert.publicKeyCases, V.convert.publicKeyCases, "replay.convert.publicKeyCases (accept/reject boundary)");

eq(R.secretbox.nonceB64, V.secretbox.nonceB64, "replay.secretbox.nonce");
eq(R.secretbox.ciphertextB64, V.secretbox.ciphertextB64, "replay.secretbox.ciphertext");
eq(
  secretboxOpen({ nonce: R.secretbox.nonceB64, ciphertext: R.secretbox.ciphertextB64 }, V.secretbox.keyB64),
  V.secretbox.plaintextUtf8,
  "TS opens the secretbox Rust sealed with the recorded nonce",
);

for (const field of [
  "senderEdPublicKeyB64", "senderCurvePublicKeyB64", "senderCurveSecretKeyB64",
  "recipientEdPublicKeyB64", "recipientCurvePublicKeyB64", "recipientCurveSecretKeyB64",
  "nonceB64", "ciphertextB64",
]) {
  eq(R.box[field], V.box[field], `replay.box.${field}`);
}

eq(R.argon2id.keyB64, V.argon2id.keyB64, "replay.argon2id.key");

eq(R.recoveryCode.codeCases, V.recoveryCode.codeCases, "replay.recoveryCode.codeCases");
eq(R.recoveryCode.wrap.salt, V.recoveryCode.wrap.salt, "replay.recoveryCode.wrap.salt");
eq(R.recoveryCode.wrap.nonce, V.recoveryCode.wrap.nonce, "replay.recoveryCode.wrap.nonce");
eq(R.recoveryCode.wrap.ciphertext, V.recoveryCode.wrap.ciphertext, "replay.recoveryCode.wrap.ciphertext");

eq(R.archive.owner.publicKeyB64, V.archive.owner.publicKeyB64, "replay.archive.owner.publicKey");
eq(R.archive.owner.secretKeyB64, V.archive.owner.secretKeyB64, "replay.archive.owner.secretKey");
for (const [i, epoch] of R.archive.epochs.entries()) {
  const expected = V.archive.epochs[i];
  eq(epoch.keyId, expected.keyId, `replay.archive.epochs[${i}].keyId`);
  eq(epoch.wrap.senderPublicKey, expected.wrap.senderPublicKey, `replay.archive.epochs[${i}].wrap.senderPublicKey`);
  eq(epoch.wrap.nonce, expected.wrap.nonce, `replay.archive.epochs[${i}].wrap.nonce`);
  eq(epoch.wrap.boxed, expected.wrap.boxed, `replay.archive.epochs[${i}].wrap.boxed`);
  for (const [j, chunk] of epoch.chunks.entries()) {
    eq(chunk.nonce, expected.chunks[j].nonce, `replay.archive.epochs[${i}].chunks[${j}].nonce`);
    eq(chunk.ciphertext, expected.chunks[j].ciphertext, `replay.archive.epochs[${i}].chunks[${j}].ciphertext`);
  }
}
eq(R.archive.recoveryCodeWrap.salt, V.archive.recoveryCodeWrap.salt, "replay.archive.recoveryCodeWrap.salt");
eq(R.archive.recoveryCodeWrap.nonce, V.archive.recoveryCodeWrap.nonce, "replay.archive.recoveryCodeWrap.nonce");
eq(
  R.archive.recoveryCodeWrap.ciphertext,
  V.archive.recoveryCodeWrap.ciphertext,
  "replay.archive.recoveryCodeWrap.ciphertext",
);

// ── 2. fresh: TypeScript consumes what Rust wrote with real randomness ────────────────────────
const F = rust.fresh;

// Signatures.
ok(
  verifyDetached(F.identity.messageB64, F.identity.signatureB64, F.identity.publicKeyB64),
  "TS verifies a signature over a freshly-generated Rust identity",
);
eq(b64(utf8ToBytes(F.identity.messageUtf8)), F.identity.messageB64, "fresh message encodes consistently");
ok(b64decode(F.identity.secretKeyB64).length === 64, "fresh Rust secret key is the 64-byte tweetnacl form");
ok(b64decode(F.identity.publicKeyB64).length === 32, "fresh Rust public key is 32 bytes");

// Key conversion — TS derives the same curve keys from Rust's ed25519 keys.
eq(convertPublicKey(F.convert.edPublicKeyB64), F.convert.curvePublicKeyB64, "TS conversion agrees on the curve public key");
eq(convertSecretKey(F.convert.edSecretKeyB64), F.convert.curveSecretKeyB64, "TS conversion agrees on the curve secret key");

// secretbox.
eq(
  secretboxOpen({ nonce: F.secretbox.nonce, ciphertext: F.secretbox.ciphertext }, F.secretbox.keyB64),
  F.secretbox.plaintextUtf8,
  "TS opens a fresh Rust secretbox (nonce minted by Rust)",
);
ok(b64decode(F.secretbox.nonce).length === 24, "fresh Rust nonce is 24 bytes");
ok(
  b64decode(F.secretbox.ciphertext).length === utf8ToBytes(F.secretbox.plaintextUtf8).length + 16,
  "fresh Rust ciphertext carries exactly 16 bytes of overhead",
);

// box.
eq(
  boxOpen(
    { nonce: F.box.nonce, ciphertext: F.box.ciphertext },
    convertPublicKey(F.box.senderEdPublicKeyB64),
    convertSecretKey(F.box.recipientEdSecretKeyB64),
  ),
  F.box.messageB64,
  "TS opens a fresh Rust box",
);

// Recovery wrap — the Argon2id parameters and the wrap framing, both minted by Rust.
// `openWithRecoveryCode` is async (Argon2id runs in wasm); forgetting the await compares a
// Promise and "passes" nothing.
eq(
  await openWithRecoveryCode(
    { salt: F.recoveryWrap.salt, nonce: F.recoveryWrap.nonce, ciphertext: F.recoveryWrap.ciphertext },
    F.recoveryWrap.code,
  ),
  F.recoveryWrap.secretB64,
  "TS opens a fresh Rust recovery-code wrap",
);
ok(
  /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(F.recoveryWrap.code),
  `Rust-generated recovery code has the expected shape (got ${F.recoveryWrap.code})`,
);
ok(b64decode(F.recoveryWrap.salt).length === 16, "fresh Rust argon2 salt is 16 bytes");

// Shamir — the interchange direction the Rust tests cannot cover.
for (const set of [F.shamir.set2of3, F.shamir.set3of5]) {
  const label = `${set.threshold}-of-${set.total}`;
  ok(set.sharesB64.length === set.total, `Rust ${label} set has ${set.total} shares`);
  const indices = new Set();
  for (const share of set.sharesB64) {
    const bytes = b64decode(share);
    ok(bytes.length === b64decode(F.shamir.secretB64).length + 1, `Rust ${label} share is secret+1 bytes`);
    indices.add(bytes[bytes.length - 1]);
  }
  ok(indices.size === set.total, `Rust ${label} share indices are distinct`);
  ok(!indices.has(0), `Rust ${label} never issues x = 0`);
  const subsets = combinations(set.sharesB64, set.threshold);
  for (const subset of subsets) {
    eq(await combineShares(subset), F.shamir.secretB64, `TS combines a Rust ${label} threshold subset`);
  }
  // Below threshold must not reconstruct.
  for (const subset of combinations(set.sharesB64, set.threshold - 1)) {
    if (subset.length < 2) continue; // combineShares requires >= 2
    let recovered = null;
    try { recovered = await combineShares(subset); } catch { /* acceptable */ }
    ok(recovered !== F.shamir.secretB64, `TS does not reconstruct a Rust ${label} set below threshold`);
  }
}

// The whole archive: TS performs the read path over an archive Rust wrote.
{
  const ownerCurveSecret = convertSecretKey(F.archive.owner.secretKeyB64);
  const parts = [];
  for (const epoch of [...F.archive.epochs].sort((a, b) => a.keyId - b.keyId)) {
    const senderCurvePub = convertPublicKey(epoch.wrap.senderPublicKey);
    ok(senderCurvePub !== null, `epoch ${epoch.keyId} sender key converts`);
    const sessionKey = boxOpen(
      { nonce: epoch.wrap.nonce, ciphertext: epoch.wrap.boxed },
      senderCurvePub,
      ownerCurveSecret,
    );
    ok(sessionKey !== null, `TS unwraps the Rust-written epoch ${epoch.keyId} session key`);
    for (const chunk of [...epoch.chunks].sort((a, b) => a.index - b.index)) {
      const plaintextB64 = secretboxOpen({ nonce: chunk.nonce, ciphertext: chunk.ciphertext }, sessionKey);
      ok(plaintextB64 !== null, `TS opens Rust chunk ${epoch.keyId}/${chunk.index}`);
      parts.push(bytesToUtf8(b64decode(plaintextB64)));
    }
  }
  eq(parts.join(""), F.archive.expectedJsonl, "TS reassembles the transcript from a Rust-written archive");
}

// ── 3. differential probe of the conversion accept/reject boundary ────────────────────────────
// The fixture records seven cases; this compares ~140, including every canonical small-order
// encoding and the non-canonical `y ∈ {p-1, p, p+1}` region. This is the surface where the two
// implementations share no code (`ed2curve`'s `unpackneg` vs `curve25519-dalek`'s `decompress`)
// and where the inputs are attacker-supplied, so it is the one worth over-testing.
{
  const hexToBytes = (hex) => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  let accepted = 0;
  let rejected = 0;
  for (const probe of rust.convertProbe) {
    const tsOutput = convertPublicKey(b64(hexToBytes(probe.inputHex)));
    eq(probe.outputB64, tsOutput, `convertPublicKey boundary for ${probe.inputHex}`);
    if (tsOutput === null) rejected += 1; else accepted += 1;
  }
  // Guard against a probe set that has degenerated into all-accept or all-reject, which would
  // agree trivially and prove nothing about the boundary.
  ok(accepted > 10, `probe set exercises acceptance (${accepted} accepted)`);
  ok(rejected > 10, `probe set exercises rejection (${rejected} rejected)`);
  console.log(`     convertPublicKey probe: ${accepted} accepted, ${rejected} rejected, all agreed`);
}

// ── 4. differential probe of boxSeal's recipient-key boundary (issue #144 C7) ─────────────────
// The low-order guard now lives inside the sealing primitive in both implementations, so the two
// must refuse the same recipient keys *and accept the same ones*. The second half matters as much
// as the first: a guard that over-rejects on one side only produces grants one implementation can
// create and the other cannot, which is the bidirectional-fence break the #100 review warned about.
{
  const hexToBytes = (hex) => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  let sealed = 0;
  let refused = 0;
  for (const probe of rust.boxSealProbe) {
    const key = b64(hexToBytes(probe.recipientKeyHex));
    let tsRefused = false;
    try {
      boxSeal(V.box.messageB64, key, V.box.senderCurveSecretKeyB64);
    } catch {
      tsRefused = true;
    }
    eq(probe.refused, tsRefused, `boxSeal recipient boundary for ${probe.recipientKeyHex}`);
    if (tsRefused) refused += 1; else sealed += 1;
  }
  ok(sealed > 10, `probe set exercises sealing (${sealed} sealed)`);
  ok(refused >= 7, `probe set exercises refusal (${refused} refused)`);
  console.log(`     boxSeal probe: ${sealed} sealed, ${refused} refused, all agreed`);
}

// ── report ────────────────────────────────────────────────────────────────────────────────────
if (failures === 0) {
  console.log(`OK — ${checks} checks passed`);
  console.log(`     entry: ${entrySpecifier}`);
} else {
  console.error(`${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
