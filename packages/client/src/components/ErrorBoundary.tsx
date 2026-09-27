/**
 * The last line of defence between one bad render and a blank window.
 *
 * React unmounts the **whole tree** when a render throws and nothing catches it. In this app that
 * is not a degraded UI, it is an empty page: the session panes are portal children of
 * `PortalOutlet` inside `AppShell`, and `AppShell` is the root's only child - so a throw in one
 * transcript takes `WorkbenchPart` with it, and VS Code's sidebar and editor parts are torn out of
 * the DOM along with the React wrappers that host them. There is no way back except a reload, and
 * nothing on screen says so.
 *
 * Two boundaries, because they answer different questions:
 *
 * - a **root** one (`src/main.tsx`), which is the difference between a blank window and a page that
 *   states what broke and offers a reload;
 * - a **per-portal** one (`workbench/portals.tsx`), so one pane's failure costs that pane and not
 *   the workbench around it.
 *
 * Class component on purpose: `getDerivedStateFromError`/`componentDidCatch` have no hook
 * equivalent, and there is still no way to write a boundary as a function component.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
// A class component, so the bound standalone `t` rather than the `useT` hook. An error boundary
// that does not re-render on a language change is an acceptable trade for one that cannot use hooks.
import { t } from "../i18n/index.js";
import { APP_BUILD, BUILD_VERSION } from "../platform/buildVersion.js";
import { buildDiagnostics, describeServerRequests } from "../diagnostics/bundle.js";
import { clientTransportLog } from "../diagnostics/clientLog.js";
import { CopyDiagnostics } from "./CopyDiagnostics.js";
import { Button } from "./ui/button.js";

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** What broke, for the message. "this session" reads better than "the app" inside a pane. */
  label?: string;
  /** Offer a full reload. Right at the root; wrong for one pane among many. */
  offerReload?: boolean;
  /** Test seam, and the hook a crash reporter would use later. */
  onError?: (error: unknown, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  /**
   * Separate from {@link ErrorBoundaryState.error}, because `throw undefined` is legal JavaScript
   * and `undefined` is also the natural "nothing is wrong" value. Keying the fallback off the error
   * itself would render the throwing child again, forever, for exactly the throws that carry the
   * least information.
   */
  failed: boolean;
  error: unknown;
}

/** The message an unknown throw carries. Not every throw is an `Error`. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string" && error.length > 0) return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * The diagnostics bundle a render failure can offer (#750). Built only from what needs no provider:
 * the root boundary sits outside all of them, so the store, the platform and the local daemon are
 * out of reach here. The bundle says where to get the daemon log instead.
 */
function boundaryDiagnostics(label: string, error: unknown): string {
  return buildDiagnostics({
    appVersion: BUILD_VERSION,
    appBuild: APP_BUILD,
    engine: null,
    engineNote: t("misc.diagnostics.engineFromBoundary"),
    platform: typeof navigator === "undefined" ? "unknown" : `${navigator.platform} — ${navigator.userAgent}`,
    relayUrls: [],
    transportMode: undefined,
    transportLog: clientTransportLog(),
    daemonLog: null,
    daemonLogNote: t("misc.diagnostics.logUnavailable"),
    lastServerRequestId: describeServerRequests(),
    error: {
      label,
      message: error instanceof Error && error.stack ? `${describeError(error)}\n${error.stack}` : describeError(error),
    },
    now: new Date(),
  });
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false, error: undefined };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Logged unconditionally. In a packaged Tauri build there is no devtools window open when this
    // happens, so the console line is what a user can be asked to copy - and the component stack is
    // the only part of it that says *where*.
    console.error(`[cadre] render failed in ${this.props.label ?? "the app"}:`, error, info.componentStack);
    this.props.onError?.(error, info);
  }

  private readonly retry = (): void => {
    this.setState({ failed: false, error: undefined });
  };

  override render(): ReactNode {
    const { failed, error } = this.state;
    if (!failed) return this.props.children;
    const label = this.props.label ?? t("misc.errorBoundary.defaultLabel");
    return (
      <div
        role="alert"
        aria-label={t("misc.errorBoundary.failedAria", { label })}
        // Scrolls and centres only what fits, like the other empty and failed panes: opening the
        // diagnostics preview below adds a 256px editor, which used to be clipped in a short pane.
        className="flex h-full min-h-0 min-w-0 flex-col items-center gap-3 overflow-y-auto bg-background px-6 py-8 text-center scrollbar-monaco [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto"
      >
        <p className="text-sm font-medium text-foreground">{t("misc.errorBoundary.failed", { label })}</p>
        {/*
          The reason, verbatim. A boundary that says only "something went wrong" is a boundary that
          costs a bug report its one piece of evidence.
        */}
        <p className="max-w-xl break-words font-mono text-xs text-destructive">{describeError(error)}</p>
        <div className="flex flex-wrap items-start justify-center gap-2">
          <Button
            type="button"
            variant="ghost" className="h-control px-3"
            onClick={this.retry}
          >
            {t("misc.errorBoundary.tryAgain")}
          </Button>
          <CopyDiagnostics build={() => boundaryDiagnostics(label, error)} />
          {this.props.offerReload ? (
            <Button
              type="button"
              variant="default" className="h-control px-3"
              onClick={() => window.location.reload()}
            >
              {t("misc.errorBoundary.reload")}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }
}

/**
 * Make an unhandled rejection audible.
 *
 * There was no `unhandledrejection` listener anywhere in this app. In a browser tab that costs a
 * red line in a console nobody had open; in a packaged Tauri build there is no console at all, so
 * every rejected promise - a failed daemon call, a failed relay fetch, a `void`ed async effect -
 * simply did not happen as far as anyone could tell.
 *
 * Deliberately does **not** render anything. A rejection is not necessarily user-facing (plenty are
 * already handled by the state they write), and a modal for each one would be worse than silence.
 * What it guarantees is a tagged, greppable line, and one place to hang a reporter on later.
 *
 * Returns a disposer, and is idempotent per target: `installGlobalErrorReporting` runs from the
 * entry module, which Vite HMR re-executes.
 */
const INSTALLED = new WeakSet<object>();

export function installGlobalErrorReporting(
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
  log: (message: string, detail: unknown) => void = (message, detail) => console.error(message, detail),
): () => void {
  if (INSTALLED.has(target)) return () => {};
  INSTALLED.add(target);
  const onRejection = (event: Event): void => {
    log("[cadre] unhandled promise rejection:", (event as PromiseRejectionEvent).reason);
  };
  const onError = (event: Event): void => {
    const detail = (event as ErrorEvent).error ?? (event as ErrorEvent).message;
    log("[cadre] uncaught error:", detail);
  };
  target.addEventListener("unhandledrejection", onRejection);
  target.addEventListener("error", onError);
  return () => {
    target.removeEventListener("unhandledrejection", onRejection);
    target.removeEventListener("error", onError);
    INSTALLED.delete(target);
  };
}
