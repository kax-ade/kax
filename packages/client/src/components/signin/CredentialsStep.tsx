import { useState } from "react";
import { Trans } from "react-i18next";
import { useAltcha, type AltchaDeps } from "../../altcha/useAltcha.js";
import { login, register } from "../../relay/accounts.js";
import { isInsecureRelayUrl } from "../../relay/version.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * Step two of sign-in: email and password, against a relay step one has already vouched for.
 *
 * # Two tabs that end differently
 *
 * Sign in yields a token and goes straight on to enrolment. Register does **not**: the relay
 * answers `{userId, emailVerificationRequired}` and no token. So the create-account tab has two
 * endings, and only one of them continues:
 *
 *   - verification off -> log in with the credentials just typed, then enrol
 *   - verification on  -> a terminal "check your email", because login answers 403 until the
 *     link is clicked. There is nothing to poll and nothing to advance to.
 *
 * The registered-then-login-failed case is its own state rather than an error, because the
 * account **exists** at that point: registering again would answer 409 and telling the user to
 * "try again" would walk them into it. They are told to sign in instead.
 */
export type Credentials = { token: string; refreshToken: string; userId: string; displayName: string };

type Mode = "signin" | "register";
type Phase =
  | { kind: "form" }
  | { kind: "busy" }
  | { kind: "check-email"; email: string }
  | { kind: "created-sign-in-failed"; email: string; detail: string };

