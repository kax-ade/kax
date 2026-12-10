import { useEffect, useRef, useState, type FormEvent } from "react";
import { Camera, CheckCircle2, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { DeviceAuthInspectResponse, DeviceKind } from "@cadre/protocol";
import { relayAuthenticate } from "@cadre/transport/client";
import { deviceKeyFingerprint } from "../../crypto/device-sas.js";
import { useT } from "../../i18n/index.js";
import {
  decideDeviceSignIn,
  formatUserCode,
  inspectDeviceSignIn,
  parsePhoneApprovalInput,
  type ApprovalActionError,
} from "../../relay/phone-login.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING_FIELD } from "../ui/focus.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog.js";

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

function getBarcodeDetector(): BarcodeDetectorCtor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === "function" ? ctor : null;
}

function supportsQrScan(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    getBarcodeDetector() !== null
  );
}

export interface ApproveSignInDialogProps {
  server: JoinedServer;
  onClose: () => void;
  /** Live bearer token from this server's active context, if already authenticated. */
  accessToken?: string;
  fetchImpl?: typeof fetch;
  /** Test seam for authenticating the approving device against the relay. */
  tokenImpl?: (server: JoinedServer, fetchImpl?: typeof fetch) => Promise<string>;
  inspectImpl?: typeof inspectDeviceSignIn;
  decideImpl?: typeof decideDeviceSignIn;
  initialInput?: string;
  /** Pre-populated review state for scenarios and visual verification. */
  initialReview?: { userCode: string; request: DeviceAuthInspectResponse };
}

type Step =
  | { kind: "enter" }
  | { kind: "review"; userCode: string; request: DeviceAuthInspectResponse }
  | { kind: "done"; decision: "approved" | "denied" };

async function defaultGetToken(server: JoinedServer, fetchImpl?: typeof fetch): Promise<string> {
  return relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, fetchImpl ?? fetch);
}

