import { useRef, useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { RecoveryStatusResponse } from "@cadre/protocol";
import { Copy } from "lucide-react";
import type { PersistedRelayAccount } from "../store/context.js";
import { useSessionState } from "../react/context.js";
import { usePlatform } from "../platform/context.js";
import { buildProvisioning, recoverUskFromCode, sealUskForDevice } from "../crypto/recovery.js";
import {
  getRecoveryCodeWrap,
  getRecoveryStatus,
  postRecoveryWrap,
  provisionRecovery,
} from "../relay/recovery.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";

type LoginStatus = "idle" | "awaiting" | "success" | "error";
type RecoveryMode = "none" | "new-code" | "recover";

interface DeviceStartResponse {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval?: number;
  expiresAt: string;
}

type DevicePollResponse =
  | { status: "authorization_pending" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "ok"; token: string; refreshToken: string; userId: string; deviceId?: string };

interface DeviceInfoResponse {
  deviceId: string;
  publicKey: string;
  revokedAt?: string | null;
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return body.error ?? fallback;
}

export function LoginPanel({
  defaultRelayUrl,
  fetchImpl,
  openBrowser,
  delayMs,
  pollLimit,
  onLogin,
}: {
  defaultRelayUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * How the verification URL reaches a browser. Defaults to the platform's `openExternal`, which in
   * a packaged window goes through the host process — `window.open` is silently dropped there (#47).
   * A rejection is shown next to the URL rather than swallowed.
   */
  openBrowser?: (url: string) => void | Promise<void>;
  delayMs?: (ms: number) => Promise<void>;
  pollLimit?: number;
  onLogin?: (account: PersistedRelayAccount) => void;
}) {
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const setActiveScope = useSessionState((s) => s.setActiveScope);
  const [relayUrl, setRelayUrl] = useState(defaultRelayUrl ?? "");
  const [userCode, setUserCode] = useState("");
  const [verificationUrl, setVerificationUrl] = useState("");
  const [status, setStatus] = useState<LoginStatus>("idle");
  const [error, setError] = useState("");
  const [loggedInUserId, setLoggedInUserId] = useState("");
  const [pendingAccount, setPendingAccount] = useState<PersistedRelayAccount>();
  const [pendingToken, setPendingToken] = useState("");
  const [recoveryMode, setRecoveryMode] = useState<RecoveryMode>("none");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [urlCopyStatus, setUrlCopyStatus] = useState("");
  const [openError, setOpenError] = useState("");
  const [showRecoveryForm, setShowRecoveryForm] = useState(false);
  const [recoveryInput, setRecoveryInput] = useState("");
  const [recoveryError, setRecoveryError] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [lastRecoveryStatus, setLastRecoveryStatus] = useState<RecoveryStatusResponse>();
  /** Which browser-hop attempt is the current one. See `openVerification`. */
  const openAttempt = useRef(0);

  const platform = usePlatform();
  const doFetch = fetchImpl ?? fetch;
  const wait = delayMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const open = openBrowser ?? ((url: string) => platform.openExternal(url));

  /**
   * Try the browser, and *say so* when it does not happen.
   *
   * The bug this replaces was not "the browser did not open" but "the browser did not open and
   * nothing said anything" — the user was left with a code, a spinner and no address. The URL is on
   * screen either way now; this only adds the sentence explaining why they have to use it.
   *
   * Attempts are numbered because two can be in flight: the automatic one on `signIn` and the "Open
   * browser" button. Without the check, a slow rejection from the first would post an error over a
   * retry that had already succeeded, and the panel would be lying about the state of the world.
   */
  async function openVerification(url: string): Promise<void> {
    const attempt = openAttempt.current + 1;
    openAttempt.current = attempt;
    setOpenError("");
    try {
      await open(url);
    } catch (err) {
      if (openAttempt.current !== attempt) return;
      setOpenError(err instanceof Error ? err.message : String(err));
    }
  }

  async function copyVerificationUrl(): Promise<void> {
    if (!verificationUrl) return;
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setUrlCopyStatus("copy unavailable");
      return;
    }
    try {
      await navigator.clipboard.writeText(verificationUrl);
      setUrlCopyStatus("copied");
    } catch {
      setUrlCopyStatus("copy failed");
    }
  }
  const completeLogin = onLogin ?? ((account: PersistedRelayAccount) => {
    addRelayAccount(account);
    ensureContextForAccount(account);
    setActiveScope({ contextId: account.relayUrl });
  });

  async function fetchDevices(url: string, token: string): Promise<DeviceInfoResponse[]> {
    const res = await doFetch(`${url}/auth/devices`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(await readError(res, `getting devices failed (${res.status})`));
    }
    return (await res.json()) as DeviceInfoResponse[];
  }

  async function fulfilMissingWraps(
    account: PersistedRelayAccount,
    token: string,
    recoveryStatus: RecoveryStatusResponse,
    includeCurrentDevice: boolean,
  ): Promise<void> {
    if (!account.usk || !account.recoverySecretKey || !recoveryStatus.recoveryPublicKey) return;

    const missingDeviceIds = recoveryStatus.devicesMissingWrap.filter((deviceId) =>
      includeCurrentDevice || deviceId !== account.deviceId,
    );
    if (missingDeviceIds.length === 0) return;

    const devices = await fetchDevices(account.relayUrl, token);
    const devicesById = new Map(devices.filter((device) => device.revokedAt == null).map((device) => [device.deviceId, device]));
    const identity = { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey };
    for (const deviceId of missingDeviceIds) {
      const device = devicesById.get(deviceId);
      if (!device) throw new Error(`device ${deviceId} missing from recovery device list`);
      const wrap = sealUskForDevice(
        account.usk,
        account.recoverySecretKey,
        device.deviceId,
        device.publicKey,
        recoveryStatus.recoveryPublicKey,
      );
      await postRecoveryWrap(account.relayUrl, identity, wrap, doFetch);
    }
  }

  function finishLogin(account = pendingAccount): void {
    if (!account) return;
    completeLogin(account);
    setPendingAccount(undefined);
    setPendingToken("");
    setRecoveryMode("none");
    setRecoveryCode("");
    setCopyStatus("");
    setShowRecoveryForm(false);
    setRecoveryInput("");
    setRecoveryError("");
    setLastRecoveryStatus(undefined);
  }

  async function ensureRecovery(url: string, token: string, account: PersistedRelayAccount): Promise<void> {
    const identity = { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey };
    const recoveryStatus = await getRecoveryStatus(url, identity, doFetch);
    setLastRecoveryStatus(recoveryStatus);
    setPendingToken(token);

    if (!recoveryStatus.provisioned) {
      const material = await buildProvisioning({
        deviceId: account.deviceId ?? "",
        devicePublicKey: account.publicKey,
        deviceSecretKey: account.secretKey,
      });
      const accountWithRecovery: PersistedRelayAccount = {
        ...account,
        usk: material.usk,
        recoverySecretKey: material.recoverySecretKey,
        recoveryPublicKey: material.recoveryPublicKey,
      };
      await provisionRecovery(url, identity, {
        recoveryPublicKey: material.recoveryPublicKey,
        recoveryCodeWrap: material.recoveryCodeWrap,
        deviceWraps: [material.deviceWrap],
      }, doFetch);

      addRelayAccount(accountWithRecovery);
      setPendingAccount(accountWithRecovery);
      setRecoveryCode(material.recoveryCode);
      setRecoveryMode("new-code");
      setStatus("success");
      return;
    }

    const accountWithRecoveryPublicKey: PersistedRelayAccount = recoveryStatus.recoveryPublicKey
      ? { ...account, recoveryPublicKey: recoveryStatus.recoveryPublicKey }
      : account;
    if (accountWithRecoveryPublicKey.usk && accountWithRecoveryPublicKey.recoverySecretKey) {
      await fulfilMissingWraps(accountWithRecoveryPublicKey, token, recoveryStatus, false);
      setStatus("success");
      finishLogin(accountWithRecoveryPublicKey);
      return;
    }

    setPendingAccount(accountWithRecoveryPublicKey);
    setRecoveryMode("recover");
    setStatus("success");
  }

  async function copyRecoveryCode(): Promise<void> {
    if (!recoveryCode) return;
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyStatus("copy unavailable");
      return;
    }
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("copy failed");
    }
  }

  async function recoverWithCode(): Promise<void> {
    if (!pendingAccount || !pendingToken) return;
    const code = recoveryInput.trim();
    if (!code) return;

    setRecovering(true);
    setRecoveryError("");
    let completed = false;
    try {
      const identity = {
        userId: pendingAccount.userId,
        publicKey: pendingAccount.publicKey,
        secretKey: pendingAccount.secretKey,
      };
      const wrap = await getRecoveryCodeWrap(pendingAccount.relayUrl, identity, doFetch);
      if (wrap === null) {
        throw new Error("recovery is not provisioned");
      }
      const usk = await recoverUskFromCode({ recoveryCodeWrap: wrap.recoveryCodeWrap }, code);
      if (usk === null) {
        setRecoveryError("incorrect recovery code");
        return;
      }

      const accountWithUsk: PersistedRelayAccount = {
        ...pendingAccount,
        usk,
        recoverySecretKey: usk,
        recoveryPublicKey: wrap.recoveryPublicKey,
      };
      const recoveryStatus = lastRecoveryStatus ?? await getRecoveryStatus(pendingAccount.relayUrl, identity, doFetch);
      await fulfilMissingWraps(accountWithUsk, pendingToken, recoveryStatus, true);
      completed = true;
      setRecovering(false);
      finishLogin(accountWithUsk);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!completed) setRecovering(false);
    }
  }

  async function signIn(): Promise<void> {
    const url = relayUrl.replace(/\/$/, "");
    if (!url) {
      setStatus("error");
      setError("relay URL is required");
      return;
    }

    setStatus("idle");
    setError("");
    setUserCode("");
    setVerificationUrl("");
    setLoggedInUserId("");
    setPendingAccount(undefined);
    setPendingToken("");
    setRecoveryMode("none");
    setRecoveryCode("");
    setCopyStatus("");
    setUrlCopyStatus("");
    setOpenError("");
    setShowRecoveryForm(false);
    setRecoveryInput("");
    setRecoveryError("");
    setLastRecoveryStatus(undefined);

    try {
      const keyPair = generateSigningKeyPair();
      const startRes = await doFetch(`${url}/auth/device/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceKind: "desktop", devicePublicKey: keyPair.publicKey }),
      });
      if (!startRes.ok) {
        throw new Error(await readError(startRes, `device login start failed (${startRes.status})`));
      }

      const start = (await startRes.json()) as DeviceStartResponse;
      setUserCode(start.userCode);
      setVerificationUrl(start.verificationUrl);
      setStatus("awaiting");
      // Not awaited: the poll loop below must start regardless of whether the browser opened, so a
      // user who approves the code in a browser they opened by hand still gets signed in.
      void openVerification(start.verificationUrl);

      const limit = pollLimit ?? 200;
      for (let i = 0; i < limit; i += 1) {
        await wait((start.interval ?? 5) * 1000);
        const pollRes = await doFetch(`${url}/auth/device/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceCode: start.deviceCode }),
        });
        if (!pollRes.ok) {
          throw new Error(await readError(pollRes, `device login poll failed (${pollRes.status})`));
        }

        const poll = (await pollRes.json()) as DevicePollResponse;
        if (poll.status === "authorization_pending") continue;
        if (poll.status === "denied" || poll.status === "expired") {
          throw new Error(`device login ${poll.status}`);
        }

        const deviceRes = await doFetch(`${url}/auth/devices`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${poll.token}`,
          },
          body: JSON.stringify({ publicKey: keyPair.publicKey, kind: "desktop", name: "desktop" }),
        });
        if (!deviceRes.ok) {
          throw new Error(await readError(deviceRes, `device registration failed (${deviceRes.status})`));
        }
        const device = (await deviceRes.json()) as DeviceInfoResponse;
        const deviceId = device.deviceId ?? poll.deviceId;
        if (!deviceId) throw new Error("device registration did not return a device id");

        const account: PersistedRelayAccount = {
          relayUrl: url,
          userId: poll.userId,
          publicKey: keyPair.publicKey,
          secretKey: keyPair.secretKey,
          deviceId,
          displayName: poll.userId,
          refreshToken: poll.refreshToken,
        };
        setLoggedInUserId(poll.userId);
        await ensureRecovery(url, poll.token, account);
        return;
      }

      throw new Error("device login timed out");
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section aria-label="relay login" className="mx-auto flex h-full max-w-xl flex-col justify-center px-6 py-10">
      <div className="rounded-md border border-border bg-card p-6 shadow-lg">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Sign in to CADRE</h1>
          <p className="mt-2 text-sm text-muted-foreground">Connect this desktop to a relay account.</p>
        </div>

        {status === "idle" || status === "error" ? (
          <form
            className="mt-6 grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void signIn();
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="login-panel-relay-url">Relay URL</Label>
              <Input
                id="login-panel-relay-url"
                aria-label="relay url"
                placeholder="http://localhost:7878"
                value={relayUrl}
                onChange={(event) => setRelayUrl(event.target.value)}
              />
            </div>
            {status === "error" && error ? <p className="text-sm text-destructive">{error}</p> : null}
            <Button type="submit">Sign in</Button>
          </form>
        ) : null}

        {status === "awaiting" ? (
          <div className="mt-6 grid gap-4">
            <div>
              <p className="text-sm text-muted-foreground">Approve this code in your browser.</p>
              <p className="mt-2 font-mono text-3xl font-semibold tracking-widest">{userCode}</p>
            </div>
            <div className="flex items-center gap-3">
              <span className="h-2 w-2 animate-pulse rounded-full bg-primary" aria-hidden />
              <span className="text-sm text-muted-foreground">Waiting for approval</span>
            </div>
            {/*
              The address, always — not only when the hop fails. Opening a browser can fail for
              reasons this app cannot see (no default browser, a locked-down machine), and until #47
              the URL appeared nowhere on screen, so a failed hop left no way to finish signing in at
              all. `select-all` and `break-all` so it can be swept with one click and read at any
              width; a plain paragraph rather than an anchor because a link inside the webview is the
              very navigation that does not work.
            */}
            {verificationUrl ? (
              <div className="grid gap-2 rounded-md border border-border bg-background p-3">
                <p className="text-xs text-muted-foreground">Or open this address yourself:</p>
                <p
                  data-testid="verification-url"
                  className="select-all break-all font-mono text-xs text-foreground"
                >
                  {verificationUrl}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label="copy verification url"
                    onClick={() => void copyVerificationUrl()}
                  >
                    <Copy aria-hidden />
                    Copy link
                  </Button>
                  {urlCopyStatus ? <span className="text-xs text-muted-foreground">{urlCopyStatus}</span> : null}
                </div>
              </div>
            ) : null}
            {openError ? (
              <p className="text-sm text-destructive" role="status">
                Couldn&apos;t open your browser: {openError}. Use the address above.
              </p>
            ) : null}
            <Button
              type="button"
              variant="outline"
              onClick={() => { if (verificationUrl) void openVerification(verificationUrl); }}
            >
              Open browser
            </Button>
          </div>
        ) : null}

        {status === "success" ? (
          <div className="mt-6 grid gap-4">
            <p className="text-sm text-ok">logged in as {loggedInUserId}</p>

            {recoveryMode === "new-code" && recoveryCode ? (
              <div className="grid gap-3 rounded-md border border-border bg-background p-4" role="status" aria-live="polite">
                <div>
                  <h2 className="text-sm font-semibold">Save this recovery code</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Save this recovery code. It&apos;s the only way to recover your sessions if you lose all devices.
                  </p>
                </div>
                <p className="select-all rounded-md border border-border bg-card px-3 py-2 font-mono text-lg font-semibold tracking-widest">
                  {recoveryCode}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={() => void copyRecoveryCode()} aria-label="copy recovery code">
                    <Copy aria-hidden />
                    Copy
                  </Button>
                  <Button type="button" onClick={() => finishLogin()}>
                    I saved it
                  </Button>
                </div>
                {copyStatus ? <p className="text-xs text-muted-foreground">{copyStatus}</p> : null}
              </div>
            ) : null}

            {recoveryMode === "recover" ? (
              <div className="grid gap-3 rounded-md border border-border bg-background p-4">
                <div>
                  <h2 className="text-sm font-semibold">Recover this device</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    This account already has a recovery key. Use your recovery code to unlock recovery on this device.
                  </p>
                </div>
                {!showRecoveryForm ? (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" onClick={() => setShowRecoveryForm(true)}>
                      Recover with code
                    </Button>
                    <Button type="button" variant="outline" onClick={() => finishLogin()}>
                      Continue without recovery
                    </Button>
                  </div>
                ) : (
                  <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void recoverWithCode();
                    }}
                  >
                    <div className="grid gap-2">
                      <Label htmlFor="login-panel-recovery-code">Recovery code</Label>
                      <Input
                        id="login-panel-recovery-code"
                        aria-label="recovery code"
                        value={recoveryInput}
                        placeholder="ABCD-EFGH-JKLM-NPQR"
                        onChange={(event) => setRecoveryInput(event.target.value.toUpperCase())}
                      />
                    </div>
                    {recoveryError ? <p className="text-sm text-destructive">{recoveryError}</p> : null}
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" disabled={recovering || !recoveryInput.trim()}>
                        {recovering ? "Recovering..." : "Recover"}
                      </Button>
                      <Button type="button" variant="outline" onClick={() => finishLogin()}>
                        Continue without recovery
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
