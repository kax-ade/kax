import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, RefreshCw, ShieldCheck, Smartphone, TriangleAlert } from "lucide-react";
import type { DeviceKind } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { encodeQr, qrSvgPath } from "../../lib/qrcode.js";
import {
  formatUserCode,
  pollPhoneLogin,
  startPhoneLogin,
  type PhoneLoginPollStatus,
  type PhoneLoginSession,
} from "../../relay/phone-login.js";
import { Button } from "../ui/button.js";
import type { Credentials } from "./CredentialsStep.js";

export interface PhoneSignInStepProps {
  relayUrl: string;
  deviceKind: DeviceKind;
  fetchImpl?: typeof fetch;
  onAuthenticated: (credentials: Credentials) => void;
  onBack: () => void;
  /** Test/scenario seam to avoid real timers when driving poll transitions. */
  sleepImpl?: (ms: number, signal: AbortSignal) => Promise<void>;
  startImpl?: typeof startPhoneLogin;
  pollImpl?: typeof pollPhoneLogin;
}

type Phase =
  | { kind: "starting" }
  | { kind: "waiting"; session: PhoneLoginSession; pollStatus: PhoneLoginPollStatus }
  | { kind: "expired"; session: PhoneLoginSession }
  | { kind: "denied"; session: PhoneLoginSession }
  | { kind: "failed"; detail: string };

/**
 * Requesting-device half of phone-approved sign-in (#140 / #137).
 *
 * Shows the QR code together with the copyable verification URL, human-readable user code, and
 * six-digit device key fingerprint so a phone without a working camera — or a user verifying over
 * a link — always has a path forward. Expired and denied states are terminal: neither ever starts
 * a new request until the user explicitly asks for one.
 */