function safeKeyFingerprint(publicKey: string | null): string | null {
  if (!publicKey) return null;
  try {
    return deviceKeyFingerprint(publicKey);
  } catch {
    return null;
  }
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

/**
 * Approving-device half of phone-approved sign-in (#140 / #137).
 *
 * Lets an already-signed-in phone (or other trusted client) scan a QR code or enter/paste a
 * sign-in code, inspect *what* device is requesting access and *from where* via
 * `POST /auth/device/inspect`, and then explicitly approve or deny it.
 */
export function ApproveSignInDialog({
  server,
  onClose,
  accessToken,
  fetchImpl,
  tokenImpl,
  inspectImpl = inspectDeviceSignIn,
  decideImpl = decideDeviceSignIn,
  initialInput = "",
  initialReview,
}: ApproveSignInDialogProps) {
  const t = useT();
  const [step, setStep] = useState<Step>(() =>
    initialReview
      ? { kind: "review", userCode: initialReview.userCode, request: initialReview.request }
      : { kind: "enter" },
  );
  const [input, setInput] = useState(initialInput);
  const [busy, setBusy] = useState<"inspect" | "approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = useRef(true);
  const canScan = supportsQrScan();

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      stopCamera();
    };
  }, []);

  function stopCamera(): void {
    if (scanTimerRef.current !== null) {
      clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setScanning(false);
  }

  function describeActionError(err: ApprovalActionError): string {
    switch (err.kind) {
      case "invalid-or-expired":
        return t("signin.approve.errorInvalidOrExpired");
      case "rate-limited":
        return t("signin.approve.errorRateLimited");
      case "unauthorized":
        return t("signin.approve.errorUnauthorized");
      case "failed":
        return t("signin.approve.errorGeneric", { detail: err.message });
    }
  }

  function deviceKindLabel(kind: DeviceKind): string {
    switch (kind) {
      case "desktop":
        return t("signin.approve.kindDesktop");
      case "cli":
        return t("signin.approve.kindCli");
      case "web":
        return t("signin.approve.kindWeb");
      case "mobile":
        return t("signin.approve.kindMobile");
    }
  }

  async function resolveToken(forceFresh = false): Promise<string> {
    if (tokenImpl) return tokenImpl(server, fetchImpl);
    if (!forceFresh && accessToken) return accessToken;
    return defaultGetToken(server, fetchImpl);
  }

  async function inspectInput(rawValue: string): Promise<void> {
    const parsed = parsePhoneApprovalInput(rawValue, server.relayUrl);
    if (!parsed.ok) {
      if (parsed.reason === "empty") setError(t("signin.approve.errorEmpty"));
      else if (parsed.reason === "wrong-relay") {
        setError(
          t("signin.approve.errorWrongRelay", {
            foundHost: parsed.foundHost,
            expectedHost: parsed.expectedHost,
          }),
        );
      } else {
        setError(t("signin.approve.errorInvalid"));
      }
      return;
    }

    setBusy("inspect");
    setError(null);
    try {
      const usedCached = !tokenImpl && Boolean(accessToken);
      let token = await resolveToken(false);
      if (!active.current) return;
      let result = await inspectImpl({
        relayUrl: server.relayUrl,
        token,
        userCode: parsed.userCode,
        fetchImpl,
      });
      if (!active.current) return;
      if (!result.ok && result.error.kind === "unauthorized" && usedCached) {
        token = await resolveToken(true);
        if (!active.current) return;
        result = await inspectImpl({
          relayUrl: server.relayUrl,
          token,
          userCode: parsed.userCode,
          fetchImpl,
        });
        if (!active.current) return;
      }
      if (!result.ok) {
        setError(describeActionError(result.error));
        return;
      }
      setStep({ kind: "review", userCode: parsed.userCode, request: result.request });
    } catch (err) {
      if (!active.current) return;
      setError(
        t("signin.approve.errorGeneric", {
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      if (active.current) setBusy(null);
    }
  }

  async function decide(decision: "approve" | "deny"): Promise<void> {
    if (step.kind !== "review") return;
    setBusy(decision);
    setError(null);
    try {
      const usedCached = !tokenImpl && Boolean(accessToken);
      let token = await resolveToken(false);
      if (!active.current) return;
      let result = await decideImpl({
        relayUrl: server.relayUrl,
        token,
        userCode: step.userCode,
        decision,
        fetchImpl,
      });
      if (!active.current) return;
      if (!result.ok && result.error.kind === "unauthorized" && usedCached) {
        token = await resolveToken(true);
        if (!active.current) return;
        result = await decideImpl({
          relayUrl: server.relayUrl,
          token,
          userCode: step.userCode,
          decision,
          fetchImpl,
        });
        if (!active.current) return;
      }
      if (!result.ok) {
        setError(describeActionError(result.error));
        return;
      }
      setStep({ kind: "done", decision: decision === "approve" ? "approved" : "denied" });
    } catch (err) {
      if (!active.current) return;
      setError(
        t("signin.approve.errorGeneric", {
          detail: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      if (active.current) setBusy(null);
    }
  }

  async function startCamera(): Promise<void> {
    const Detector = getBarcodeDetector();
    if (!Detector || !navigator.mediaDevices?.getUserMedia) return;
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      if (!active.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      setScanning(true);
      const detector = new Detector({ formats: ["qr_code"] });

      const pollFrame = async () => {
        if (!active.current || !streamRef.current) return;
        const video = videoRef.current;
        if (video && video.srcObject !== stream) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        if (video && video.readyState >= 2) {
          try {
            const codes = await detector.detect(video);
            const raw = codes.find((item) => item.rawValue)?.rawValue;
            if (raw) {
              stopCamera();
              setInput(raw);
              void inspectInput(raw);
              return;
            }
          } catch {
            // Keep scanning on transient frame decode errors.
          }
        }
        if (active.current && streamRef.current) {
          scanTimerRef.current = setTimeout(() => void pollFrame(), 200);
        }
      };
      scanTimerRef.current = setTimeout(() => void pollFrame(), 200);
    } catch {
      stopCamera();
      setError(t("signin.approve.scanFailed"));
    }
  }

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    stopCamera();
    void inspectInput(input);
  }

  const fingerprint =
    step.kind === "review" ? safeKeyFingerprint(step.request.devicePublicKey) : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) { stopCamera(); onClose(); } }}>
      <DialogContent aria-label={t("signin.approve.title")} data-testid="approve-signin-dialog">
        <DialogHeader>
          <DialogTitle>{t("signin.approve.title")}</DialogTitle>
        </DialogHeader>

        <p className="text-xs text-muted-foreground">
          {t("signin.approve.accountLine", {
            displayName: server.displayName,
            host: hostOf(server.relayUrl),
          })}
        </p>

        {step.kind === "enter" ? (
          <form className="grid gap-3" onSubmit={handleSubmit}>
            <div className="grid gap-1.5">
              <label htmlFor="approve-signin-input" className="text-sm font-medium">
                {t("signin.approve.inputLabel")}
              </label>
              <input
                id="approve-signin-input"
                type="text"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                value={input}
                onChange={(event) => {
                  setInput(event.target.value);
                  if (error) setError(null);
                }}
                placeholder={t("signin.approve.inputPlaceholder")}
                className={`h-10 w-full rounded-md border border-border bg-background px-3 font-mono text-base transition-colors hover:bg-row-hover/50 ${FOCUS_RING_FIELD}`}
              />
            </div>

            {canScan ? (
              <div className="grid gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (scanning) stopCamera();
                    else void startCamera();
                  }}
                >
                  <Camera className="h-4 w-4" aria-hidden />
                  {scanning ? t("signin.approve.stopScan") : t("signin.approve.scanQr")}
                </Button>
                {scanning ? (
                  <div className="grid gap-1.5">
                    <video
                      ref={videoRef}
                      playsInline
                      muted
                      className="aspect-square w-full max-w-64 justify-self-center rounded-md border border-border bg-black object-cover"
                    />
                    <p className="text-center text-xs text-muted-foreground">
                      {t("signin.approve.scanHint")}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <Button type="submit" disabled={busy !== null}>
              {busy === "inspect" ? t("signin.approve.reviewing") : t("signin.approve.reviewCta")}
            </Button>
          </form>
        ) : null}

        {step.kind === "review" ? (
          <div className="grid gap-4" data-testid="approve-signin-review">
            <p className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
              <span>{t("signin.approve.confirmPrompt")}</span>
            </p>

            <dl
              className="grid gap-2.5 rounded-md border border-border bg-background p-3 text-sm"
              data-testid="approve-signin-details"
            >
              <div className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">{t("signin.approve.deviceLabel")}</dt>
                <dd className="font-medium" data-testid="approve-signin-device-kind">
                  {deviceKindLabel(step.request.deviceKind)}
                </dd>
              </div>

              {fingerprint ? (
                <div className="grid gap-0.5 border-t border-border pt-2">
                  <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                    <span>{t("signin.approve.fingerprintLabel")}</span>
                  </dt>
                  <dd
                    className="font-mono text-lg font-semibold tracking-widest tabular-nums"
                    data-testid="approve-signin-fingerprint"
                  >
                    {fingerprint}
                  </dd>
                  <dd className="text-xs text-muted-foreground">
                    {t("signin.approve.fingerprintHint")}
                  </dd>
                </div>
              ) : null}

              {step.request.requestedFrom ? (
                <div className="grid gap-0.5 border-t border-border pt-2">
                  <dt className="text-xs text-muted-foreground">{t("signin.approve.fromLabel")}</dt>
                  <dd className="font-mono text-xs" data-testid="approve-signin-from">
                    {step.request.requestedFrom}
                  </dd>
                </div>
              ) : null}

              {step.request.userAgent ? (
                <div className="grid gap-0.5 border-t border-border pt-2">
                  <dt className="text-xs text-muted-foreground">{t("signin.approve.clientLabel")}</dt>
                  <dd className="break-words text-xs text-muted-foreground" data-testid="approve-signin-ua">
                    {step.request.userAgent}
                  </dd>
                </div>
              ) : null}

              <div className="grid gap-0.5 border-t border-border pt-2">
                <dt className="text-xs text-muted-foreground">{t("signin.approve.codeLabel")}</dt>
                <dd className="font-mono text-xs tracking-wider" data-testid="approve-signin-code">
                  {formatUserCode(step.userCode)}
                </dd>
              </div>
            </dl>

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant="outline"
                className="text-destructive hover:text-destructive"
                disabled={busy !== null}
                onClick={() => void decide("deny")}
              >
                {busy === "deny" ? t("signin.approve.denying") : t("signin.approve.denyCta")}
              </Button>
              <Button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide("approve")}
              >
                {busy === "approve" ? t("signin.approve.approving") : t("signin.approve.approveCta")}
              </Button>
            </div>
          </div>
        ) : null}

        {step.kind === "done" ? (
          <div className="grid gap-4 py-2" role="status" data-testid="approve-signin-done">
            <div className="flex items-start gap-3">
              {step.decision === "approved" ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-ok" aria-hidden />
              ) : (
                <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden />
              )}
              <div className="grid gap-1">
                <p className="text-sm font-medium">
                  {step.decision === "approved"
                    ? t("signin.approve.approvedTitle")
                    : t("signin.approve.deniedTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {step.decision === "approved"
                    ? t("signin.approve.approvedBody")
                    : t("signin.approve.deniedBody")}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setInput("");
                  setError(null);
                  setStep({ kind: "enter" });
                }}
              >
                {t("signin.approve.anotherCta")}
              </Button>
              <Button type="button" size="sm" onClick={onClose}>
                {t("signin.approve.doneCta")}
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
