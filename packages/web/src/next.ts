/**
 * `next=`, validated before it is used as a path.
 *
 * # Not an open redirect, but not harmless either
 *
 * `navigate` is `history.pushState` (App.tsx), and `pushState` refuses a URL at another origin
 * with a `SecurityError`. So an off-origin `next` cannot take a user anywhere: the browser stops
 * it. What it *does* is throw, and it throws **after** the sign-in has succeeded and the token is
 * already stored (Login.tsx) or the account already created (Register.tsx) -- inside the same
 * `try` whose `catch` shows the failure sentence. The user is signed in and is told they are not.
 * That is #751's third acceptance item, and it is a wrong error rather than a vulnerability.
 *
 * The check is a same-origin **path** and not a same-origin URL. `pushState` accepts
 * `"https://elsewhere.example/x"` when the origin matches and would leave the app, and it accepts
 * `"//elsewhere.example/x"` -- a protocol-relative URL, which the browser reads as absolute -- on
 * some engines. Only a leading `/` with no second `/` is unambiguously this app's own path.
 *
 * Everything rejected falls back to `/`, which is the welcome page: a truthful landing rather than
 * a dead end, and the one thing that is certainly safe to navigate to.
 *
 * # Why `/login?next=...` is unaffected
 *
 * The value round-trips through `encodeURIComponent` on the way onto a link, so a rejected `next`
 * is re-read as `/` by the second page rather than being rejected twice with two different reasons.
 */

/** The `next` in the current query string, if it is a path this app may navigate to; else `/`. */
export function nextPath(search: string = location.search): string {
  const raw = new URLSearchParams(search).get("next");
  return safeNextPath(raw);
}

/** The same rule, for a value already read out of the query string. */
export function safeNextPath(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "/";
  // `/x` yes; `//host/x` no (protocol-relative); `/\/x`, a backslash the WHATWG URL parser
  // normalises to a separator, no -- so a path that would be read as a host is refused.
  if (!raw.startsWith("/")) return "/";
  if (raw.startsWith("//") || raw.includes("\\")) return "/";
  // A newline or tab is stripped by the URL parser and would otherwise let `/\n/evil.example`
  // collapse into something beginning `//`.
  // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  return raw;
}

const PENDING_NEXT_KEY = "cadre.relay.pendingNext";

/**
 * Remember a safe in-app return path across multi-step browser flows such as
 * `/join?code=...` -> `/register` -> email verification (`/verify?token=...`, whose mailed link
 * carries no `next` parameter) -> `/login` -> `/join?code=...` (#999 §2).
 */
export function rememberPendingNext(path: string): void {
  const safe = safeNextPath(path);
  try {
    if (safe === "/") localStorage.removeItem(PENDING_NEXT_KEY);
    else localStorage.setItem(PENDING_NEXT_KEY, safe);
  } catch {
    // Storage unavailable (private mode / test environment without storage); ignore.
  }
}

export function peekPendingNext(): string {
  try {
    return safeNextPath(localStorage.getItem(PENDING_NEXT_KEY));
  } catch {
    return "/";
  }
}

export function consumePendingNext(): string {
  const value = peekPendingNext();
  try {
    localStorage.removeItem(PENDING_NEXT_KEY);
  } catch {
    // Ignore storage removal errors.
  }
  return value;
}
