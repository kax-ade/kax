/**
 * Everything that happens *after* a relay hands this client a bearer token.
 *
 * # Why this is a module
 *
 * It used to be the middle of `LoginPanel`, wrapped around a device flow. The sign-in redesign
 * replaces the device flow with a password form, which means rewriting the code on both sides
 * of this chain -- and the crypto identity is entirely independent of how the token was
 * obtained. Register the device key, provision recovery or recover it, fill in missing wraps:
 * none of that cares whether the token came from `/auth/device/poll` or `/auth/login`.
 *
 * Pulling it out is the mitigation for the one failure that this whole change could plausibly
 * cause. A sign-in that skips a step here still works -- a token is issued, sessions open, the
 * app looks correct -- and the damage is only discovered when someone loses their last device
 * and finds there is no recovery material. That is not a bug a screenshot catches, so it is
 * fenced by tests instead (enrolment.test.ts), and this file is a **move** rather than a
 * rewrite so that the move can be reviewed as one.
 *
 * # Dependencies are injected
 *
 * Not for purity: the chain is four network calls and two crypto operations, and a test that
 * had to stand up all six would be a test nobody writes. `EnrolmentDeps` defaults to the real
 * implementations, so callers pass nothing.
 */

import type { DeviceKind, RecoveryStatusResponse } from "@cadre/protocol";
import { openRootWithPassword, sealRootWithPassword, signingKeyMatchesPublicKey, type RecoveryCodeWrap } from "@cadre/crypto";
import { relayAuthenticate, withKeyBindingProof } from "@cadre/transport/client";
import { issueDeviceCert } from "../crypto/device-cert.js";
import {
  buildProvisioning as realBuildProvisioning,
  openUskFromDeviceWrap,
  recoverUskFromCode,
  sealUskForDevice as realSealUskForDevice,
} from "../crypto/recovery.js";
import {
  getRecoveryCodeWrap,
  getRecoveryStatus as realGetRecoveryStatus,
  getRecoveryWrap,
  getRootWrap,
  postRecoveryWrap as realPostRecoveryWrap,
  provisionRecovery as realProvisionRecovery,
  putDeviceCert,
  putRootWrap,
} from "./recovery.js";
import { deriveServerId, type JoinedServer } from "../store/context.js";
import { parseRecoveryKeyFile } from "./recovery-key-file.js";
import { t } from "../i18n/index.js";

interface DeviceInfoResponse {
  deviceId: string;
  publicKey: string;
  revokedAt?: string | null;
}

/** The seams. Each is the real function in production; the tests replace them wholesale. */
export interface EnrolmentDeps {
  /**
   * Fetch this account's password wrap and open it, answering the unlocked membership or null.
   *
   * A single seam rather than a fetch plus a crypto call, because the two are one decision -- "can
   * this password reach the root" -- and a test that stubbed them separately could describe a
   * state the pair cannot be in (a wrap that opens but was never fetched).
   */
  unlockWithPassword: (
    server: JoinedServer,
    password: string,
    fetchImpl: typeof fetch,
  ) => Promise<JoinedServer | null>;
  /** Seal the root under the account password and store it, adopting normal tier. */
  adoptPasswordWrap: (
    server: JoinedServer,
    password: string,
    fetchImpl: typeof fetch,
  ) => Promise<void>;
  /**
   * Sign this device's key with the account root and store the certificate.
   *
   * Only reachable once the membership holds the root, which is what makes the certificate mean
   * anything: a device that cannot open the account cannot assert whose it is.
   */
  certifySelf: (server: JoinedServer, token: string, fetchImpl: typeof fetch) => Promise<void>;
  /**
   * Sign **another** device's key with the account root, which is the approver's half of the
   * handshake. Separate from `certifySelf` because the device being certified is not the one
   * signing the request, so the relay's gate is ownership rather than identity.
   */
  certifyDevice: (
    server: JoinedServer,
    device: { deviceId: string; publicKey: string },
    fetchImpl: typeof fetch,
  ) => Promise<void>;
  /**
   * Fetch this device's own wrap of the account root and open it, or null when there is none.
   *
   * The half of enrolment that was dead code until slice 4: the relay served
   * `GET /auth/recovery/wrap/{deviceId}` and nothing ever asked. Safe to consume now *because*
   * `fulfilMissingWraps` is gone -- a wrap that exists can only mean a person approved this device.
   */
  claimApproval: (
    server: JoinedServer,
    fetchImpl: typeof fetch,
  ) => Promise<JoinedServer | null>;
  /**
   * Registers the device key, with proof that this device holds it (#871): the relay refuses a key
   * bound without one when it requires proof, and every relay checks a proof that is sent.
   */
  registerDevice: (
    relayUrl: string, token: string, keys: { publicKey: string; secretKey: string }, fetchImpl: typeof fetch,
    kind?: DeviceKind,
  ) => Promise<DeviceInfoResponse>;
  fetchDevices: (relayUrl: string, token: string, fetchImpl: typeof fetch) => Promise<DeviceInfoResponse[]>;
  getRecoveryStatus: typeof realGetRecoveryStatus;
  buildProvisioning: typeof realBuildProvisioning;
  provisionRecovery: typeof realProvisionRecovery;
  sealUskForDevice: typeof realSealUskForDevice;
  postRecoveryWrap: typeof realPostRecoveryWrap;
}

