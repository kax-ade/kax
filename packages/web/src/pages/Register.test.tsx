import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPIRY_MARGIN_MS } from "../altcha.js";
import { Register } from "./Register.js";

/**
 * The register page: the proof of work, the password rules, and every documented refusal.
 *
 * # What the stub is and is not
 *
 * A `fetch` stub answers `GET /auth/altcha/challenge` with a real challenge and accepts any
 * registration, which makes this a test of *this page* -- which challenge it fetched, what it sent,
 * what it shows. Whether the server would accept that proof is not a question a stub can answer, and
 * `e2e/signin.spec.ts` is where it is asked, against a real `cadre-api`.
 *
 * The challenge is minted here rather than taken from the Go vector, because the vector's salt
 * expired in 2023 and the page -- correctly -- refuses to submit a stale proof. Agreement with the
 * Go implementation is pinned where a clock can be injected: `src/altcha.test.ts`, and
 * `packages/crypto/src/altcha.test.ts` beneath it.
 */

const PLANTED = 1234;
const SALT = `5eed5eed5eed5eed5eed5eed?expires=${Math.floor(Date.now() / 1000) + 3600}&`;
const CHALLENGE = {
  algorithm: "SHA-256",
  // What the relay does: hash salt + number, send the digest, keep the number secret.
  challenge: createHash("sha256").update(`${SALT}${PLANTED}`).digest("hex"),
  maxnumber: 5000,
  salt: SALT,
  signature: "unchecked-by-the-client",
};

type Call = { path: string; init: RequestInit | undefined };

/** A stubbed origin. `route` decides each response; every call is recorded. */
function stubFetch(
  route: (path: string, init: RequestInit | undefined) => Response | Promise<Response>,
  { verifying = true }: { verifying?: boolean } = {},
) {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    // The page's read of the deployment, answered here and not recorded: see auth-config.ts.
    if (path === "/auth/config") return json({ emailVerificationRequired: verifying });
    calls.push({ path, init });
    return route(path, init);
  });
  vi.stubGlobal("fetch", impl);
  return calls;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The body of the last request to `path`, parsed. */
function bodyOf(calls: Call[], path: string): Record<string, unknown> {
  const call = calls.filter((entry) => entry.path === path).at(-1);
  return JSON.parse(String(call?.init?.body ?? "{}")) as Record<string, unknown>;
}

/** Fills every field but leaves the form unsubmitted. */
async function fillForm(email = "person@example.test"): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Display name"), "A Person");
  await user.type(screen.getByLabelText("Password"), "correct horse battery");
  await user.type(screen.getByLabelText("Confirm password"), "correct horse battery");
}

/**
 * Waits for the button to enable -- which is when the proof of work is done -- then clicks it, as a
 * person would. Clicking straight away would click a disabled button and prove nothing.
 */
async function submit(): Promise<void> {
  const button = screen.getByRole("button", { name: "Create account" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false), { timeout: 5_000 });
  await userEvent.setup().click(button);
}

