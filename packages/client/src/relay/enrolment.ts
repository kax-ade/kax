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

import type { RecoveryStatusResponse } from "@cadre/protocol";
import { openRootWithPassword, sealRootWithPassword, signingKeyMatchesPublicKey, type RecoveryCodeWrap } from "@cadre/crypto";
import { issueDeviceCert } from "../crypto/device-cert.js";
import { buildProvisioning as realBuildProvisioning, recoverUskFromCode, sealUskForDevice as realSealUskForDevice } from "../crypto/recovery.js";
import {
  getRecoveryCodeWrap,
  getRecoveryStatus as realGetRecoveryStatus,
  getRootWrap,
  postRecoveryWrap as realPostRecoveryWrap,
  provisionRecovery as realProvisionRecovery,
  putDeviceCert,
  putRootWrap,
} from "./recovery.js";
import { deriveServerId, type JoinedServer } from "../store/context.js";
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
  registerDevice: (relayUrl: string, token: string, publicKey: string, fetchImpl: typeof fetch) => Promise<DeviceInfoResponse>;
  fetchDevices: (relayUrl: string, token: string, fetchImpl: typeof fetch) => Promise<DeviceInfoResponse[]>;
  getRecoveryStatus: typeof realGetRecoveryStatus;
  buildProvisioning: typeof realBuildProvisioning;
  provisionRecovery: typeof realProvisionRecovery;
  sealUskForDevice: typeof realSealUskForDevice;
  postRecoveryWrap: typeof realPostRecoveryWrap;
}

export interface EnrolmentInput {
  relayUrl: string;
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
 * Three outcomes rather than a boolean because each needs a different screen: a code to write
 * down once, a code to type in, or nothing at all.
 */
export type Enrolment =
  | { kind: "complete"; server: JoinedServer }
  | { kind: "show-recovery-code"; server: JoinedServer; recoveryCode: string }
  | { kind: "needs-recovery-code"; server: JoinedServer; token: string; status: RecoveryStatusResponse };

async function readError(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return body.error ?? fallback;
}

export function defaultDeps(fetchImpl: typeof fetch = fetch): EnrolmentDeps {
  return {
    registerDevice: async (relayUrl, token, publicKey) => {
      const res = await fetchImpl(`${relayUrl}/auth/devices`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ publicKey, kind: "desktop", name: "desktop" }),
      });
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
 * Seal the user key for every live device that has no wrap yet.
 *
 * A device with no wrap cannot be recovered from the recovery key, so this is what keeps a
 * fleet consistent as machines are added. Moved verbatim from `LoginPanel.fulfilMissingWraps`.
 */
export async function fulfilMissingWraps(
  server: JoinedServer,
  token: string,
  status: RecoveryStatusResponse,
  deps: EnrolmentDeps,
  includeCurrentDevice: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!server.usk || !server.recoverySecretKey || !status.recoveryPublicKey) return;

  const missing = status.devicesMissingWrap.filter(
    (deviceId) => includeCurrentDevice || deviceId !== server.deviceId,
  );
  if (missing.length === 0) return;

  const devices = await deps.fetchDevices(server.relayUrl, token, fetchImpl);
  // Revoked devices are filtered out *before* the lookup, so a revoked id falls into the throw
  // below rather than being sealed a wrap it must never receive.
  const live = new Map(devices.filter((device) => device.revokedAt == null).map((device) => [device.deviceId, device]));
  const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };

  for (const deviceId of missing) {
    const device = live.get(deviceId);
    if (!device) throw new Error(`device ${deviceId} missing from recovery device list`);
    const wrap = deps.sealUskForDevice(
      server.usk,
      server.recoverySecretKey,
      device.deviceId,
      device.publicKey,
      status.recoveryPublicKey,
    );
    await deps.postRecoveryWrap(server.relayUrl, identity, wrap, fetchImpl);
  }
}

export async function enrolDevice(
  input: EnrolmentInput,
  deps: EnrolmentDeps = defaultDeps(),
  fetchImpl: typeof fetch = fetch,
): Promise<Enrolment> {
  const device = await deps.registerDevice(input.relayUrl, input.token, input.keys.publicKey, fetchImpl);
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
    // First join of this server anywhere. Mint the material and hand back the code, which
    // exists in memory exactly once and is never retrievable again.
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
    await certify(provisioned, input.token, deps, fetchImpl);
    return { kind: "show-recovery-code", recoveryCode: material.recoveryCode, server: provisioned };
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
      // `true`, for the same reason the branch below passes it: this device's key was minted
      // seconds ago and has no wrap, so excluding it would leave a registered device that
      // recovery can never open.
      await fulfilMissingWraps(unlocked, input.token, status, deps, true, fetchImpl);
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
    /*
     * `true`, and this is a correction rather than a transcription.
     *
     * `LoginPanel` passed `false` here, excluding the current device. That was invisible while
     * the branch was unreachable -- nothing supplied `existing`, so an already-provisioned
     * membership always fell through to the recovery-code prompt below. Supplying it made this
     * path live and made the exclusion matter.
     *
     * Every enrolment mints a *fresh* keypair, so the "current device" on this path is one the
     * relay learned about seconds ago and which has no wrap. Skipping it leaves a registered
     * device that recovery can never open -- `getRecoveryStatus` would keep reporting it as
     * missing a wrap, and each subsequent sign-in would skip it again for the same reason.
     * `false` is right only where the current device's wrap was just written by
     * `buildProvisioning`, which is the branch above.
     */
    await fulfilMissingWraps(withPublicKey, input.token, status, deps, true, fetchImpl);
    await adoptNormalTier(withPublicKey, input.password, status, deps, fetchImpl);
    await certify(withPublicKey, input.token, deps, fetchImpl);
    return { kind: "complete", server: withPublicKey };
  }

  // Provisioned, but this machine holds nothing. It must not mint new material -- that would
  // orphan every other device's wrap -- so the user's code is the only way through.
  return { kind: "needs-recovery-code", server: withPublicKey, token: input.token, status };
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

  const unlocked: JoinedServer = {
    ...server,
    usk,
    recoverySecretKey: usk,
    recoveryPublicKey: wrap.recoveryPublicKey,
  };
  const recoveryStatus = status ?? (await deps.getRecoveryStatus(server.relayUrl, identity, fetchImpl));
  await fulfilMissingWraps(unlocked, token, recoveryStatus, deps, true, fetchImpl);
  // The fourth exit that ends up holding the root, and the one most likely to be a *new* machine --
  // so leaving it uncertified would be the odd omission.
  await certify(unlocked, token, deps, fetchImpl);
  return unlocked;
}