/**
 * The `DeviceKind` a GUI target registers as. Read from the runtime platform, not from the
 * `CADRE_TARGET` define: the phone entry is built in every mode and picks its platform itself, so
 * the define does not say whether this page is a desktop window, a browser tab or the phone app.
 */
export function deviceKindFor(platformKind: string): DeviceKind {
  if (platformKind === "web") return "web";
  if (platformKind === "capacitor") return "mobile";
  return "desktop";
}

export interface EnrolmentInput {
  relayUrl: string;
  /** What this device registers as; `"desktop"` when absent. See {@link deviceKindFor}. */
  deviceKind?: DeviceKind;
  token: string;
  userId: string;
  displayName: string;
  keys: { publicKey: string; secretKey: string };
  refreshToken?: string;
  /** Key material this client already holds for the server, if it is signing in again. */
  existing?: { usk?: string; recoverySecretKey?: string };
  /**
   * The password this sign-in authenticated with, when there was one.
   *
   * Held only for the length of this call and never persisted: it is a *passphrase*, not a key, and
   * the wrap it opens is what gets stored. Absent for any route that did not collect one -- a
   * refresh-token re-auth, or the device flow -- and every use of it below is guarded, so those
   * routes behave exactly as before.
   */
  password?: string;
}

/**
 * Where the chain stopped, and what the UI owes the user as a result.
 *
 * Three outcomes because each needs a different screen: a code to type in, nothing at all, or --
 * only when the password could not be made to unlock the root -- a code to write down.
 */
export type Enrolment =
  | { kind: "complete"; server: JoinedServer }
  /** Only when the root could not be sealed to the password: see `enrolDevice`. */
  | { kind: "show-recovery-code"; server: JoinedServer; recoveryCode: string }
  | { kind: "needs-recovery-code"; server: JoinedServer; token: string; status: RecoveryStatusResponse };

async function readError(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return body.error ?? fallback;
}