beforeEach(() => {
  // A relay that gates registration and accepts anything solved.
  stubFetch((path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({ userId: "u1", emailVerificationRequired: false })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  // Each case navigates; without this the next one starts on a stale location.
  window.history.replaceState(null, "", "/");
});

/** The text of an element by id -- the live regions are addressed that way, like the page does. */
function textOf(id: string): string {
  return document.getElementById(id)?.textContent ?? "<missing>";
}

function isDisabled(element: HTMLElement): boolean {
  return (element as HTMLButtonElement).disabled;
}

describe("the proof of work", () => {
  it("fetches a challenge and sends the solved proof with the registration", async () => {
    const calls = stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return json(CHALLENGE);
      if (path === "/auth/login") return json({ token: "t", refreshToken: "r", userId: "u1" });
      return json({ userId: "u1", emailVerificationRequired: false });
    });
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);

    await fillForm();
    await submit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    const registration = bodyOf(calls, "/auth/register");
    // The whole point: a proof is present, and it is a solution to the challenge that was served.
    const solution = JSON.parse(atob(String(registration.altcha))) as Record<string, unknown>;
    expect(solution).toMatchObject({ algorithm: "SHA-256", challenge: CHALLENGE.challenge, salt: SALT, number: PLANTED });
  });

  it("sends no altcha member at all when the challenge route is withdrawn", async () => {
    // The deployment this must not break: with no `ALTCHA_HMAC_KEY` the route answers 501, and
    // `decodeRegisterRequest` reads the member as optional precisely for it.
    const calls = stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return new Response("", { status: 501 });
      if (path === "/auth/login") return json({ token: "t", refreshToken: "r", userId: "u1" });
      return json({ userId: "u1", emailVerificationRequired: false });
    });
    render(<Register navigate={vi.fn()} />);

    await fillForm();
    await submit();

    await waitFor(() => expect(calls.some((call) => call.path === "/auth/register")).toBe(true));
    expect(bodyOf(calls, "/auth/register")).not.toHaveProperty("altcha");
  });

  it("keeps the button disabled until the proof is ready, and says what it is waiting for", async () => {
    // A promise that never settles: the state the user is actually in on a slow machine.
    stubFetch((path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({})));
    vi.stubGlobal("crypto", { subtle: { digest: () => new Promise(() => undefined) } });
    render(<Register navigate={vi.fn()} />);

    expect(isDisabled(screen.getByRole("button", { name: "Create account" }))).toBe(true);
    expect(screen.getByTestId("altcha-status").textContent).toBe("Preparing a verification check...");
  });

  it("says so and offers a retry when the challenge cannot be completed", async () => {
    let challenges = 0;
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") {
        challenges += 1;
        return challenges === 1 ? new Response("", { status: 500 }) : json(CHALLENGE);
      }
      return json({});
    });
    const user = userEvent.setup();
    render(<Register navigate={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: "Try again" }));
    // The retry asked the relay a second time rather than repeating the first answer.
    await waitFor(() => expect(challenges).toBe(2));
  });
});

describe("keeping the proof fresh", () => {
  it("fetches a new challenge before the ready one expires, without the user doing anything", async () => {
    // Somebody who leaves the page open past a proof's expiry must not meet `altcha expired` on their
    // first submit, so the page refreshes the proof EXPIRY_MARGIN_MS before its salt expires.
    //
    // The clock is frozen half a second short of that point. It used to be real, with the salt
    // expiring 31s out -- which, `expires` being whole seconds, left anywhere from 0 to 1s before
    // the margin. A solve slower than that on a loaded runner came back `stale`, which the page
    // rightly does not auto-refresh (a skewed clock would loop), and the case failed with one
    // challenge fetched. Frozen, the refresh is due 500ms after the proof is ready however long the
    // solve took; the timer itself is still real.
    const expires = Math.floor(Date.now() / 1000) + 3600;
    vi.spyOn(Date, "now").mockReturnValue(expires * 1000 - EXPIRY_MARGIN_MS - 500);
    const salt = `5eed5eed5eed5eed5eed5eed?expires=${expires}&`;
    const shortLived = { ...CHALLENGE, salt, challenge: createHash("sha256").update(`${salt}${PLANTED}`).digest("hex") };
    // The replacement is good for another hour on the frozen clock, so the refresh it arms is an hour
    // out and cannot run the count past two while this case watches it.
    const laterSalt = `5eed5eed5eed5eed5eed5eed?expires=${expires + 3600}&`;
    const replacement = { ...CHALLENGE, salt: laterSalt, challenge: createHash("sha256").update(`${laterSalt}${PLANTED}`).digest("hex") };
    let challenges = 0;
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") {
        challenges += 1;
        return json(challenges === 1 ? shortLived : replacement);
      }
      return json({});
    });
    render(<Register navigate={vi.fn()} />);

    await waitFor(() => expect(challenges).toBe(2), { timeout: 4_000 });
  });

  it("announces a proof that could not be completed, in the live region", async () => {
    // Not a separate paragraph mounted with its text: that is commonly not read, and the button it
    // disables would then be disabled for no audible reason.
    stubFetch((path) => (path === "/auth/altcha/challenge" ? new Response("", { status: 500 }) : json({})));
    render(<Register navigate={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByTestId("altcha-status").textContent).toBe("The verification check could not be completed."),
    );
    expect(screen.getByTestId("altcha-status").getAttribute("aria-live")).toBe("polite");
  });
});

