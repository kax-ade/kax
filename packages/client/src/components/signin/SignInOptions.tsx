import { useEffect, useRef, useState } from "react";
import { ExternalLink, Smartphone } from "lucide-react";
import {
  AuthConfigResponse,
  type AuthConfigResponse as AuthConfig,
} from "@cadre/protocol";
import { usePlatform } from "../../platform/context.js";
import { useT } from "../../i18n/index.js";
import {
  browserLogin,
  type BrowserLoginRequest,
} from "../../relay/browser-login.js";
import { deviceKindFor } from "../../relay/enrolment.js";
import { withRequestTimeout } from "../../relay/timeout.js";
import { Button } from "../ui/button.js";
import { CredentialsStep } from "./CredentialsStep.js";
import { PhoneSignInStep } from "./PhoneSignInStep.js";
import { LegalLinks } from "./LegalLinks.js";
import { legalUrlsFor } from "../../platform/legalUrls.js";

export function SignInOptions(props: Parameters<typeof CredentialsStep>[0]) {
  const t = useT();
  const platform = usePlatform();
  const [config, setConfig] = useState<AuthConfig | null>();
  const [retry, setRetry] = useState(0);
  const [request, setRequest] = useState<BrowserLoginRequest>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [phoneSignIn, setPhoneSignIn] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await withRequestTimeout(props.fetchImpl ?? fetch)(
          props.relayUrl + "/auth/config",
          { signal: controller.signal, redirect: "error" },
        );
        // A self-hosted relay from before provider discovery supports passwords.
        const value =
          response.status === 404
            ? {
                emailVerificationRequired: true,
                localLoginEnabled: true,
                clerkEnabled: false,
              }
            : AuthConfigResponse.parse(await response.json());
        if (!response.ok && response.status !== 404)
          throw new Error("provider discovery refused");
        if (!controller.signal.aborted) setConfig(value);
      } catch {
        if (!controller.signal.aborted) setConfig(null);
      }
    })();
    return () => {
      controller.abort();
      attempt.current?.abort();
    };
  }, [props.relayUrl, props.fetchImpl, retry]);

  async function begin(): Promise<void> {
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    setFailed(false);
    setRequest(undefined);
    try {
      const credentials = await browserLogin({
        relayUrl: props.relayUrl,
        deviceKind: deviceKindFor(platform.kind),
        signal: controller.signal,
        fetchImpl: props.fetchImpl,
        open: (url) => platform.openExternal(url),
        onRequest: setRequest,
      });
      if (!controller.signal.aborted) props.onAuthenticated(credentials);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (config === undefined)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("signin.clerk.checking")}
      </p>
    );
  if (config === null)
    return (
      <div className="grid gap-3">
        <p role="alert">{t("signin.clerk.unavailable")}</p>
        <Button
          onClick={() => {
            setConfig(undefined);
            setRetry((value) => value + 1);
          }}
        >
          {t("signin.clerk.retry")}
        </Button>
      </div>
    );
  if (phoneSignIn) {
    return (
      <PhoneSignInStep
        relayUrl={props.relayUrl}
        deviceKind={deviceKindFor(platform.kind)}
        fetchImpl={props.fetchImpl}
        onAuthenticated={props.onAuthenticated}
        onBack={() => setPhoneSignIn(false)}
      />
    );
  }
  return (
    <div className="grid gap-4">
      {config.clerkEnabled ? (
        <div className="grid gap-3">
          <Button disabled={busy} onClick={() => void begin()}>
            <ExternalLink size={16} aria-hidden />
            {t("signin.clerk.continue")}
          </Button>
          {request ? (
            <>
              <p className="font-mono text-center text-lg">
                {request.userCode}
              </p>
              <Button
                variant="link"
                onClick={() =>
                  void platform
                    .openExternal(request.verificationUrl)
                    .catch(() => setFailed(true))
                }
              >
                {t("signin.clerk.openBrowser")}
              </Button>
              <p className="break-all text-xs text-muted-foreground">
                {request.verificationUrl}
              </p>
            </>
          ) : null}
          {busy ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t("signin.clerk.waiting")}
            </p>
          ) : null}
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              {t("signin.clerk.failed")}
            </p>
          ) : null}
        </div>
      ) : null}
      {config.localLoginEnabled && !busy ? (
        <CredentialsStep {...props} />
      ) : null}
      {platform.kind !== "capacitor" && !busy ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            attempt.current?.abort();
            setPhoneSignIn(true);
          }}
        >
          <Smartphone size={16} aria-hidden />
          {t("signin.phone.trigger")}
        </Button>
      ) : null}
      {!config.localLoginEnabled ? (
        <LegalLinks
          urls={legalUrlsFor(props.relayUrl, props.officialRelayUrl)}
          variant="footer"
        />
      ) : null}
    </div>
  );
}