export function defaultDeps(fetchImpl: typeof fetch = fetch): EnrolmentDeps {
  return {
    registerDevice: async (relayUrl, token, keys, fetchImpl, kind = "desktop") => {
      // #995 §2: the proof is over the `device-register` transcript, with one bare-nonce retry for
      // a relay that predates it.
      const res = await withKeyBindingProof(relayUrl, keys, "device-register", fetchImpl, (proof) => fetchImpl(`${relayUrl}/auth/devices`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        // The name doubles as the label `DeviceApprovals` shows (`name || kind`), so it says what
        // kind of device this is rather than staying "desktop" for a browser tab or a phone.
        body: JSON.stringify({ publicKey: keys.publicKey, kind, name: kind, proof }),
      }));
      // Translated inside the call, never at module scope: this is the sentence the sign-in dialog
      // shows when the relay sends no `error` field of its own.
      if (!res.ok) {
        throw new Error(await readError(res, t("connection.enrolment.deviceRegistrationFailed", { status: res.status })));
      }
      return (await res.json()) as DeviceInfoResponse;
    },
    fetchDevices: async (relayUrl, token) => {
      const res = await fetchImpl(`${relayUrl}/auth/devices`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(await readError(res, t("connection.enrolment.fetchDevicesFailed", { status: res.status })));
      return (await res.json()) as DeviceInfoResponse[];
    },
    getRecoveryStatus: realGetRecoveryStatus,
    buildProvisioning: realBuildProvisioning,
    provisionRecovery: realProvisionRecovery,
    sealUskForDevice: realSealUskForDevice,
    postRecoveryWrap: realPostRecoveryWrap,
    unlockWithPassword: async (server, password, fetch) => {
      const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
      const stored = await getRootWrap(server.relayUrl, identity, "password", fetch);
      if (stored === null) return null;

      let parsed: RecoveryCodeWrap;
      try {
        parsed = JSON.parse(stored.wrap) as RecoveryCodeWrap;
      } catch {
        // A wrap this client cannot parse is a wrap it cannot use, and the fall-through is the
        // recovery-code prompt -- which is the right destination for "the stored material is not
        // something I understand" as much as for "the password does not open it".
        return null;
      }
      const usk = await openRootWithPassword(parsed, password);
      if (usk === null) return null;

      /*
       * The wrap opened -- that is not the same as it holding *this account's* root.
       *
       * Raised in review, and the failure it prevents is a bad one: a stale or wrongly-produced
       * wrap can open to some other perfectly valid root, and this client would then accept it,
       * seal it to every other device through `fulfilMissingWraps`, and potentially store it as
       * the account's password wrap. The result is an account whose wraps all agree with each
       * other and open none of its archives.
       *
       * `signingKeyMatchesPublicKey` against the relay's immutable `recoveryPublicKey` is the only
       * thing on hand that can tell a right root from a wrong one, and `rotateRecoveryCode` and
       * the tier switches already make the same check before they seal.
       */
      if (!signingKeyMatchesPublicKey(usk, stored.recoveryPublicKey)) return null;

      return {
        ...server,
        usk,
        // The root *is* the recovery secret key -- see `buildProvisioning`, where `usk` is
        // assigned from `recoverySecretKey`. Both fields are set because the rest of the client
        // reads whichever one is nearest.
        recoverySecretKey: usk,
        recoveryPublicKey: stored.recoveryPublicKey,
      };
    },
    adoptPasswordWrap: async (server, password, fetch) => {
      if (!server.usk) throw new Error("cannot seal a password wrap without the root key");
      const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
      const wrap = await sealRootWithPassword(server.usk, password);
      await putRootWrap(server.relayUrl, identity, "password", JSON.stringify(wrap), fetch);
    },
    certifyDevice: async (server, device, fetch) => {
      const usk = server.usk ?? server.recoverySecretKey;
      if (!usk || server.recoveryPublicKey === undefined) {
        throw new Error("cannot certify a device without the account key");
      }
      const { cert, sig } = issueDeviceCert(usk, {
        userId: server.userId,
        deviceId: device.deviceId,
        devicePublicKey: device.publicKey,
        upk: server.recoveryPublicKey,
        issuedAt: new Date().toISOString(),
      });
      // A bearer token rather than the challenge handshake: the device being certified is not the
      // one signing, so the relay's gate is "that device belongs to this token's user".
      const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
      const bearer = await relayAuthenticate(server.relayUrl, identity.publicKey, identity.secretKey, fetch);
      await putDeviceCert(server.relayUrl, bearer, device.deviceId, JSON.stringify(cert), sig, fetch);
    },
    claimApproval: async (server, fetch) => {
      if (server.deviceId === undefined) return null;
      const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
      const wrap = await getRecoveryWrap(server.relayUrl, identity, server.deviceId, fetch);
      if (wrap === null) return null;

      const usk = openUskFromDeviceWrap(wrap, server.secretKey);
      if (usk === null) return null;
      /*
       * The wrap opened -- which is not the same as it holding *this account's* root, for the
       * reason `unlockWithPassword` makes the same check: a wrap sealed under a stale or unrelated
       * root still opens, and accepting it would give this machine a key that opens none of the
       * account's archives while every local check reports success.
       *
       * Checked against the membership's own `recoveryPublicKey` **in preference to the one the
       * wrap response carries**. Raised in review, and the difference matters: both values come
       * over the wire, but they come from *different answers*, and the caller has already committed
       * to the one from `GET /auth/recovery/status` -- `dropAStaleInheritedRoot` compared against
       * it, `certifySelf` will put it in the certificate, and the daemon's pin is checked against
       * it. Verifying only against the wrap's own field asks the relay whether it agrees with
       * itself, and a hostile one can answer yes by sending a matching attacker root and USK. The
       * wrap's field is used only when the caller has none, which is the pre-status path.
       */
      const expected = server.recoveryPublicKey ?? wrap.recoveryPublicKey;
      if (!signingKeyMatchesPublicKey(usk, expected)) return null;

      return {
        ...server,
        usk,
        recoverySecretKey: usk,
        // `expected`, not the wrap's field: whichever value this root was just checked against is
        // the one to record, or the check above and what gets stored could disagree.
        recoveryPublicKey: expected,
      };
    },
    certifySelf: async (server, token, fetch) => {
      const usk = server.usk ?? server.recoverySecretKey;
      if (!usk || server.deviceId === undefined || server.recoveryPublicKey === undefined) return;
      const { cert, sig } = issueDeviceCert(usk, {
        userId: server.userId,
        deviceId: server.deviceId,
        devicePublicKey: server.publicKey,
        // The root this device believes it is signing under. A daemon compares it against its own
        // pin, so a certificate from a superseded generation is visible as that rather than as an
        // unexplained signature failure.
        upk: server.recoveryPublicKey,
        issuedAt: new Date().toISOString(),
      });
      await putDeviceCert(server.relayUrl, token, server.deviceId, JSON.stringify(cert), sig, fetch);
    },
  };
}