describe("refusals, in the reader's language", () => {
  /** Submits a form against a fixed registration response and returns what is on screen. */
  async function refusal(response: Response): Promise<HTMLElement> {
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return json(CHALLENGE);
      return response;
    });
    render(<Register navigate={vi.fn()} />);
    await fillForm();
    await submit();
    return screen.findByRole("alert");
  }

  it("maps a taken address to a sentence, not to 'email already registered'", async () => {
    const alert = await refusal(json({ error: "email already registered" }, 409));
    expect(alert.textContent).toBe("An account already exists for that email address. Log in instead.");
    expect(alert.textContent).not.toContain("email already registered");
  });

  it("offers to reclaim a taken address, carrying what was typed (#880)", async () => {
    stubFetch((path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({ error: "email already registered" }, 409)));
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);
    await fillForm("owner@example.test");
    expect(screen.queryByRole("link", { name: /Reclaim it/ })).toBeNull();
    await submit();
    await userEvent.setup().click(await screen.findByRole("link", { name: /Reclaim it/ }));
    expect(navigate).toHaveBeenCalledWith("/reclaim?email=owner%40example.test");
  });

  it("does not offer reclaim where the deployment sends no mail", async () => {
    stubFetch(
      (path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({ error: "email already registered" }, 409)),
      { verifying: false },
    );
    render(<Register navigate={vi.fn()} />);
    await fillForm("owner@example.test");
    await submit();
    // The refusal is shown, and the reclaim link -- which would ask for mail nobody sends -- is not.
    await screen.findByRole("alert");
    expect(screen.queryByRole("link", { name: /Reclaim it/ })).toBeNull();
  });

  it("maps all three proof-of-work sentinels to actionable text", async () => {
    // The contract `accounts_writes.go` documents: the sentinel's own text is the body, so a client
    // can branch on it. All three say what to do rather than naming the mechanism, and none of them
    // is the wire string.
    for (const code of ["altcha required", "altcha invalid", "altcha expired"]) {
      const alert = await refusal(json({ error: code }, 400));
      expect(alert.textContent, code).not.toContain(code);
      expect(alert.textContent?.length ?? 0, code).toBeGreaterThan(0);
      cleanup();
    }
  });

  it("takes a fresh challenge when the relay refuses the proof", async () => {
    let challenges = 0;
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") {
        challenges += 1;
        return json(CHALLENGE);
      }
      return json({ error: "altcha expired" }, 400);
    });
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);
    await fillForm();
    await submit();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toContain("altcha");
    // A second challenge was fetched, so pressing the button again is a real retry rather than the
    // same expired proof being sent twice.
    await waitFor(() => expect(challenges).toBe(2));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says the relay cannot register anyone when its replicas disagree about the proof", async () => {
    // The challenge route says "no gate" (501) and the register route says "altcha required": two
    // replicas with different ALTCHA_HMAC_KEY settings. "A check is being prepared" would be false.
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return new Response("", { status: 501 });
      return json({ error: "altcha required" }, 400);
    });
    render(<Register navigate={vi.fn()} />);
    await fillForm();
    await submit();

    expect((await screen.findByRole("alert")).textContent).toBe("This relay cannot create accounts right now. Try again later.");
  });

  it("says 'not you' for a 500 rather than blaming the details", async () => {
    const alert = await refusal(json({ error: "internal error" }, 500));
    expect(alert.textContent).toContain("This relay is having trouble right now.");
  });

  it("says the relay is unreachable when fetch itself fails", async () => {
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return json(CHALLENGE);
      throw new TypeError("Failed to fetch");
    });
    render(<Register navigate={vi.fn()} />);
    await fillForm();
    await submit();
    expect((await screen.findByRole("alert")).textContent).toContain("Could not reach the relay.");
  });

  it("includes Retry-After in the 429 sentence when the relay sends one", async () => {
    const alert = await refusal(
      new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "42" },
      }),
    );
    expect(alert.textContent).toBe("Too many attempts. Try again in 42 seconds.");
  });
});

