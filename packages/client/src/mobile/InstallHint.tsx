import { useEffect, useState } from "react";
import { Share, X } from "lucide-react";
import { useT } from "../i18n/index.js";
import { usePlatform } from "../platform/context.js";
import { Button } from "../components/ui/button.js";
import { isIos, isStandalone, type BeforeInstallPromptEvent } from "./pwa.js";

const DISMISSED_KEY = "cadre.mobile.installDismissed";

/**
 * A one-line offer to put Cadre on the home screen, shown once per browser until dismissed.
 *
 * In the shell's own column, under the conversation, so it pushes the composer up rather than
 * covering it.
 *
 * Two shapes, because the platforms differ: Android's Chromium hands over a `beforeinstallprompt`
 * event that a button can replay, while no iOS browser has such an API and the only route is Share →
 * Add to Home Screen, which can only be described. Nothing is shown once the app is running
 * standalone, or in any other browser.
 */
export function InstallHint() {
  const t = useT();
  // The installed app is already installed: offering to add it to the home screen would be nonsense.
  const native = usePlatform().kind === "capacitor";
  const [prompt, setPrompt] = useState<BeforeInstallPromptEvent | undefined>(undefined);
  const [installError, setInstallError] = useState<string>();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setPrompt(event as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  if (native || dismissed || isStandalone()) return null;
  const ios = isIos();
  if (!ios && prompt === undefined && installError === undefined) return null;

  function dismiss(): void {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISSED_KEY, "1");
    } catch {
      // Private mode: it comes back next visit, which is harmless.
    }
  }

  return (
    <div
      role="region"
      aria-label={t("mobile.install.title")}
      data-testid="mobile-install-hint"
      className="mobile-safe-bottom flex shrink-0 items-center gap-3 border-t border-border bg-card px-4 py-3 text-sm"
    >
      <div className="min-w-0 flex-1">
        <div className="font-medium">{t("mobile.install.title")}</div>
        <div className="text-muted-foreground">
          {ios ? (
            <>
              <Share className="mr-1 inline h-3.5 w-3.5 align-[-2px]" aria-hidden />
              {t("mobile.install.iosHint")}
            </>
          ) : t("mobile.install.androidHint")}
        </div>
        {installError ? (
          <p role="alert" className="mt-1 text-xs text-destructive">
            {installError}
          </p>
        ) : null}
      </div>
      {prompt ? (
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setInstallError(undefined);
            const onFail = () => {
              setPrompt(undefined);
              setInstallError(t("mobile.install.failed"));
            };
            try {
              const shown = prompt.prompt();
              void Promise.resolve(shown)
                .then(() => prompt.userChoice)
                .then(() => setPrompt(undefined), onFail);
            } catch {
              onFail();
            }
          }}
        >
          {t("mobile.install.install")}
        </Button>
      ) : null}
      <button
        type="button"
        aria-label={t("mobile.install.dismiss")}
        className="mobile-tap flex shrink-0 items-center justify-center rounded-md hover:bg-accent"
        onClick={dismiss}
      >
        <X className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