/**
 * Seal the account root to **one** device, after a human has approved that device.
 *
 * # This replaces `fulfilMissingWraps`, and the difference is the whole of slice 4
 *
 * That function sealed the root to *every* live device the relay listed as missing a wrap, on every
 * sign-in by a root holder, with no consent anywhere. It read as fleet hygiene and was an
 * **auto-escrow**: a relay that inserted a device row of its own would be handed the account's root
 * the next time the real user signed in. Nothing in the protocol contradicted it, and it was
 * harmless only by accident -- the *consuming* half of the flow was dead code, so the wraps it
 * wrote were never opened by anything.
 *
 * Wiring that consuming half without removing this would have turned an inert bug into a live one.
 * So the two changes are the same change: the wrap is now written for one device, named by a person
 * who compared its code, and reading a wrap is safe *because* one existing can only mean that
 * happened.
 *
 * # Why `sealUskForDevice`'s shape is unchanged
 *
 * The crypto was never the problem -- the authorisation was. This takes the same seam, for one
 * device, and the caller is a button rather than a sign-in.
 */
export async function approveDevice(
  server: JoinedServer,
  device: { deviceId: string; publicKey: string },
  deps: EnrolmentDeps,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  /*
   * `usk ?? recoverySecretKey` is the whole test, and requiring *both* was a defect.
   *
   * Raised in review. The two fields hold the same value -- `buildProvisioning` assigns `usk` from
   * `recoverySecretKey` -- and every other reader in this codebase takes the first that is present,
   * including the `AccountSettings` arm that decides whether to render this button. So a membership
   * carrying only `usk` was offered an Approve button that threw "does not hold the account key"
   * before sealing anything: a root holder stranded by a check about which field its root sat in.
   */
  const usk = server.usk ?? server.recoverySecretKey;
  if (!usk || !server.recoveryPublicKey) {
    throw new Error("this device does not hold the account key, so it cannot approve another");
  }
  /*
   * The root has to be *this account's* before it is sealed to anybody, for the reason
   * `dropAStaleInheritedRoot` gives: a stale root still produces a wrap the recipient can open,
   * so the approval would look successful and hand the new machine a key that opens none of the
   * account's archives.
   */
  if (!signingKeyMatchesPublicKey(usk, server.recoveryPublicKey)) {
    throw new Error("the key on this device is not this account's, so approving would seal the wrong one");
  }

  const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
  // `usk` twice: the second argument is the *sender's* secret key for the sealed box, and the sender
  // is the root keypair whose public half is the fifth argument. Reading it from
  // `recoverySecretKey` would be the same value when both are set and undefined when only one is.
  const wrap = deps.sealUskForDevice(
    usk,
    usk,
    device.deviceId,
    device.publicKey,
    server.recoveryPublicKey,
  );
  await deps.postRecoveryWrap(server.relayUrl, identity, wrap, fetchImpl);
  /*
   * And a certificate, so the daemon's audit can tell an approved device from one the relay merely
   * listed. Issued *after* the wrap: a certificate without a wrap is a device that looks admitted
   * and cannot decrypt, which is the more confusing of the two half-states to debug.
   */
  await deps.certifyDevice(server, device, fetchImpl);
}

/** What a sign-in says when the relay would have it replace a root this device already holds. */
export const ROOT_ALREADY_HELD =
  "This server reports that your account has no recovery key yet, but this device already holds one " +
  "for it. CADRE will not replace it with a new key, because anything sealed to the existing key " +
  "would become unreadable. Export your recovery key from Account settings before changing anything, " +
  "and ask the server's operator why its recovery record is missing.";