describe("the password rules, as the desktop form states them", () => {
  it("announces a mismatch while the two boxes disagree, without waiting for a submit", async () => {
    const user = userEvent.setup();
    render(<Register navigate={vi.fn()} />);
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.type(screen.getByLabelText("Confirm password"), "correct horse batteru");

    expect(textOf("register-confirm-problem")).toBe("The two passwords do not match.");
    // Announced rather than merely painted: a polite live region, and the field is marked invalid
    // and points at the message.
    expect(document.getElementById("register-confirm-problem")?.getAttribute("aria-live")).toBe("polite");
    const confirm = screen.getByLabelText("Confirm password");
    expect(confirm.getAttribute("aria-invalid")).toBe("true");
    expect(confirm.getAttribute("aria-describedby")).toBe("register-confirm-problem");
  });

  it("does not call an empty confirmation a mismatch", async () => {
    // An error under a field the user has not reached yet is noise, not help.
    render(<Register navigate={vi.fn()} />);
    expect(textOf("register-confirm-problem")).toBe("");
  });

  it("states the minimum up front and only calls it breached once the field is left", async () => {
    const user = userEvent.setup();
    render(<Register navigate={vi.fn()} />);
    const password = screen.getByLabelText("Password");

    expect(textOf("register-password-hint")).toBe("At least 8 characters.");
    expect(password.getAttribute("aria-describedby")).toBe("register-password-hint register-password-problem");
    await user.type(password, "short");
    // Typing a short password is not yet a mistake -- the user is not finished.
    expect(textOf("register-password-problem")).toBe("");

    await user.tab();
    expect(textOf("register-password-problem")).toBe("Use at least 8 characters.");
    expect(document.getElementById("register-password-problem")?.getAttribute("aria-live")).toBe("polite");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    // The rule empties while the breach restates it, so the number is not printed twice.
    expect(textOf("register-password-hint")).toBe("");

    await user.click(password);
    await user.type(password, "ening");
    // Withdrawn as soon as it is long enough, without another round trip through the field.
    expect(textOf("register-password-problem")).toBe("");
  });

  it("refuses to submit a form the relay would refuse", async () => {
    const calls = stubFetch((path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({})));
    const user = userEvent.setup();
    render(<Register navigate={vi.fn()} />);

    await user.type(screen.getByLabelText("Email"), "person@example.test");
    await user.type(screen.getByLabelText("Display name"), "A Person");
    await user.type(screen.getByLabelText("Password"), "short");
    await user.type(screen.getByLabelText("Confirm password"), "short");
    const button = screen.getByRole("button", { name: "Create account" });
    expect(isDisabled(button)).toBe(true);
    await user.click(button);
    expect(calls.some((call) => call.path === "/auth/register")).toBe(false);
  });
});

describe("what a successful registration does", () => {
  it("keeps a signed-in user signed in and navigates to next", async () => {
    // The page logs in with the password it already has (verification off), so the user does not
    // land on a welcome page offering to register them again.
    const calls = stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return json(CHALLENGE);
      if (path === "/auth/login") return json({ token: "session-token", refreshToken: "r", userId: "u1" });
      return json({ userId: "u1", emailVerificationRequired: false });
    });
    window.history.replaceState(null, "", "/register?next=%2Fdevice%3Fuser_code%3DABCD-1234");
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);
    await fillForm();
    await submit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/device?user_code=ABCD-1234"));
    expect(calls.some((call) => call.path === "/auth/login")).toBe(true);
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
  });

  it("falls back to the welcome page for an off-origin next, and still signs the user in", async () => {
    // #751: the off-origin `next` is not an open redirect -- `pushState` refuses it -- but it used to
    // throw *after* the account was created, into the handler that shows a failure, so a user who had
    // just registered was told they had not.
    stubFetch((path) => {
      if (path === "/auth/altcha/challenge") return json(CHALLENGE);
      if (path === "/auth/login") return json({ token: "session-token", refreshToken: "r", userId: "u1" });
      return json({ userId: "u1", emailVerificationRequired: false });
    });
    window.history.replaceState(null, "", `/register?next=${encodeURIComponent("https://evil.example/steal")}`);
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);
    await fillForm();
    await submit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
  });

  it("says to check email when the relay requires verification, instead of navigating", async () => {
    stubFetch((path) => (path === "/auth/altcha/challenge" ? json(CHALLENGE) : json({ userId: "u1", emailVerificationRequired: true })));
    const navigate = vi.fn();
    render(<Register navigate={navigate} />);
    await fillForm();
    await submit();

    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("Check your email to verify your account.");
    expect(navigate).not.toHaveBeenCalled();
    // The form, and the button that had focus, just unmounted: focus lands on the outcome rather
    // than falling to the top of the document.
    expect(document.activeElement).toBe(status);
  });
});

