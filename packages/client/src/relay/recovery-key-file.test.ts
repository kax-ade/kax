import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { parseRecoveryKeyFile, RECOVERY_KEY_LABEL } from "./recovery-key-file.js";

/**
 * The format's two authors have to agree, and only one of them is in this language: the Rust verb
 * writes the file (`crates/cadre-cli/src/verbs/recovery_key_verb.rs`), and this parser reads it.
 * The literal key line below is therefore written out here in the shape the Rust test asserts,
 * rather than generated, so a change on either side breaks one of the two suites.
 */
const KEY = generateSigningKeyPair();
const PUBLIC = generateSigningKeyPair();

function fileWith(key = KEY.secretKey, publicKey = PUBLIC.publicKey): string {
  return [
    "CADRE account recovery key",
    "==========================",
    "",
    "THIS FILE IS YOUR ACCOUNT.",
    "  Anyone who has it can sign in as you on a new device, approve new devices,",
    "",
    "Relay:                https://relay.test",
    "Account:              Dee",
    `Exported:             2026-09-25 12:00 UTC`,
    "",
    `Recovery public key:  ${publicKey}`,
    `${RECOVERY_KEY_LABEL}         ${key}`,
    "",
    "How to use it",
  ].join("\n");
}

describe("parseRecoveryKeyFile", () => {
  it("reads the key and the public key out of a whole exported file", () => {
    expect(parseRecoveryKeyFile(fileWith())).toEqual({
      secretKey: KEY.secretKey,
      publicKey: PUBLIC.publicKey,
    });
  });

  it("reads the key from a file whose line breaks a password manager ate", () => {
    const mangled = fileWith().replace(/\n/g, " ");
    expect(parseRecoveryKeyFile(mangled)?.secretKey).toBe(KEY.secretKey);
  });

  it("reads a bare key, which is what a password field holds", () => {
    expect(parseRecoveryKeyFile(`  ${KEY.secretKey}\n`)).toEqual({ secretKey: KEY.secretKey });
  });

  it("takes the public key line, not the key line, as the key", () => {
    // The regression this guards: a regex that matched "key:" would read the public key as the root.
    const parsed = parseRecoveryKeyFile(fileWith());
    expect(parsed?.secretKey).not.toBe(PUBLIC.publicKey);
    expect(parsed?.publicKey).not.toBe(KEY.secretKey);
  });

  it("answers null rather than guessing for anything that is not a key", () => {
    for (const input of [
      "",
      "   \n\t",
      "hunter2",
      "CADRE account recovery key\n\nno key line here\n",
      `Recovery key:  not-a-key`,
      // A truncated key line is null, not "the prefix that was there".
      `Recovery key:  ${KEY.secretKey.slice(0, 40)}`,
      // Prose that happens to contain base64 is not a key file.
      `here is my key I think? ${PUBLIC.publicKey} maybe`,
    ]) {
      expect(parseRecoveryKeyFile(input), JSON.stringify(input)).toBeNull();
    }
  });

  it("refuses a second key label rather than taking the first, wherever it sits", () => {
    // The forgery the review found: a relay-supplied display name above the real key line.
    const forged = generateSigningKeyPair().secretKey;
    const hostile = fileWith().replace("Account:              Dee", `Account:              Dee Recovery key: ${forged}`);
    expect(parseRecoveryKeyFile(hostile)).toBeNull();
    expect(parseRecoveryKeyFile(hostile.replace(/\n/g, " "))).toBeNull();
    expect(parseRecoveryKeyFile(fileWith().replace("Account:              Dee", `Account: RECOVERY KEY: ${forged}`))).toBeNull();
  });

  it("reads a lowercase label, and a key run straight on from the previous line", () => {
    expect(parseRecoveryKeyFile(`recovery key: ${KEY.secretKey}`)?.secretKey).toBe(KEY.secretKey);
    expect(parseRecoveryKeyFile(`Recovery public key: ${PUBLIC.publicKey}Recovery key: ${KEY.secretKey}`)?.secretKey).toBe(
      KEY.secretKey,
    );
  });

  it("reads the key from an exported file whose line breaks were deleted outright", () => {
    // `…==` then `How to use it` with nothing between: the key must stop at its padding.
    const glued = fileWith().replace(/\n/g, "");
    expect(parseRecoveryKeyFile(glued)?.secretKey).toBe(KEY.secretKey);
  });

  it("accepts a key line with no public key line, and still finds the key", () => {
    const parsed = parseRecoveryKeyFile(`Recovery key:  ${KEY.secretKey}\n`);
    expect(parsed).toEqual({ secretKey: KEY.secretKey });
  });
});