export async function enrolDevice(
  input: EnrolmentInput,
  deps: EnrolmentDeps = defaultDeps(),
  fetchImpl: typeof fetch = fetch,
): Promise<Enrolment> {
  const device = await deps.registerDevice(input.relayUrl, input.token, input.keys, fetchImpl, input.deviceKind);
  if (!device.deviceId) throw new Error("device registration did not return a device id");

  const server: JoinedServer = {
    // Derived from relay + user, so enrolling this device again produces the *same* membership rather
    // than a second row for one identity - `addServer` dedupes on that pair too, and both
    // have to agree or a re-enrolment would orphan that server's pins.
    serverId: deriveServerId({ relayUrl: input.relayUrl, userId: input.userId }),
    relayUrl: input.relayUrl,
    userId: input.userId,
    publicKey: input.keys.publicKey,
    secretKey: input.keys.secretKey,
    deviceId: device.deviceId,
    displayName: input.displayName || input.userId,
    refreshToken: input.refreshToken,
    usk: input.existing?.usk,
    recoverySecretKey: input.existing?.recoverySecretKey,
  };

  const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
  const status = await deps.getRecoveryStatus(input.relayUrl, identity, fetchImpl);

  if (!status.provisioned) {
    /*
     * A relay that reports "no recovery yet" to a device that already holds this account's root is
     * not describing a first join. Minting here would replace the local root with a new one, and
     * every archive sealed to the old root would stop opening once the old copy is gone (#882). The
     * relay's answer is not proof the old root is worthless, so this refuses rather than choosing.
     */
    if (server.usk || server.recoverySecretKey) throw new Error(ROOT_ALREADY_HELD);
    /*
     * First join of this server anywhere. The root is still minted and provisioned -- device
     * certificates and archive wraps verify against it -- but the recovery code is **not shown**
     * (#980). Every workspace is trusted, so a device that loses the root still reads live sessions
     * through relay-held keys, and the root is sealed to the account password right here so the
     * next machine unlocks with the password alone. A user who wants a code can still make one in
     * Account settings (Regenerate recovery code), which re-wraps this same root.
     */
    const material = await deps.buildProvisioning({
      deviceId: server.deviceId ?? "",
      devicePublicKey: server.publicKey,
      deviceSecretKey: server.secretKey,
    });
    await deps.provisionRecovery(
      input.relayUrl,
      identity,
      {
        recoveryPublicKey: material.recoveryPublicKey,
        recoveryCodeWrap: material.recoveryCodeWrap,
        deviceWraps: [material.deviceWrap],
      },
      fetchImpl,
    );
    const provisioned: JoinedServer = {
      ...server,
      usk: material.usk,
      recoverySecretKey: material.recoverySecretKey,
      recoveryPublicKey: material.recoveryPublicKey,
    };
    /*
     * The code is skipped **only** once the password wrap is stored. Without it this device would
     * be the root's sole holder, and losing it would leave no way back: the code is the only other
     * copy, and it exists in memory once. So a missing password, or a relay that refused the wrap,
     * falls back to showing the code (Codex review of #980 PR 3).
     */
    let wrapped = false;
    if (input.password) {
      try {
        await deps.adoptPasswordWrap(provisioned, input.password, fetchImpl);
        wrapped = true;
      } catch {
        wrapped = false;
      }
    }
    await certify(provisioned, input.token, deps, fetchImpl);
    if (!wrapped) {
      return { kind: "show-recovery-code", recoveryCode: material.recoveryCode, server: provisioned };
    }
    return { kind: "complete", server: provisioned };
  }

  const withPublicKey: JoinedServer = dropAStaleInheritedRoot(
    status.recoveryPublicKey ? { ...server, recoveryPublicKey: status.recoveryPublicKey } : server,
    status.recoveryPublicKey,
  );

  /*
   * Normal tier: the password this sign-in just used can open the root, so a second machine
   * completes with no recovery code and no other device involved.
   *
   * **This is the fix for the reported defect.** Before root wraps, a machine reaching this point
   * without local key material fell straight through to `needs-recovery-code` below, and a person
   * who dismissed that prompt owned a permanent half-identity: able to drive sessions (key grants
   * are sealed per *device*, independent of the root) and unable to open archives, unable to heal
   * any other device, unable to act as a recovery source. Three such devices existed on one real
   * account, of which only the oldest held the root.
   *
   * Attempted before the `existing` branch is consulted? No -- deliberately after, because a
   * machine that already holds the root needs no network round trip and no argon2 pass to prove
   * it. This runs only when there is nothing local to use.
   */
  if (!withPublicKey.usk && input.password) {
    const unlocked = await deps.unlockWithPassword(withPublicKey, input.password, fetchImpl);
    if (unlocked) {
      await certify(unlocked, input.token, deps, fetchImpl);
      return { kind: "complete", server: unlocked };
    }
    /*
     * Fall through rather than fail. A null here is not proof the password is wrong -- the
     * password authenticated moments ago -- so the likely causes are a *stale* wrap (sealed under
     * a previous password, the ordinary state after an email reset) or no password wrap at all.
     * Both are answered by the recovery-code prompt below, and a device that then recovers by
     * code re-seals the wrap on the way through.
     */
  }

  if (withPublicKey.usk && withPublicKey.recoverySecretKey) {
    await adoptNormalTier(withPublicKey, input.password, status, deps, fetchImpl);
    await certify(withPublicKey, input.token, deps, fetchImpl);
    return { kind: "complete", server: withPublicKey };
  }

  /*
   * An approval already waiting for this device -- and this is the half of enrolment that was dead
   * code until now.
   *
   * The relay has served `GET /auth/recovery/wrap/{deviceId}` all along and nothing ever asked, so
   * `openUskFromDeviceWrap` had no production caller and a device that had been approved still
   * demanded a recovery code. That is the reported defect in its second form.
   *
   * **Safe to consume only because `fulfilMissingWraps` is gone.** While that existed, a wrap could
   * appear for any device the relay listed, with no human involved -- so reading one would have
   * meant trusting the relay's device table with the account root. Now a wrap exists only if
   * somebody pressed approve after comparing this device's code, which is what makes its presence
   * an authorisation rather than an accident.
   */
  const approved = await deps.claimApproval(withPublicKey, fetchImpl);
  if (approved) {
    await certify(approved, input.token, deps, fetchImpl);
    return { kind: "complete", server: approved };
  }

  // Provisioned, this machine holds nothing, and nobody has approved it. It must not mint new
  // material -- that would orphan every other device's wrap -- so the way through is the user's
  // code, or an approval from a machine that already has the key.
  return { kind: "needs-recovery-code", server: withPublicKey, token: input.token, status };
}

