import {
  DeviceAuthPollResponse,
  DeviceAuthStartResponse,
  type DeviceKind,
} from "@cadre/protocol";
import { generateSigningKeyPair } from "@cadre/crypto";
import { withKeyBindingProof } from "@cadre/transport/client";
import type { Credentials } from "../components/signin/CredentialsStep.js";
import { withRequestTimeout } from "./timeout.js";

export type BrowserLoginRequest = { userCode: string; verificationUrl: string };

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

// Clerk runs in the real browser, through the relay's device grant. The same
// proven device key must then reach enrolment and recovery, never a second key.
export async function browserLogin(options: {
  relayUrl: string;
  deviceKind: DeviceKind;
  signal: AbortSignal;
  open: (url: string) => Promise<void>;
  onRequest: (request: BrowserLoginRequest) => void;
  fetchImpl?: typeof fetch;
}): Promise<Credentials> {
  const { relayUrl, signal } = options;
  const timed = withRequestTimeout(options.fetchImpl ?? fetch);
  const doFetch: typeof fetch = (input, init) =>
    timed(input, { ...init, signal });
  const keys = generateSigningKeyPair();
  const response = await withKeyBindingProof(
    relayUrl,
    keys,
    "device-start",
    doFetch,
    (proof) =>
      doFetch(relayUrl + "/auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({
          deviceKind: options.deviceKind,
          devicePublicKey: keys.publicKey,
          proof,
        }),
      }),
  );
  if (!response.ok) throw new Error("device login start refused");
  const started = DeviceAuthStartResponse.parse(await response.json());
  const verification = new URL(started.verificationUrl);
  if (
    verification.origin !== new URL(relayUrl).origin ||
    verification.pathname !== "/device" ||
    verification.searchParams.get("user_code") !== started.userCode
  )
    throw new Error("invalid device verification URL");
  const expires = Math.min(
    Date.parse(started.expiresAt),
    Date.now() + 10 * 60 * 1000,
  );
  if (!Number.isFinite(expires) || expires <= Date.now())
    throw new Error("device login expired");
  signal.throwIfAborted();
  options.onRequest({
    userCode: started.userCode,
    verificationUrl: verification.href,
  });
  // The URL stays visible even when the OS cannot open the browser.
  await options.open(verification.href).catch(() => undefined);
  const interval = Math.min(30, Math.max(1, started.interval)) * 1000;
  while (Date.now() < expires) {
    await delay(Math.min(interval, Math.max(0, expires - Date.now())), signal);
    if (Date.now() >= expires) break;
    const response = await doFetch(relayUrl + "/auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    });
    if (!response.ok) throw new Error("device login poll refused");
    const answer = DeviceAuthPollResponse.parse(await response.json());
    signal.throwIfAborted();
    if (answer.status === "ok")
      return {
        token: answer.token,
        refreshToken: answer.refreshToken,
        userId: answer.userId,
        displayName: answer.userId,
        keys,
      };
    if (answer.status !== "authorization_pending")
      throw new Error("device login " + answer.status);
  }
  throw new Error("device login expired");
}