export function PhoneSignInStep({
  relayUrl,
  deviceKind,
  fetchImpl,
  onAuthenticated,
  onBack,
  sleepImpl,
  startImpl = startPhoneLogin,
  pollImpl = pollPhoneLogin,
}: PhoneSignInStepProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [copiedField, setCopiedField] = useState<"code" | "url" | null>(null);

  const authCallback = useRef(onAuthenticated);
  authCallback.current = onAuthenticated;

  useEffect(() => {
    const controller = new AbortController();
    setPhase({ kind: "starting" });
    setCopiedField(null);

    void (async () => {
      let session: PhoneLoginSession;
      try {
        session = await startImpl({
          relayUrl,
          deviceKind,
          signal: controller.signal,
          fetchImpl,
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        setPhase({
          kind: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      if (controller.signal.aborted) return;
      setPhase({ kind: "waiting", session, pollStatus: { kind: "pending" } });

      try {
        const outcome = await pollImpl(session, {
          relayUrl,
          signal: controller.signal,
          fetchImpl,
          sleepImpl,
          onStatus: (pollStatus) => {
            if (controller.signal.aborted) return;
            setPhase((current) =>
              current.kind === "waiting" && current.session.deviceCode === session.deviceCode
                ? { ...current, pollStatus }
                : current,
            );
          },
        });
        if (controller.signal.aborted) return;

        if (outcome.kind === "approved") {
          authCallback.current(outcome.credentials);
        } else if (outcome.kind === "expired") {
          setPhase({ kind: "expired", session });
        } else if (outcome.kind === "denied") {
          setPhase({ kind: "denied", session });
        } else {
          setPhase({ kind: "failed", detail: outcome.message });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setPhase({
          kind: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [relayUrl, deviceKind, fetchImpl, sleepImpl, startImpl, pollImpl, attempt]);

  const verificationUrl =
    phase.kind === "waiting" ? phase.session.verificationUrl : undefined;

  const qr = useMemo(() => {
    if (!verificationUrl) return null;
    try {
      return qrSvgPath(encodeQr(verificationUrl));
    } catch {
      return null;
    }
  }, [verificationUrl]);

  async function copyText(field: "code" | "url", text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
    } catch {
      setCopiedField(null);
    }
  }

  return (
    <div className="grid gap-4" data-testid="phone-signin-step">
      {phase.kind === "starting" ? (
        <div className="flex items-center gap-3 py-4" role="status">
          <Smartphone className="h-4 w-4 text-muted-foreground" aria-hidden />
          <span className="text-sm text-muted-foreground">{t("signin.phone.starting")}</span>
        </div>
      ) : null}

      {phase.kind === "waiting" ? (
        <>
          <p className="text-sm text-muted-foreground">{t("signin.phone.intro")}</p>

          {qr ? (
            <div className="flex justify-center">
              <div className="rounded-lg border border-border bg-white p-3 shadow-xs">
                <svg
                  role="img"
                  aria-label={t("signin.phone.qrAria")}
                  data-testid="phone-signin-qr"
                  viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
                  className="h-44 w-44"
                  shapeRendering="crispEdges"
                >
                  <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
                  <path d={qr.path} fill="#000000" />
                </svg>
              </div>
            </div>
          ) : null}

          <div className="grid gap-3 rounded-md border border-border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="grid gap-0.5">
                <span className="text-xs text-muted-foreground">{t("signin.phone.codeLabel")}</span>
                <span
                  data-testid="phone-signin-code"
                  className="font-mono text-lg font-semibold tracking-widest tabular-nums"
                >
                  {formatUserCode(phase.session.userCode)}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copyText("code", formatUserCode(phase.session.userCode))}
              >
                {copiedField === "code" ? (
                  <Check className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden />
                )}
                {copiedField === "code" ? t("signin.phone.copied") : t("signin.phone.copyCode")}
              </Button>
            </div>

            <div className="grid gap-1 border-t border-border pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{t("signin.phone.urlLabel")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => void copyText("url", phase.session.verificationUrl)}
                >
                  {copiedField === "url" ? (
                    <Check className="h-3.5 w-3.5" aria-hidden />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden />
                  )}
                  {copiedField === "url" ? t("signin.phone.copied") : t("signin.phone.copyUrl")}
                </Button>
              </div>
              <p
                data-testid="phone-signin-url"
                className="break-all font-mono text-xs text-muted-foreground select-all"
              >
                {phase.session.verificationUrl}
              </p>
            </div>

            <div className="grid gap-0.5 border-t border-border pt-2">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t("signin.phone.fingerprintLabel")}</span>
              </div>
              <span
                data-testid="phone-signin-fingerprint"
                className="font-mono text-base font-medium tracking-widest tabular-nums"
              >
                {phase.session.keyFingerprint}
              </span>
              <span className="text-xs text-muted-foreground">{t("signin.phone.fingerprintHint")}</span>
            </div>
          </div>

          {phase.pollStatus.kind === "rate-limited" ? (
            <p
              role="status"
              data-testid="phone-signin-rate-limited"
              className="flex items-center gap-2 text-xs text-warn"
            >
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                {t("signin.phone.rateLimited", { seconds: phase.pollStatus.retryAfterSec })}
              </span>
            </p>
          ) : (
            <p
              role="status"
              data-testid="phone-signin-waiting"
              className="text-xs text-muted-foreground"
            >
              {t("signin.phone.waiting")}
            </p>
          )}
        </>
      ) : null}

      {phase.kind === "expired" ? (
        <div className="grid gap-3 rounded-md border border-border bg-muted/30 p-4" role="status" data-testid="phone-signin-expired">
          <div className="grid gap-1">
            <p className="text-sm font-medium">{t("signin.phone.expiredTitle")}</p>
            <p className="text-xs text-muted-foreground">{t("signin.phone.expiredBody")}</p>
          </div>
          <div>
            <Button type="button" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              {t("signin.phone.newCode")}
            </Button>
          </div>
        </div>
      ) : null}

      {phase.kind === "denied" ? (
        <div className="grid gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-4" role="alert" data-testid="phone-signin-denied">
          <div className="grid gap-1">
            <p className="text-sm font-medium text-destructive">{t("signin.phone.deniedTitle")}</p>
            <p className="text-xs text-muted-foreground">{t("signin.phone.deniedBody")}</p>
          </div>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              {t("signin.phone.newCode")}
            </Button>
          </div>
        </div>
      ) : null}

      {phase.kind === "failed" ? (
        <div className="grid gap-3" role="alert" data-testid="phone-signin-failed">
          <p className="text-sm text-destructive">{phase.detail}</p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              {t("signin.phone.retry")}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex justify-start">
        <Button type="button" variant="ghost" size="sm" className="px-2" onClick={onBack}>
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
          {t("signin.phone.back")}
        </Button>
      </div>
    </div>
  );
}