/**
 * Unlock recovery on this device with an **exported key file** rather than a recovery code.
 *
 * # Why this exists as well as the code (#649, #755)
 *
 * The code is a wrap of this same key, held by the relay, and it is the only formal way back into an
 * account whose devices are gone. The key file is the other half of `cadre accounts
 * export-recovery-key`: it is what a user holds *without* the relay, which matters when the account
 * is gone from the relay's side or the relay is unreachable, and it is the replacement #649 requires
 * before the plaintext `accounts.bak-*` copies on disk may be pruned. The file a user actually has
 * is a password-manager entry, so this takes text and parses it (`parseRecoveryKeyFile`).
 *
 * # The check that matters
 *
 * A key that opens nothing looks exactly like a key that works, so this verifies it against
 * `status.recoveryPublicKey` — the relay's own answer, the same anchor `dropAStaleInheritedRoot`,
 * `unlockWithPassword` and `claimApproval` each check against. Never against the file's own recorded
 * public key, which only proves the file agrees with itself. A wrong key is reported as the ordinary
 * human mistake it is (`null`), not as an error; no anchor at all is an error, because then nothing
 * can be checked and accepting the key anyway would certify this device under whatever root it is.
 *
 * # No device wrap is sealed here
 *
 * Deliberately. `recoverWithCode` re-wraps the root so the next device can be let in without the
 * code, but that write goes to the *relay*, and the whole point of this route is the user who has
 * the key and nothing else. The password wrap is adopted on the next sign-in by the ordinary path
 * (`adoptNormalTier`), which needs the password this call does not have. So this machine ends up
 * certified and holding the root, which is exactly what the code route leaves behind too.
 */
