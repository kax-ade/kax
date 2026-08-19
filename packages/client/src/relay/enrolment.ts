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
import { buildProvisioning as realBuildProvisioning, recoverUskFromCode, sealUskForDevice as realSealUskForDevice } from "../crypto/recovery.js";
import {
  getRecoveryCodeWrap,
  getRecoveryStatus as realGetRecoveryStatus,
  postRecoveryWrap as realPostRecoveryWrap,
  provisionRecovery as realProvisionRecovery,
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
    return {
      kind: "show-recovery-code",
      recoveryCode: material.recoveryCode,
      server: {
        ...server,
        usk: material.usk,
        recoverySecretKey: material.recoverySecretKey,
        recoveryPublicKey: material.recoveryPublicKey,
      },
    };
  }

  const withPublicKey: JoinedServer = status.recoveryPublicKey
    ? { ...server, recoveryPublicKey: status.recoveryPublicKey }
    : server;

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
    return { kind: "complete", server: withPublicKey };
  }

  // Provisioned, but this machine holds nothing. It must not mint new material -- that would
  // orphan every other device's wrap -- so the user's code is the only way through.
  return { kind: "needs-recovery-code", server: withPublicKey, token: input.token, status };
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
  return unlocked;
}