export function CredentialsStep({
  relayUrl,
  onAuthenticated,
  fetchImpl,
  altchaDeps,
  initialMode = "signin",
}: {
  relayUrl: string;
  onAuthenticated: (credentials: Credentials) => void;
  fetchImpl?: typeof fetch;
  altchaDeps?: AltchaDeps;
  initialMode?: Mode;
}) {
  const t = useT();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  const [problem, setProblem] = useState("");

  /*
   * Repeated here, one step after it was consented to, and that repetition is the point.
   *
   * `RelayStep` asks once and then hands an origin on; if the warning stopped there, the screen
   * that actually collects the password would look identical whether the wire is encrypted or
   * not. Derived from the URL rather than passed down, so it is also true for the paths that
   * never went through step one -- re-authenticating a server joined earlier, or a scenario
   * rendering this step on its own.
   */
  const overCleartext = isInsecureRelayUrl(relayUrl);

  // Only fetched for the register tab; signing in needs no proof.
  const { state: altcha, refresh: refreshAltcha } = useAltcha(
    mode === "register" ? relayUrl : null,
    altchaDeps,
  );

  /*
   * Whether the two boxes disagree -- and only once there is something to disagree with.
   *
   * An empty confirmation is not a mismatch. Treating it as one would put an error under a field
   * the user has not reached yet, and then re-render it on every keystroke of a password they are
   * typing perfectly well. So this gates the *message*; the button is gated by `canSubmit`, which
   * refuses an empty confirmation too because an unconfirmed password is not a confirmed one.
   */
  const mismatch = mode === "register" && confirmation !== "" && confirmation !== password;

  const proofPending = mode === "register" && (altcha.status === "loading" || altcha.status === "solving");
  const proofBroken = mode === "register" && (altcha.status === "failed" || altcha.status === "stale");
  const busy = phase.kind === "busy";

  async function submit(): Promise<void> {
    setProblem("");
    setPhase({ kind: "busy" });
    try {
      if (mode === "signin") {
        onAuthenticated(await login(relayUrl, email.trim(), password, fetchImpl));
        return;
      }

      const created = await register(
        relayUrl,
        {
          email: email.trim(),
          password,
          displayName: displayName.trim(),
          altcha: altcha.status === "ready" ? altcha.payload : undefined,
        },
        fetchImpl,
      );
      if (created.emailVerificationRequired) {
        setPhase({ kind: "check-email", email: email.trim() });
        return;
      }

      // Verification is off, so the account is usable now. The password is still in this
      // component's state, so log in with it rather than making the user type it twice.
      try {
        onAuthenticated(await login(relayUrl, email.trim(), password, fetchImpl));
      } catch (err) {
        // The account was created. Do not offer "try again" -- that is a 409.
        setPhase({
          kind: "created-sign-in-failed",
          email: email.trim(),
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      // A stale proof is recoverable and is not the user's fault: take a fresh challenge and
      // let them press the button again rather than showing it as a validation failure.
      if (err && typeof err === "object" && "altchaStale" in err) {
        refreshAltcha();
        setProblem(t("signin.credentialsStep.proofExpiredRetry"));
      } else {
        setProblem(err instanceof Error ? err.message : String(err));
      }
      setPhase({ kind: "form" });
    }
  }

  if (phase.kind === "check-email") {
    return (
      <div className="grid gap-4" role="status">
        <div>
          <h3 className="text-sm font-semibold">{t("signin.credentialsStep.checkEmailTitle")}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {/* One key for the whole sentence, through `Trans`: the emphasised address sits inside
                it, and splitting it would hand a translator "before you can sign in" on its own. */}
            <Trans
              i18nKey="signin.credentialsStep.checkEmailBody"
              values={{ email: phase.email }}
              components={{ addr: <span className="font-medium" /> }}
            />
          </p>
        </div>
        <Button
          type="button"
          onClick={() => {
            setMode("signin");
            setPhase({ kind: "form" });
          }}
        >
          {t("signin.credentialsStep.checkEmailCta")}
        </Button>
      </div>
    );
  }

  if (phase.kind === "created-sign-in-failed") {
    return (
      <div className="grid gap-4" role="status">
        <div>
          <h3 className="text-sm font-semibold">{t("signin.credentialsStep.createdTitle")}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("signin.credentialsStep.createdBody", { email: phase.email, detail: phase.detail })}
          </p>
        </div>
        <Button
          type="button"
          onClick={() => {
            setMode("signin");
            setPhase({ kind: "form" });
          }}
        >
          {t("signin.credentialsStep.createdCta")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      {overCleartext ? (
        <p className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm" role="alert">
          {/* One key, through `Trans`: the lead-in and the mono address are one warning, and where
              the address falls inside it belongs to the language. */}
          <Trans
            i18nKey="signin.credentialsStep.cleartextWarning"
            values={{ relayUrl }}
            components={{
              emph: <span className="font-medium" />,
              url: <span className="break-all font-mono" />,
            }}
          />
        </p>
      ) : null}

      <div className="flex gap-1 rounded-md bg-muted p-1" role="tablist" aria-label={t("signin.credentialsStep.tabsAria")}>
        <TabButton selected={mode === "signin"} onClick={() => setMode("signin")}>
          {t("signin.credentialsStep.signInTab")}
        </TabButton>
        <TabButton selected={mode === "register"} onClick={() => setMode("register")}>
          {t("signin.credentialsStep.registerTab")}
        </TabButton>
      </div>

      {/*
        * Every box in here is mandatory, and `aria-required` on each of them is the only place that
        * is written down for a screen reader.
        *
        * `canSubmit` is the authority on what may be submitted, and it requires all four: email and
        * password in either mode, plus the display name and a matching confirmation on register. A
        * user who cannot see the form has no way to derive that from a disabled button -- it reports
        * that *something* is missing without naming a field -- so each field says so itself.
        *
        * `aria-required` and not native `required`, for three measured reasons. The submit button is
        * disabled until `canSubmit` agrees, and a disabled button fires no submit event, so native
        * constraint validation can never run here and `required` would buy no enforcement. Nothing
        * renders at all without JavaScript in a Tauri webview, so its other advantage is moot too.
        * And it is not inert: `required` makes an untouched empty field match `:invalid` from first
        * paint, and this `Input` is shared by every form in the app -- the day one `invalid:` utility
        * lands on that primitive, a freshly opened sign-in dialog would come up pre-reddened. There
        * is no `:invalid` rule in the codebase today, which is exactly why nobody would connect the
        * two. `aria-required` states the same fact in the accessibility tree and changes no CSS
        * state, no validity state and no `form.checkValidity()` result.
        *
        * There is no `mode` test on any of them, and that is not an oversight: the two register-only
        * fields are only rendered on that tab, so the conditional rendering already says it. A
        * `mode === "register"` guard inside a register-only branch would be dead code that reads
        * like a real condition.
        */}
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-2">
          <Label htmlFor="signin-email">{t("signin.credentialsStep.emailLabel")}</Label>
          <Input
            id="signin-email"
            type="email"
            aria-label={t("signin.credentialsStep.emailAria")}
            aria-required
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        {mode === "register" ? (
          <div className="grid gap-2">
            <Label htmlFor="signin-display-name">{t("signin.credentialsStep.displayNameLabel")}</Label>
            <Input
              id="signin-display-name"
              aria-label={t("signin.credentialsStep.displayNameAria")}
              aria-required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </div>
        ) : null}

        {/*
          * The eight-character minimum, said to a screen reader as well as painted beside the box.
          *
          * `canSubmit` refuses a shorter password on register, so a user who cannot see the hint
          * gets a dead button and no reason for it. The existing paragraph is given an `id` and
          * referenced rather than duplicated into a visually-hidden twin: one sentence, one
          * catalog key, and no way for the two copies to drift.
          *
          * A **static description, not a live region**, and the difference is the point. The
          * confirmation's message becomes true *while* focus is already inside the field, which is
          * the case `aria-describedby` alone does not cover -- hence the always-mounted polite
          * region there. This rule is true before the first keystroke, so it is read when the field
          * takes focus, which is exactly when it is useful. A live region would add nothing that
          * focus does not already deliver, and it invites the failure it cannot protect against:
          * the moment somebody makes the sentence responsive -- "5 more characters" -- the region
          * re-announces on every keystroke of a password. The mismatch escapes that only because
          * its sentence is identical for every mismatched keystroke.
          *
          * Register-only, in both halves. The hint is only rendered on that tab -- because sign-in
          * deliberately accepts any non-empty password, so that credentials set under an older
          * policy still work -- so the reference has to be withdrawn with it. Left unconditional it
          * would dangle at a missing element on the sign-in tab, and claim a minimum that mode does
          * not enforce.
          *
          * No `minLength={8}`, for the reason `required` was rejected in the block above and one
          * more. It would block no submission: the button is disabled until `canSubmit` agrees, so
          * no submit event fires and the browser's validation UI never runs. What it would do is
          * set `tooShort` and match `:invalid` -- and worse than `required` does, because a
          * half-typed password is "too short" the whole way to being valid, on an `Input` shared by
          * every form in the app. The rule is stated in the accessibility tree instead, which
          * changes no CSS state and no `ValidityState`.
          */}
        <div className="grid gap-2">
          <Label htmlFor="signin-password">{t("signin.credentialsStep.passwordLabel")}</Label>
          <Input
            id="signin-password"
            type="password"
            aria-label={t("signin.credentialsStep.passwordAria")}
            aria-required
            aria-describedby={mode === "register" ? "signin-password-hint" : undefined}
            autoComplete={mode === "register" ? "new-password" : "current-password"}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {mode === "register" ? (
            <p id="signin-password-hint" className="text-xs text-muted-foreground">
              {t("signin.credentialsStep.passwordHint")}
            </p>
          ) : null}
        </div>

        {/*
          * Register only. There is nothing to confirm when signing in: a typo there is answered by
          * the relay in one round trip, whereas a typo on the way *in* to a new account locks
          * somebody out of a password only they ever saw -- and this is the one screen where that
          * mistake cannot be corrected afterwards, because the account is created with it.
          *
          * Announced through a live region rather than `role="alert"`: an alert would interrupt a
          * screen reader on every keystroke of the comparison. The region is mounted whether or
          * not it has anything in it, and `aria-describedby` points at it unconditionally, because
          * both of the alternatives are silent in practice -- a description added while focus is
          * already inside the field is never read by most screen readers, and a live region that
          * appears at the same moment as its text is commonly treated as new content rather than
          * as a change to watch. Empty it collapses (`empty:hidden`), so it costs no grid row, and
          * it does not chatter: the sentence is the same for every mismatched keystroke, so it is
          * announced when the mismatch begins and not again until it ends.
          */}
        {mode === "register" ? (
          <div className="grid gap-2">
            <Label htmlFor="signin-confirm-password">{t("signin.credentialsStep.confirmLabel")}</Label>
            <Input
              id="signin-confirm-password"
              type="password"
              aria-label={t("signin.credentialsStep.confirmAria")}
              aria-required
              autoComplete="new-password"
              /* Required and empty is not the same as wrong, so this stays off until the two values
                 actually disagree: a field that announced as invalid the moment the tab opened would
                 make "required" mean "you have already got this wrong". */
              aria-invalid={mismatch || undefined}
              aria-describedby="signin-confirm-password-problem"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
            <p
              id="signin-confirm-password-problem"
              className="text-xs text-destructive empty:hidden"
              aria-live="polite"
            >
              {mismatch ? t("signin.credentialsStep.mismatch") : ""}
            </p>
          </div>
        ) : null}

        {mode === "register" ? <AltchaNotice state={altcha} onRetry={refreshAltcha} /> : null}

        {problem ? (
          <p className="text-sm text-destructive" role="alert">
            {problem}
          </p>
        ) : null}

        <Button
          type="submit"
          disabled={busy || proofPending || proofBroken || !canSubmit(mode, email, password, displayName, confirmation)}
        >
          {busy
            ? t("signin.credentialsStep.busyCta")
            : mode === "signin"
              ? t("signin.credentialsStep.signInCta")
              : t("signin.credentialsStep.registerCta")}
        </Button>
      </form>
    </div>
  );
}

function canSubmit(
  mode: Mode,
  email: string,
  password: string,
  displayName: string,
  confirmation: string,
): boolean {
  if (email.trim() === "" || password === "") return false;
  // The relay's own rule, checked here only to keep the button honest: min 8 on register, any
  // non-empty password on sign-in so that one set under an older policy still works. The
  // confirmation is this client's own rule -- the relay neither receives it nor knows about it.
  if (mode === "register") return displayName.trim() !== "" && password.length >= 8 && confirmation === password;
  return true;
}

/**
 * The proof of work, as one line of status.
 *
 * There is nothing for a human to solve, so there is nothing to show but progress — and when
 * the relay asks for no proof at all, nothing at all.
 */
function AltchaNotice({
  state,
  onRetry,
}: {
  state: ReturnType<typeof useAltcha>["state"];
  onRetry: () => void;
}) {
  const t = useT();
  if (state.status === "disabled") return null;

  if (state.status === "stale" || state.status === "failed") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm">
        <span className="text-muted-foreground">
          {state.status === "stale"
            ? t("signin.credentialsStep.proofStale")
            : t("signin.credentialsStep.proofFailed")}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t("signin.credentialsStep.proofRetry")}
        </Button>
      </div>
    );
  }

  const progress = state.status === "solving" ? state.progress : state.status === "ready" ? 1 : 0;
  return (
    <div className="grid gap-1.5" aria-live="polite" data-testid="altcha-status">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {state.status === "ready"
            ? t("signin.credentialsStep.proofVerified")
            : t("signin.credentialsStep.proofVerifying")}
        </span>
        {/* The percentage is a number glued to a sign, with no prose around it: nothing to key. */}
        <span>{Math.round(progress * 100)}%</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full ${state.status === "ready" ? "bg-ok" : "bg-primary"}`}
          style={{ width: `${Math.max(2, progress * 100)}%` }}
        />
      </div>
    </div>
  );
}

function TabButton({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={`flex-1 rounded px-3 py-1.5 text-sm font-medium transition-colors ${
        selected ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