export async function recoverWithKey(
  server: JoinedServer,
  token: string,
  fileText: string,
  status: RecoveryStatusResponse | undefined,
  deps: EnrolmentDeps = defaultDeps(),
  fetchImpl: typeof fetch = fetch,
): Promise<JoinedServer | null> {
  const parsed = parseRecoveryKeyFile(fileText);
  if (parsed === null) return null;

  /*
   * Only a relay-sourced anchor counts. The file's own `Recovery public key:` line is *not* one: a
   * key checked against a public key written beside it proves only that the file agrees with itself,
   * and a wrong or tampered file does that just as well. When a status was passed it is the *only*
   * anchor -- a `null` there is the relay saying it has none, and falling back to a locally held
   * value would be checking against whatever this machine last believed. Without a status,
   * `server.recoveryPublicKey` is what `enrolDevice` copied from one.
   */
  const expected = status !== undefined ? status.recoveryPublicKey : (server.recoveryPublicKey ?? null);
  if (expected === null) {
    throw new Error("the server did not report this account's recovery key, so the file cannot be checked");
  }
  if (!signingKeyMatchesPublicKey(parsed.secretKey, expected)) return null;

  const unlocked: JoinedServer = {
    ...server,
    usk: parsed.secretKey,
    recoverySecretKey: parsed.secretKey,
    // What the key was checked against, so the check above and what gets stored cannot disagree.
    recoveryPublicKey: expected,
  };
  await certify(unlocked, token, deps, fetchImpl);
  return unlocked;
}

/**
 * Discard a carried-over root that is not this account's, before anything is sealed with it.
 *
 * # Why a carried root can be the wrong one
 *
 * `existing` comes from what this machine already had on disk, and two things can make it stale.
 * The account's root can have been reset, leaving every local membership holding the previous
 * generation; and the cross-URL inheritance in `findExistingIdentity` matches on `userId` plus the
 * *locally recorded* recovery key, which is a comparison between two local rows rather than against
 * the relay's current answer.
 *
 * Raised in review, and the consequence is not a failed sign-in -- it is a successful one that
 * spreads the wrong key. `fulfilMissingWraps` would seal the stale root to every other device, and
 * `adoptNormalTier` could store it as the account's password wrap; the account then holds wraps
 * that agree with each other and open none of its archives.
 *
 * `status.recoveryPublicKey` is the account's real root, straight from the relay, so it is the one
 * thing on hand that can tell a right root from a wrong one -- the same check
 * `rotateRecoveryCode`, the tier switches and `unlockWithPassword` each make before they seal.
 *
 * Dropping rather than failing: without a local root this becomes an ordinary "this device holds
 * nothing" enrolment, which is exactly what it is, and the recovery-code prompt or the password
 * wrap resolves it. An account with no root at all (`recoveryPublicKey` null) keeps whatever it
 * carried, because there is nothing to check against and the un-provisioned branch does not seal.
 */
function dropAStaleInheritedRoot(server: JoinedServer, accountRoot: string | null): JoinedServer {
  const held = server.usk ?? server.recoverySecretKey;
  if (held === undefined || accountRoot === null) return server;
  if (signingKeyMatchesPublicKey(held, accountRoot)) return server;
  return { ...server, usk: undefined, recoverySecretKey: undefined };
}

/**
 * Certify this device with the account root, when the membership ended up holding one.
 *
 * Called at every exit that has the root -- first provisioning, a password unlock, and a sign-in
 * that already held it -- because a certificate is what makes this device's key mean anything to a
 * daemon, and a device that silently never got one is exactly the half-identity this whole slice is
 * about. `recoverWithCode` covers the fourth exit.
 *
 * **Failures are swallowed, deliberately.** The sign-in has already succeeded and the device is
 * already usable; a relay too old to know the route, or one that refuses the write, must not turn a
 * working sign-in into a failed one. The consequence of skipping is that this device stays
 * uncertified, which is the state every device is in today and which daemons warn about rather than
 * refuse. It is retried free on the next sign-in, because this runs every time.
 */
async function certify(
  server: JoinedServer,
  token: string,
  deps: EnrolmentDeps,
  fetchImpl: typeof fetch,
): Promise<void> {
  try {
    await deps.certifySelf(server, token, fetchImpl);
  } catch {
    // See above. The account keeps whatever certificate it had.
  }
}

