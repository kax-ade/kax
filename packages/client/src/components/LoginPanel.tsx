import { useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { PersistedRelayAccount } from "../store/context.js";
import { useSessionState } from "../react/context.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";

type LoginStatus = "idle" | "awaiting" | "success" | "error";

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
  openBrowser?: (url: string) => void;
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

  const doFetch = fetchImpl ?? fetch;
  const wait = delayMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const open = openBrowser ?? ((url: string) => { window.open(url, "_blank"); });
  const completeLogin = onLogin ?? ((account: PersistedRelayAccount) => {
    addRelayAccount(account);
    ensureContextForAccount(account);
    setActiveScope({ contextId: account.relayUrl });
  });

  async function readError(response: Response, fallback: string): Promise<string> {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return body.error ?? fallback;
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
      open(start.verificationUrl);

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

        const account: PersistedRelayAccount = {
          relayUrl: url,
          userId: poll.userId,
          publicKey: keyPair.publicKey,
          secretKey: keyPair.secretKey,
          displayName: poll.userId,
          refreshToken: poll.refreshToken,
        };
        completeLogin(account);
        setLoggedInUserId(poll.userId);
        setStatus("success");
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
            <Button type="button" variant="outline" onClick={() => verificationUrl && open(verificationUrl)}>
              Open browser
            </Button>
          </div>
        ) : null}

        {status === "success" ? (
          <p className="mt-6 text-sm text-ok">logged in as {loggedInUserId}</p>
        ) : null}
      </div>
    </section>
  );
}
