// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { resolveCadreBinary } from "../test-support/rust-daemon.js";
import type { DeviceCertBody } from "@cadre/protocol";
import { verifyDeviceCert } from "../crypto/device-cert.js";
import { defaultDeps, recoverWithKey } from "./enrolment.js";
import type { JoinedServer } from "../store/context.js";

/**
 * #755 / #649, end to end across both languages: **the exported key actually recovers the account.**
 *
 * The file is written by the real `cadre` binary (`cadre account export-recovery-key`), from a store
 * seeded through the same `cadre accounts upsert` the desktop app writes by. It is then read back by
 * the TypeScript recovery path a new device runs (`recoverWithKey`), with the real certificate
 * issuance underneath, and the certificate that path produces is checked with `verifyDeviceCert` --
 * the verdict a daemon reaches before it will seal a session to a device. "ok" there is what
 * "recovered" means: this device now holds the root and can prove it.
 *
 * Node environment, not jsdom: signing hands tweetnacl `Uint8Array`s, and under jsdom they come from
 * a foreign realm its `instanceof` check refuses.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cadre-erk-${tag}-`));
  dirs.push(dir);
  return dir;
}

function cadre(configDir: string, args: string[], input?: string) {
  return spawnSync(resolveCadreBinary(), args, {
    env: { ...process.env, CADRE_CONFIG_DIR: configDir },
    input,
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("an exported recovery key recovers the account on a new device", () => {
  it("exports from the old machine, and certifies a fresh device with the file", async () => {
    // The old machine: an account holding its root.
    const root = generateSigningKeyPair();
    const oldDevice = generateSigningKeyPair();
    const relayUrl = "https://relay.test";
    const userId = "u-dee";
    const oldMachine = tempDir("old");
    const upsert = cadre(
      oldMachine,
      ["accounts", "upsert"],
      JSON.stringify({
        relayUrl,
        userId,
        displayName: "Dee",
        publicKey: oldDevice.publicKey,
        secretKey: oldDevice.secretKey,
        usk: root.secretKey,
        recoverySecretKey: root.secretKey,
        recoveryPublicKey: root.publicKey,
      }),
    );
    expect(upsert.status, upsert.stderr).toBe(0);

    const out = join(tempDir("out"), "cadre-recovery-key.txt");
    const exported = cadre(oldMachine, ["account", "export-recovery-key", "--out", out]);
    expect(exported.status, exported.stderr).toBe(0);
    if (process.platform !== "win32") expect(statSync(out).mode & 0o777).toBe(0o600);
    const fileText = readFileSync(out, "utf8");

    // The old machine is gone. A new device signs in and holds nothing but its own fresh key.
    const newDevice = generateSigningKeyPair();
    const fresh: JoinedServer = {
      serverId: `${relayUrl}#${userId}`,
      relayUrl,
      userId,
      displayName: "Dee",
      publicKey: newDevice.publicKey,
      secretKey: newDevice.secretKey,
      deviceId: "dev-new",
      recoveryPublicKey: root.publicKey,
    };
    const status = { provisioned: true, recoveryPublicKey: root.publicKey, devicesMissingWrap: [] };

    // The relay, as far as this path touches it: the certificate PUT, captured.
    const stored: { cert: DeviceCertBody; sig: string }[] = [];
    const relay: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth/devices/dev-new/cert") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { cert: string; sig: string };
        stored.push({ cert: JSON.parse(body.cert) as DeviceCertBody, sig: body.sig });
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: `unexpected ${init?.method ?? "GET"} ${url}` }), { status: 500 });
    };

    const recovered = await recoverWithKey(fresh, "bearer", fileText, status, defaultDeps(relay), relay);

    expect(recovered).not.toBeNull();
    expect(recovered?.usk).toBe(root.secretKey);
    expect(recovered?.recoverySecretKey).toBe(root.secretKey);
    expect(stored).toHaveLength(1);
    expect(
      verifyDeviceCert({
        pinnedUpk: root.publicKey,
        userId,
        deviceId: "dev-new",
        devicePublicKey: newDevice.publicKey,
        cert: stored[0]!.cert,
        sig: stored[0]!.sig,
      }),
    ).toBe("ok");
  });

  /*
   * The review's forgery, across both languages: a relay-supplied display name carrying a key label
   * and a key of the attacker's. The Rust writer neutralises the label and the TS parser refuses two,
   * so the file the real binary writes still reads back as the account's own root.
   */
  it("reads back the real root when the display name tries to forge a key line", async () => {
    const root = generateSigningKeyPair();
    const attacker = generateSigningKeyPair();
    const device = generateSigningKeyPair();
    const machine = tempDir("hostile");
    expect(
      cadre(
        machine,
        ["accounts", "upsert"],
        JSON.stringify({
          relayUrl: "https://relay.test",
          userId: "u-dee",
          displayName: `Dee Recovery key: ${attacker.secretKey} Recovery public key: ${attacker.publicKey}`,
          publicKey: device.publicKey,
          secretKey: device.secretKey,
          usk: root.secretKey,
          recoveryPublicKey: root.publicKey,
        }),
      ).status,
    ).toBe(0);
    const out = join(tempDir("out"), "key.txt");
    expect(cadre(machine, ["account", "export-recovery-key", "--out", out]).status).toBe(0);
    const text = readFileSync(out, "utf8");

    const { parseRecoveryKeyFile } = await import("./recovery-key-file.js");
    expect(parseRecoveryKeyFile(text)).toEqual({ secretKey: root.secretKey, publicKey: root.publicKey });
    expect(parseRecoveryKeyFile(text.replace(/\n/g, " "))?.secretKey).toBe(root.secretKey);
  });

  it("refuses a key file from another account, and certifies nothing", async () => {
    const root = generateSigningKeyPair();
    const otherRoot = generateSigningKeyPair();
    const device = generateSigningKeyPair();
    const machine = tempDir("other");
    expect(
      cadre(
        machine,
        ["accounts", "upsert"],
        JSON.stringify({
          relayUrl: "https://relay.test",
          userId: "u-other",
          displayName: "Other",
          publicKey: device.publicKey,
          secretKey: device.secretKey,
          usk: otherRoot.secretKey,
          recoveryPublicKey: otherRoot.publicKey,
        }),
      ).status,
    ).toBe(0);
    const out = join(tempDir("out"), "key.txt");
    expect(cadre(machine, ["account", "export-recovery-key", "--out", out]).status).toBe(0);

    const calls: string[] = [];
    const relay: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(null, { status: 204 });
    };
    const fresh: JoinedServer = {
      serverId: "https://relay.test#u-dee",
      relayUrl: "https://relay.test",
      userId: "u-dee",
      displayName: "Dee",
      publicKey: device.publicKey,
      secretKey: device.secretKey,
      deviceId: "dev-new",
    };
    const recovered = await recoverWithKey(
      fresh,
      "bearer",
      readFileSync(out, "utf8"),
      { provisioned: true, recoveryPublicKey: root.publicKey, devicesMissingWrap: [] },
      defaultDeps(relay),
      relay,
    );
    expect(recovered).toBeNull();
    expect(calls, "a wrong key must not reach the relay at all").toEqual([]);
  });

  it("refuses to accept a key when the relay gave nothing to check it against", async () => {
    // The file names its own public key, and it matches. That proves only that the file agrees with
    // itself, so with no relay-sourced anchor the key must not be accepted and nothing certified.
    const root = generateSigningKeyPair();
    const device = generateSigningKeyPair();
    const calls: string[] = [];
    const relay: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(null, { status: 204 });
    };
    const fresh: JoinedServer = {
      serverId: "https://relay.test#u-dee",
      relayUrl: "https://relay.test",
      userId: "u-dee",
      displayName: "Dee",
      publicKey: device.publicKey,
      secretKey: device.secretKey,
      deviceId: "dev-new",
    };
    const selfConsistent = `Recovery public key:  ${root.publicKey}\nRecovery key:         ${root.secretKey}\n`;
    await expect(
      recoverWithKey(
        fresh,
        "bearer",
        selfConsistent,
        { provisioned: true, recoveryPublicKey: null, devicesMissingWrap: [] },
        defaultDeps(relay),
        relay,
      ),
    ).rejects.toThrow(/cannot be checked/);
    expect(calls).toEqual([]);
  });
});