/**
 * Add a password wrap when the account has none, which is the migration to normal tier.
 *
 * # Why this happens without asking
 *
 * The chosen migration is "normal tier on next sign-in by a root-holder", and this is the moment
 * both halves are in hand: the root, because the caller reached a branch that has it, and the
 * password, because the user typed it seconds ago. Prompting would be asking for something already
 * given.
 *
 * It is a real change in the account's security properties and worth being plain about: afterwards
 * a stolen database is exposed to an offline dictionary attack on that password, where before it
 * was not. That is the tier's documented trade, and the account settings switch is how a user who
 * wants the old properties gets them back -- which is *why* the switch is part of this slice rather
 * than a later nicety. Every account today is secure-tier by accident rather than by choice: the
 * only thing that ever wrapped a root was a recovery code, and the defect this slice fixes is that
 * a second machine could not use one it never received.
 *
 * # Why a failure here is swallowed
 *
 * The sign-in has already succeeded and the device is already usable. A relay that refuses this
 * write -- an older deployment with no root-wrap route, a 501 from a read-only half -- must not
 * turn a working sign-in into a failed one, and the consequence of skipping it is only that the
 * next machine still needs the recovery code. Adding the wrap is retried on the next sign-in for
 * free, because this same check runs every time.
 */
async function adoptNormalTier(
  server: JoinedServer,
  password: string | undefined,
  status: RecoveryStatusResponse,
  deps: EnrolmentDeps,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (!password || !server.usk) return;
  /*
   * An **absent** `rootWrapKinds` means "this relay did not say", and nothing is done about it.
   *
   * Raised in review, and the earlier `?? []` was wrong in the dangerous direction. Reading absent
   * as "no password wrap" makes this add one -- silently moving the account from secure to normal
   * tier without consent. That is reachable in a mixed deployment, where the status GET is served
   * by an old instance and the write by a new one; with a wholly old relay the write merely fails,
   * which is luck rather than design. Doing nothing on an unknown is the only answer that cannot
   * downgrade someone's security behind their back.
   */
  if (status.rootWrapKinds === undefined) return;
  /*
   * The user chose secure tier (#872). Automatic adoption is for an account that has never been
   * offered the choice; one that switched on purpose stays where it was put, and only the
   * Settings switch moves it back. The relay refuses this write anyway -- skipping it saves an
   * argon2 pass and a request that could only fail.
   */
  if (status.secureTierChosen === true) return;

  if (status.rootWrapKinds.includes("password")) {
    /*
     * A password wrap exists -- but is it sealed under *this* password?
     *
     * This is the stale-wrap heal, and without it an email password reset is a one-way door:
     * the wrap stays sealed under the forgotten password, this device signs in with the new one
     * and skips (because a wrap "exists"), and every other machine then fails to unlock while the
     * settings screen still reports normal tier. Raised in review; the design called for this rule
     * and the first implementation did not carry it.
     *
     * The cost is one argon2 pass per sign-in for an account already in normal tier, which is the
     * price of the guarantee being true rather than assumed.
     */
    const opens = await deps.unlockWithPassword(server, password, fetchImpl);
    if (opens) return;
  }

  try {
    await deps.adoptPasswordWrap(server, password, fetchImpl);
  } catch {
    // Deliberately silent: the sign-in has already succeeded and the device is already usable, so
    // a relay that refuses this write must not turn a working sign-in into a failed one. The check
    // runs again on the next sign-in, so a transient failure costs nothing.
  }
}

/**
 * Unlock recovery on this device with the user's code. Moved from `LoginPanel.recoverWithCode`.
 *
 * Returns null for an incorrect code, which is a normal thing for a person to do and not an
 * error to throw about.
 */
export async function recoverWithCode(
  server: JoinedServer,
  token: string,
  code: string,
  status: RecoveryStatusResponse | undefined,
  deps: EnrolmentDeps = defaultDeps(),
  fetchImpl: typeof fetch = fetch,
): Promise<JoinedServer | null> {
  const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
  const wrap = await getRecoveryCodeWrap(server.relayUrl, identity, fetchImpl);
  if (wrap === null) throw new Error("recovery is not provisioned");

  const usk = await recoverUskFromCode({ recoveryCodeWrap: wrap.recoveryCodeWrap }, code);
  if (usk === null) return null;

  const expected = status !== undefined ? status.recoveryPublicKey : (server.recoveryPublicKey ?? null);
  if (expected === null) {
    throw new Error("the server did not report this account's recovery key, so the code cannot be checked");
  }
  if (!signingKeyMatchesPublicKey(usk, wrap.recoveryPublicKey) || !signingKeyMatchesPublicKey(usk, expected)) {
    return null;
  }

  const unlocked: JoinedServer = {
    ...server,
    usk,
    recoverySecretKey: usk,
    recoveryPublicKey: expected,
  };
  // The fourth exit that ends up holding the root, and the one most likely to be a *new* machine --
  // so leaving it uncertified would be the odd omission.
  await certify(unlocked, token, deps, fetchImpl);
  return unlocked;
}
